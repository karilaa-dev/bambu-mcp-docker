import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { connectClient, withListeningServer } from './http-client.mjs';

const base = 'http://127.0.0.1:8000';
const origin = 'https://printer.example.invalid';
const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
const resource = origin + '/mcp';
const clientId = 'chatgpt-test';
const secret = randomBytes(32).toString('hex');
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

function printerEnv() {
  writeFileSync(config, JSON.stringify({
    server_url: resource, oauth_client_id: clientId, oauth_client_secret: secret, redirect_uris: [redirect],
  }), { mode: 0o600 });
  return {
    BAMBU_OAUTH_CONFIG: config, BAMBU_MCP_CONFIG_DIR: mkdtempSync('/tmp/bambu-onboard-'),
    BAMBU_PRINTER_SERIAL: 'FIXTURE', BAMBU_ONBOARDING_LAN_IP: '192.0.2.1', BAMBU_PRINTER_MODEL: 'P1S',
    NODE_OPTIONS: '--import=/tests/ftp-fixture.mjs --import=/tests/onboarding-fixture.mjs', TEST_FTP_ROOT: '/files',
  };
}

async function start({ locked = false } = {}) {
  const { page, verifier, state } = await authorize();
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('referrer-policy'), 'strict-origin');
  const cookie = page.headers.getSetCookie().find(c => c.includes('__Host-bambu-login='));
  assert.ok(cookie);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /Secure/i);
  const html = await page.text();
  const id = html.match(/name="request_id"\s+value="([^"]+)"/)?.[1];
  assert.ok(id);
  assert.equal(html.includes('name="setup_secret"'), locked);
  assert.equal(html.includes('name="email"'), !locked);
  assert.equal(html.includes('name="access_code"'), !locked);
  assert.doesNotMatch(html, /name="(?:username|password)"/);
  const submit = (action, fields, headers = {}) => post('/login', { request_id: id, action, ...fields }, {
    Cookie: cookie.split(';')[0], Origin: origin, ...headers,
  });
  return { submit, verifier, state };
}

async function codeGrant(session) {
  if (!session) {
    session = await start();
    assert.equal((await session.submit('lan', { access_code: 'test1234' })).status, 200);
  }
  const { verifier, state } = session;
  assert.equal((await session.submit('review')).status, 200);
  const login = await session.submit('authorize');
  assert.equal(login.status, 303);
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
  const configured = printerEnv();
  for (const env of [{}, { BAMBU_OAUTH_CONFIG: '/config/broken.json' },
    { ...configured, BAMBU_PRINTER_SERIAL: 'bad serial' }, { ...configured, BAMBU_ONBOARDING_LAN_IP: 'invalid' },
    { BAMBU_OAUTH_CONFIG: '/config/absent.json', BAMBU_ALLOW_UNAUTHENTICATED: 'true' }]) {
    await assert.rejects(withListeningServer(env, async () => {
      const response = await request('/mcp', { method: 'POST' });
      assert.fail('Server started with incomplete configuration, HTTP ' + response.status);
    }), /HTTP server failed to start/);
  }
});

test('predefined client authenticates to MCP using discovery, PKCE and rotating refresh tokens', async () => {
  const env = printerEnv();
  let committedRefresh;
  let previousTokens;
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
    const session = await start();
    const lan = { access_code: 'test1234' };
    rejected(await session.submit('authorize'));
    rejected(await session.submit('lan', lan, { Cookie: '' }));
    rejected(await session.submit('lan', lan, { Origin: 'https://other.example.invalid' }));
    assert.equal((await session.submit('lan', lan, { Origin: 'null' })).status, 403);
    const denied = await session.submit('lan', { access_code: 'badcode1' });
    rejected(denied);
    assert.doesNotMatch(await denied.text(), /badcode1/);
    rejected(await session.submit('authorize'));
    assert.equal(existsSync(env.BAMBU_MCP_CONFIG_DIR + '/cameras.json'), false);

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
    const accepted = await start();
    assert.equal((await accepted.submit('lan', lan)).status, 200);
    const grant = await codeGrant(accepted);
    rejected(await accepted.submit('authorize'));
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
      const result = await client.callTool({ name: 'get_version', arguments: { printer: 'lan-FIXTURE' } });
      assert.equal(JSON.parse(result.content[0].text).host, env.BAMBU_ONBOARDING_LAN_IP);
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
    previousTokens = await persisted.json();
    rejected(await token(committedRefresh.old));
    // An enrolled printer never authorizes a new browser by itself.
    rejected(await (await start()).submit('authorize'));
    assert.equal(statSync(env.BAMBU_MCP_CONFIG_DIR + '/cameras.json').mode & 0o777, 0o600);
  });
  const newSecret = randomBytes(32).toString('hex');
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config)), oauth_client_secret: newSecret }));
  await withListeningServer(env, async () => {
    const refresh = { grant_type: 'refresh_token', refresh_token: previousTokens.refresh_token, resource };
    rejected(await token(refresh));
    rejected(await token({ ...refresh, client_secret: newSecret }));
    assert.equal((await request('/mcp', { headers: { Authorization: 'Bearer ' + previousTokens.access_token } })).status, 401);
  });
});

test('a Bambu account must own the configured printer to authorize cloud access', async () => {
  const env = printerEnv();
  const file = env.BAMBU_MCP_CONFIG_DIR + '/cloud.json';
  await withListeningServer(env, async () => {
    const unbound = await start();
    const send = (session, email) => session.submit('cloud_send', { email, region: 'China' });
    assert.equal((await send(unbound, 'other@example.invalid')).status, 200);
    const owner = await start();
    const form = await send(owner, 'owner@example.invalid');
    assert.equal(form.status, 200);
    assert.match(await form.text(), /name="code"/);
    // A posted email cannot replace the one bound to this browser's challenge.
    const mismatch = await unbound.submit('cloud_verify', { email: 'owner@example.invalid', code: '234567' });
    rejected(mismatch);
    assert.match(await mismatch.text(), /could not confirm this printer belongs to your account/i);
    rejected(await unbound.submit('authorize'));
    assert.equal(existsSync(file), false);

    const blocked = await start();
    assert.equal((await send(blocked, 'blocked@example.invalid')).status, 200);
    const unavailable = await blocked.submit('cloud_verify', { code: '234567' });
    rejected(unavailable);
    assert.match(await unavailable.text(), /name="access_code"/);
    rejected(await blocked.submit('authorize'));
    assert.equal(existsSync(file), false);

    const invalid = await owner.submit('cloud_verify', { code: '000000' });
    assert.equal(invalid.status, 401);
    const invalidPage = await invalid.text();
    assert.match(invalidPage, /Bambu could not verify the code/i);
    assert.doesNotMatch(invalidPage, /000000|name="account_id"/);
    rejected(await owner.submit('authorize'));
    assert.equal(existsSync(file), false);
    assert.equal((await owner.submit('cloud_verify', { code: '234567' })).status, 200);
    assert.equal(existsSync(file), false, 'verified cloud credentials require consent before saving');
    const issued = await token(await codeGrant(owner));
    assert.equal(issued.status, 200);
    const client = await connectClient((await issued.json()).access_token);
    try {
      const list = await client.callTool({ name: 'list_printers', arguments: {} });
      assert.match(list.content[0].text, /cloud-FIXTURE/);
      assert.doesNotMatch(list.content[0].text, /cloud-OTHER|lan-FIXTURE/);
      const result = await client.callTool({ name: 'get_version', arguments: { printer: 'cloud-FIXTURE' } });
      assert.equal(JSON.parse(result.content[0].text).host, 'cn.mqtt.bambulab.com');
    } finally {
      await client.close();
    }
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(file)).accessToken, 'fixture-owner');
  });
});

test('changing a legacy printer target requires the connector owner', async () => {
  const env = printerEnv();
  await withListeningServer(env, async () => {
    const session = await start();
    const lan = { serial: 'OTHER', ip: '192.0.2.2', access_code: 'test1234' };
    const challenge = await session.submit('lan', lan);
    assert.match(await challenge.text(), /name="setup_secret"/);
    rejected(await session.submit('lan', lan));
    rejected(await session.submit('review'));
    assert.equal(existsSync(env.BAMBU_MCP_CONFIG_DIR + '/cameras.json'), false);
    const other = await start();
    const address = await other.submit('lan', { ...lan, serial: 'FIXTURE' });
    assert.match(await address.text(), /name="setup_secret"/);
    rejected(await other.submit('authorize'));
  });
});

test('browser enrollment verifies and persists one printer with no printer environment settings', async () => {
  const env = { ...printerEnv(), BAMBU_PRINTER_SERIAL: '', BAMBU_PRINTER_MODEL: '', BAMBU_ONBOARDING_LAN_IP: '' };
  const lan = { serial: 'FIXTURE', ip: '192.0.2.1', model: 'P1S', access_code: 'test1234' };
  let access;
  await withListeningServer(env, async () => {
    const session = await start({ locked: true });
    rejected(await session.submit('lan', lan));
    rejected(await session.submit('unlock', { setup_secret: 'wrong' }));
    const unlocked = await session.submit('unlock', { setup_secret: secret });
    const setup = await unlocked.text();
    for (const name of ['serial', 'ip', 'access_code']) assert.ok(setup.includes(`name="${name}"`));
    assert.ok(!setup.includes(secret));
    rejected(await session.submit('lan', { ...lan, serial: 'bad serial' }));
    rejected(await session.submit('lan', { ...lan, ip: 'invalid' }));
    const verified = await session.submit('lan', lan);
    assert.equal(verified.status, 200);
    assert.ok(!(await verified.text()).includes(lan.access_code));
    rejected(await session.submit('cloud_send', { serial: 'OTHER', email: 'owner@example.invalid', region: 'China' }));
    assert.equal((await session.submit('cloud_send', { serial: 'FIXTURE', email: 'owner@example.invalid', region: 'China' })).status, 200);
    assert.equal((await session.submit('cloud_verify', { code: '234567' })).status, 200);
    rejected(await session.submit('authorize'));
    assert.equal(existsSync(env.BAMBU_MCP_CONFIG_DIR + '/cameras.json'), false);
    const review = await session.submit('review');
    const details = await review.text();
    assert.match(details, /FIXTURE/);
    assert.match(details, /192\.0\.2\.1/);
    assert.ok(!details.includes(lan.access_code));
    const issued = await token(await codeGrant(session));
    assert.equal(issued.status, 200);
    assert.equal(JSON.parse(readFileSync(env.BAMBU_MCP_CONFIG_DIR + '/cameras.json')).FIXTURE.model, 'P1S');
    access = (await issued.json()).access_token;
  });
  await withListeningServer(env, async () => {
    const client = await connectClient(access);
    try {
      const printers = await client.callTool({ name: 'list_printers', arguments: {} });
      assert.match(printers.content[0].text, /FIXTURE/);
      assert.doesNotMatch(printers.content[0].text, /OTHER/);
      const files = await client.callTool({ name: 'list_files', arguments: { printer: 'cloud-FIXTURE' } });
      assert.ok(!files.isError, files.content[0].text);
    } finally {
      await client.close();
    }
  });
});

test('an accepted email code survives profile and discovery failures while printer proof still requires the correct account', async () => {
  const env = { ...printerEnv(), TEST_PROFILE_DENIED: 'true' };
  const file = env.BAMBU_MCP_CONFIG_DIR + '/cloud.json';
  await withListeningServer(env, async () => {
    const session = await start();
    rejected(await session.submit('cloud_account', { account_id: '12345' }));
    assert.equal((await session.submit('cloud_send', { email: 'report@example.invalid', region: 'China' })).status, 200);
    const lookup = await session.submit('cloud_verify', { code: '234567' });
    assert.equal(lookup.status, 200);
    const form = await lookup.text();
    assert.match(form, /name="account_id"/);
    assert.doesNotMatch(form, /name="code"|234567|fixture-report/);
    assert.equal((await session.submit('cloud_account', { account_id: 'not-numeric' })).status, 400);
    const wrong = await session.submit('cloud_account', { account_id: '54321' });
    assert.equal(wrong.status, 401);
    assert.match(await wrong.text(), /name="account_id"/);
    rejected(await session.submit('authorize'));
    assert.equal(existsSync(file), false);
    assert.equal((await session.submit('cloud_account', { account_id: '12345' })).status, 200);
    assert.equal(existsSync(file), false);
    assert.equal((await token(await codeGrant(session))).status, 200);
    const saved = JSON.parse(readFileSync(file));
    assert.equal(saved.username, 'u_12345');
    assert.equal(saved.accessToken, 'fixture-report');

    const other = await start();
    assert.equal((await other.submit('cloud_send', { email: 'other@example.invalid', region: 'China' })).status, 200);
    rejected(await other.submit('cloud_verify', { code: '234567' }));
    rejected(await other.submit('cloud_account', { account_id: '12345' }));
    rejected(await other.submit('authorize'));
    assert.deepEqual(JSON.parse(readFileSync(file)), saved);
  });
});

test('Bambu code expiration and sign-in outages show different recovery messages', async () => {
  await withListeningServer(printerEnv(), async () => {
    const expired = await start();
    assert.equal((await expired.submit('cloud_send', { email: 'owner@example.invalid', region: 'China' })).status, 200);
    const retry = await expired.submit('cloud_verify', { code: '111111' });
    rejected(retry);
    assert.match(await retry.text(), /code (?:has )?expired/i);
    const session = await start();
    assert.equal((await session.submit('cloud_send', { email: 'unavailable@example.invalid', region: 'China' })).status, 200);
    const unavailable = await session.submit('cloud_verify', { code: '234567' });
    assert.equal(unavailable.status, 503);
    assert.match(await unavailable.text(), /Bambu sign-in is unavailable/i);
    rejected(await session.submit('authorize'));
    for (let retry = 0; retry < 10; retry++) {
      assert.equal((await session.submit('cloud_verify', { code: '234567' })).status, 503);
    }
    assert.equal((await session.submit('lan', { access_code: 'test1234' })).status, 200);
  });
});

test('cloud and LAN setup in a single connection immediately enables cloud control and local files', async () => {
  const env = printerEnv();
  writeFileSync('/files/ready.gcode', '');
  await withListeningServer(env, async () => {
    const session = await start();
    assert.equal((await session.submit('cloud_send', { email: 'two-factor@example.invalid', region: 'China' })).status, 200);
    const tfa = await session.submit('cloud_verify', { code: '234567' });
    assert.equal(tfa.status, 200);
    assert.match(await tfa.text(), /authenticator/i);
    rejected(await session.submit('authorize'));
    assert.equal(existsSync(env.BAMBU_MCP_CONFIG_DIR + '/cloud.json'), false);
    const verified = await session.submit('cloud_verify', { code: '123456' });
    assert.equal(verified.status, 200);
    const setup = await verified.text();
    assert.match(setup, /name="access_code"/);
    assert.match(setup, /Skip LAN and review/);
    assert.doesNotMatch(setup, /value="authorize"/);
    rejected(await session.submit('authorize'));
    const review = await session.submit('review');
    assert.equal(review.status, 200);
    assert.match(await review.text(), /Printer LAN<\/dt><dd>Skipped/);
    assert.equal(existsSync(env.BAMBU_MCP_CONFIG_DIR + '/cloud.json'), false);
    const back = await session.submit('edit_setup');
    const resumed = await back.text();
    assert.match(resumed, /name="access_code"/);
    assert.doesNotMatch(resumed, /name="email"/);
    rejected(await session.submit('authorize'));
    assert.equal((await session.submit('lan', { access_code: 'test1234' })).status, 200);
    assert.equal(existsSync(env.BAMBU_MCP_CONFIG_DIR + '/cameras.json'), false, 'verified LAN credentials require consent before saving');
    const issued = await token(await codeGrant(session));
    assert.equal(issued.status, 200);
    const client = await connectClient((await issued.json()).access_token);
    try {
      const files = await client.callTool({ name: 'list_files', arguments: { printer: 'cloud-FIXTURE' } });
      assert.match(files.content[0].text, /ready\.gcode/);
      const denied = await (await start()).submit('lan', { access_code: 'badcode1' });
      rejected(denied);
      const result = await client.callTool({ name: 'get_version', arguments: { printer: 'lan-FIXTURE' } });
      assert.equal(JSON.parse(result.content[0].text).host, env.BAMBU_ONBOARDING_LAN_IP);
      assert.equal(JSON.parse(readFileSync(env.BAMBU_MCP_CONFIG_DIR + '/cameras.json')).FIXTURE.accessCode, 'test1234');
    } finally {
      await client.close();
    }
  });
});

test('cloud setup verifies printer replies when discovery is blocked and reports MQTT outages', async () => {
  const env = printerEnv();
  await withListeningServer(env, async () => {
    async function verify(email) {
      const session = await start();
      assert.equal((await session.submit('cloud_send', { email, region: 'China' })).status, 200);
      assert.equal((await session.submit('cloud_verify', { code: '234567' })).status, 200);
      return session;
    }
    const fallback = await verify('report@example.invalid');
    assert.equal((await token(await codeGrant(fallback))).status, 200);
    const offline = await verify('offline@example.invalid');
    assert.equal(JSON.parse(readFileSync(env.BAMBU_MCP_CONFIG_DIR + '/cloud.json')).accessToken, 'fixture-report');
    rejected(await offline.submit('authorize_offline'));
    assert.equal((await offline.submit('review')).status, 200);
    const warning = await offline.submit('authorize');
    assert.equal(warning.status, 503);
    assert.match(await warning.text(), /Retry cloud connection/);
    assert.equal((await offline.submit('authorize_offline')).status, 303);
  });
});
