import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { connectClient, withListeningServer } from './http-client.mjs';

const base = 'http://127.0.0.1:8000';
const origin = 'https://printer.example.invalid';
const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
const resource = origin + '/mcp';
const clientId = 'chatgpt-test';
const secret = randomBytes(32).toString('hex');
const password = randomBytes(32).toString('hex');
const basic = 'Basic ' + Buffer.from(clientId + ':' + secret).toString('base64');
const config = '/config/test-oauth.json';

function request(url, options = {}) {
  const target = new URL(url, origin);
  assert.equal(target.origin, origin);
  return fetch(base + target.pathname + target.search, { redirect: 'manual', ...options });
}

function post(url, params, headers) {
  return request(url, { method: 'POST', body: new URLSearchParams(params), headers });
}

async function authorize(overrides = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(16).toString('hex');
  const params = new URLSearchParams({
    response_type: 'code', client_id: clientId, state, resource, scope: 'bambu.mcp offline_access', redirect_uri: redirect,
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    ...overrides,
  });
  const page = await request('/authorize?' + params);
  return { page, verifier, state };
}

async function approve({ username = 'fixture', submittedPassword = password, sendCookie = true } = {}) {
  const { page, verifier, state } = await authorize();
  assert.equal(page.status, 200);
  const cookie = page.headers.getSetCookie().find(c => c.includes('__Host-bambu-login='));
  assert.ok(cookie);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /Secure/i);
  const html = await page.text();
  const requestId = html.match(/name="request_id"\s+value="([^"]+)"/)?.[1];
  assert.ok(requestId);
  const login = await post('/login', { username, password: submittedPassword, request_id: requestId }, {
    Origin: origin, ...(sendCookie && { Cookie: cookie.split(';')[0] }),
  });
  return { login, verifier, state };
}

async function codeGrant() {
  const { login, verifier, state } = await approve();
  assert.ok([302, 303].includes(login.status), 'valid login redirects to the OAuth client');
  const callback = new URL(login.headers.get('location'));
  assert.equal(callback.origin + callback.pathname, redirect);
  assert.equal(callback.searchParams.get('state'), state);
  assert.equal(callback.searchParams.get('iss'), origin);
  const code = callback.searchParams.get('code');
  assert.ok(code);
  return { grant_type: 'authorization_code', redirect_uri: redirect, code_verifier: verifier, code, resource };
}

function token(params) {
  return post('/token', { client_id: clientId, client_secret: secret, ...params });
}

function rejected(response) {
  assert.ok(response.status >= 400 && response.status < 500, 'expected denial, received ' + response.status);
}

test('missing or invalid OAuth configuration fails closed', async () => {
  writeFileSync('/config/broken.json', '{}', { mode: 0o600 });
  for (const env of [{}, { BAMBU_OAUTH_CONFIG: '/config/broken.json' },
    { BAMBU_OAUTH_CONFIG: '/config/absent.json', BAMBU_ALLOW_UNAUTHENTICATED: 'true' }]) {
    await assert.rejects(withListeningServer(env, async () => {
      const response = await request('/mcp', { method: 'POST' });
      assert.fail('Server started with incomplete configuration, HTTP ' + response.status);
    }), /HTTP server failed to start/);
  }
});

test('predefined client authenticates to MCP using discovery, PKCE and rotating refresh tokens', async () => {
  writeFileSync(config, JSON.stringify({
    server_url: resource, oauth_client_id: clientId, oauth_client_secret: secret,
    login_username: 'fixture', login_password: password, redirect_uris: [redirect],
  }), { mode: 0o600 });

  const env = { BAMBU_OAUTH_CONFIG: config };
  let committedRefresh;
  await withListeningServer(env, async () => {
    const challenge = await request('/mcp', { method: 'POST' });
    assert.equal(challenge.status, 401);
    const metadataUrl = challenge.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)?.[1];
    assert.ok(metadataUrl);
    const protectedResource = await (await request(metadataUrl)).json();
    assert.equal(protectedResource.resource, resource);
    assert.deepEqual(protectedResource.authorization_servers, [origin]);
    const metadata = await (await request('/.well-known/oauth-authorization-server')).json();
    assert.equal(metadata.issuer, origin);
    assert.equal(metadata.authorization_endpoint, origin + '/authorize');
    assert.equal(metadata.token_endpoint, origin + '/token');
    assert.equal(metadata.registration_endpoint, undefined);
    assert.ok(metadata.code_challenge_methods_supported.includes('S256'));
    assert.equal(metadata.authorization_response_iss_parameter_supported, true);

    const invalidRedirect = await authorize({ redirect_uri: 'https://wrong.example.invalid/callback' });
    rejected(invalidRedirect.page);
    assert.equal(invalidRedirect.page.headers.get('location'), null);
    rejected((await approve({ submittedPassword: 'incorrect' })).login);
    rejected((await approve({ sendCookie: false })).login);

    const invalidGrants = [
      { client_secret: 'incorrect' },
      { code_verifier: randomBytes(32).toString('base64url') },
      { resource: origin + '/other' },
      { redirect_uri: redirect + '/other' },
    ];
    for (const invalid of invalidGrants) {
      rejected(await token({ ...await codeGrant(), ...invalid }));
    }

    const basicExchange = await post('/token', await codeGrant(), { Authorization: basic });
    assert.equal(basicExchange.status, 200);
    const grant = await codeGrant();
    const issued = await token(grant);
    assert.equal(issued.status, 200);
    const tokens = await issued.json();
    assert.ok(tokens.access_token && tokens.refresh_token && tokens.expires_in > 0);
    assert.equal(tokens.token_type.toLowerCase(), 'bearer');
    rejected(await token(grant));
    const refresh = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, resource };
    rejected(await token({ ...refresh, resource: origin + '/other' }));
    const rotated = await token(refresh);
    assert.equal(rotated.status, 200);
    const next = await rotated.json();
    assert.ok(next.refresh_token && next.refresh_token !== tokens.refresh_token);
    const client = await connectClient(next.access_token);
    try {
      const { tools } = await client.listTools();
      assert.equal(tools.length, 31);
      for (const tool of tools) assert.deepEqual(tool._meta.securitySchemes, [{ type: 'oauth2', scopes: ['bambu.mcp'] }]);
    } finally {
      await client.close();
    }
    committedRefresh = { old: refresh, current: { ...refresh, refresh_token: next.refresh_token } };
    for (const value of ['invalid', next.refresh_token]) {
      assert.equal((await request('/mcp', { headers: { Authorization: 'Bearer ' + value } })).status, 401);
    }
  });
  await withListeningServer(env, async () => {
    const persisted = await post('/token', committedRefresh.current, { Authorization: basic });
    assert.equal(persisted.status, 200, 'refresh token survives server restart');
    rejected(await token(committedRefresh.old));
  });
});
