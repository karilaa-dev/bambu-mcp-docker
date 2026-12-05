import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { InvalidGrantError, InvalidScopeError, InvalidTargetError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, mcpAuthMetadataRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';

const primaryScope = 'bambu.mcp';
const supportedScopes = [primaryScope, 'offline_access'];
const cookieName = '__Host-bambu-login';
const cookie = { secure: true, httpOnly: true, sameSite: 'lax', path: '/' };
const randomToken = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest();
const equal = (a, b) => typeof a === 'string' && timingSafeEqual(digest(a), digest(b));
const now = () => Math.floor(Date.now() / 1000);

function readConfig() {
  let raw;
  try {
    raw = readFileSync(process.env.BAMBU_OAUTH_CONFIG || '/config/oauth.json', 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' && !process.env.BAMBU_OAUTH_CONFIG && process.env.BAMBU_ALLOW_UNAUTHENTICATED === 'true') return;
    throw new Error('Cannot read the Bambu OAuth credentials file. Configure BAMBU_OAUTH_CONFIG or mount /config/oauth.json.');
  }
  let config;
  try { config = JSON.parse(raw); } catch { throw new Error('Invalid JSON in the Bambu OAuth credentials file.'); }
  for (const field of ['server_url', 'oauth_client_id', 'oauth_client_secret', 'login_username', 'login_password']) {
    if (typeof config?.[field] !== 'string' || !config[field]) throw new Error(`Missing OAuth setting: ${field}`);
  }
  const resource = URL.parse(config.server_url);
  if (resource?.protocol !== 'https:' || resource.username || resource.password || resource.search || resource.hash || resource.pathname !== '/mcp') {
    throw new Error('server_url must be the public HTTPS URL ending in /mcp.');
  }
  const redirects = config.redirect_uris ?? ['https://chatgpt.com/connector_platform_oauth_redirect'];
  if (!Array.isArray(redirects) || !redirects.length || !redirects.every(value => {
    const url = typeof value === 'string' && URL.parse(value);
    return url?.protocol === 'https:' && !url.username && !url.password && !url.hash;
  })) throw new Error('redirect_uris must contain exact HTTPS callback URLs.');
  return { ...config, resource, redirects };
}

// One row per authorization. Replacing both hashes in one UPDATE makes refresh single-use,
// including when two clients race. Only random, keyed token digests are persisted.
function tokenStore(config) {
  const file = '/config/oauth-tokens.sqlite';
  closeSync(openSync(file, 'a', 0o600));
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS tokens (access BLOB PRIMARY KEY, refresh BLOB UNIQUE NOT NULL, scopes TEXT NOT NULL, access_exp INTEGER NOT NULL, refresh_exp INTEGER NOT NULL)');
  const key = digest(JSON.stringify([config.server_url, config.oauth_client_id, config.oauth_client_secret, config.login_username, config.login_password]));
  const hash = token => createHmac('sha256', key).update(token).digest();
  const add = db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, ?)');
  const rotate = db.prepare('UPDATE tokens SET access=?, refresh=?, scopes=?, access_exp=?, refresh_exp=? WHERE refresh=? AND refresh_exp>?');
  const refresh = db.prepare('SELECT scopes FROM tokens WHERE refresh=? AND refresh_exp>?');
  const access = db.prepare('SELECT scopes, access_exp FROM tokens WHERE access=? AND access_exp>?');
  const prune = db.prepare('DELETE FROM tokens WHERE refresh_exp<=?');
  return {
    issue(scopes, previous) {
      const timestamp = now();
      const accessToken = randomToken();
      const refreshToken = randomToken();
      const fields = [hash(accessToken), hash(refreshToken), scopes.join(' '), timestamp + 3600, timestamp + 30 * 86400];
      prune.run(timestamp);
      if (previous) {
        if (!rotate.run(...fields, hash(previous), timestamp).changes) throw new InvalidGrantError('Invalid refresh token');
      } else {
        add.run(...fields);
      }
      return { token_type: 'Bearer', access_token: accessToken, refresh_token: refreshToken, expires_in: 3600, scope: scopes.join(' ') };
    },
    refreshScopes(token) {
      const record = refresh.get(hash(token), now());
      if (!record) throw new InvalidGrantError('Invalid refresh token');
      return record.scopes.split(' ');
    },
    verifyAccessToken(token) {
      const record = access.get(hash(token), now());
      if (!record) throw new InvalidTokenError('Invalid access token');
      return { token, clientId: config.oauth_client_id, scopes: record.scopes.split(' '), expiresAt: record.access_exp, resource: config.resource };
    },
  };
}

function scopesFor(requested, allowed = supportedScopes) {
  if (!requested.includes(primaryScope) || requested.some(scope => !allowed.includes(scope))) throw new InvalidScopeError('Unsupported scope');
  return [...new Set(requested)];
}

function loginForm(res, id, failed = false) {
  // The only interpolated request value is a freshly generated base64url identifier.
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  res.set('Referrer-Policy', 'no-referrer');
  res.status(failed ? 401 : 200).send(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Bambu MCP</title>
<style>body{font:1rem/1.5 system-ui;max-width:28rem;margin:8vh auto;padding:0 1rem}label,input,button{display:block}input,button{box-sizing:border-box;font:inherit;padding:.65rem;width:100%;margin:.25rem 0 1rem}</style>
<main><h1>Connect Bambu MCP</h1><p>Sign in to allow ChatGPT to read printer information, manage files and control your printers.</p>
${failed ? '<p role="alert">Incorrect username or password. Try again.</p>' : ''}
<form method="post" action="/login"><input type="hidden" name="request_id" value="${id}">
<label for="username">Username</label><input id="username" name="username" autocomplete="username" spellcheck="false" autocapitalize="none" autocorrect="off" required>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Sign in and authorize ChatGPT</button></form></main></html>`);
}

export function installOAuth(app) {
  const config = readConfig();
  if (!config) return false;
  const { resource, redirects } = config;
  const issuer = resource.origin;
  const client = { client_id: config.oauth_client_id, client_secret: config.oauth_client_secret, redirect_uris: redirects };
  const tokens = tokenStore(config);
  const pending = new Map();
  const codes = new Map();
  function remember(store, value, ttl) {
    const timestamp = now();
    for (const [id, item] of store) if (item.expires <= timestamp) store.delete(id);
    const id = randomToken();
    store.set(id, { ...value, expires: timestamp + ttl });
    return id;
  }
  function lookupCode(code) {
    const grant = codes.get(code);
    if (!grant || grant.expires <= now()) throw new InvalidGrantError('Invalid authorization code');
    return grant;
  }
  function checkResource(requested) {
    if (requested && requested.href !== resource.href) throw new InvalidTargetError('Unknown resource');
  }
  const provider = {
    clientsStore: { getClient: id => id === client.client_id ? client : undefined },
    challengeForAuthorizationCode: (_client, code) => lookupCode(code).challenge,
    exchangeAuthorizationCode(_client, code, _verifier, redirect, requested) {
      const grant = lookupCode(code);
      checkResource(requested);
      if (redirect !== grant.redirect) throw new InvalidGrantError('Redirect URI does not match');
      codes.delete(code);
      return tokens.issue(grant.scopes);
    },
    exchangeRefreshToken(_client, token, scopes, requested) {
      checkResource(requested);
      const allowed = tokens.refreshScopes(token);
      return tokens.issue(scopesFor(scopes ?? allowed, allowed), token);
    },
  };
  const metadata = createOAuthMetadata({ provider, issuerUrl: new URL(issuer), scopesSupported: supportedScopes });
  metadata.issuer = issuer;
  metadata.authorization_response_iss_parameter_supported = true;
  metadata.token_endpoint_auth_methods_supported = ['client_secret_basic', 'client_secret_post'];
  app.use(mcpAuthMetadataRouter({ oauthMetadata: metadata, resourceServerUrl: resource, resourceName: 'Bambu MCP', scopesSupported: supportedScopes }));

  // One account behind a reverse proxy: limit globally without trusting forwarded client IPs.
  const limit = { windowMs: 60000, keyGenerator: () => 'bambu', standardHeaders: true, legacyHeaders: false };
  app.use(['/authorize', '/login', '/token'], (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.get('/authorize', rateLimit({ ...limit, limit: 60 }), (req, res) => {
    const { client_id, redirect_uri, response_type, code_challenge, code_challenge_method, state, scope } = req.query;
    if (client_id !== client.client_id || !redirects.includes(redirect_uri)) return res.status(400).json({ error: 'invalid_request' });
    const callback = new URL(redirect_uri);
    callback.searchParams.set('iss', issuer);
    if (typeof state === 'string') callback.searchParams.set('state', state);
    let scopes;
    try {
      if (response_type !== 'code' || code_challenge_method !== 'S256' || typeof code_challenge !== 'string'
        || !/^[A-Za-z0-9_-]{43}$/.test(code_challenge) || (state !== undefined && typeof state !== 'string')) {
        throw new Error('Invalid authorization parameters');
      }
      if (req.query.resource !== undefined && req.query.resource !== resource.href) throw new InvalidTargetError('Unknown resource');
      scopes = scopesFor(scope === undefined ? [primaryScope] : String(scope).split(' '));
    } catch (err) {
      callback.searchParams.set('error', err.errorCode || 'invalid_request');
      return res.redirect(callback.href);
    }
    const browser = randomToken();
    const id = remember(pending, { browser, callback, redirect: redirect_uri, scopes, challenge: code_challenge }, 600);
    res.cookie(cookieName, browser, { ...cookie, maxAge: 600000 });
    loginForm(res, id);
  });
  app.post('/login', rateLimit({ ...limit, limit: 15 }), express.urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
    const { request_id, username, password } = req.body || {};
    const grant = pending.get(request_id);
    const browser = req.headers.cookie?.split(/;\s*/).find(pair => pair.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    if (!grant || grant.expires <= now() || !equal(browser, grant.browser) || (req.headers.origin && req.headers.origin !== issuer)) {
      return res.status(403).send('Sign-in request expired or invalid. Reconnect from ChatGPT.');
    }
    const correctUser = equal(username, config.login_username);
    const correctPassword = equal(password, config.login_password);
    if (!correctUser || !correctPassword) return loginForm(res, request_id, true);
    pending.delete(request_id);
    const code = remember(codes, { redirect: grant.redirect, challenge: grant.challenge, scopes: grant.scopes }, 120);
    grant.callback.searchParams.set('code', code);
    res.clearCookie(cookieName, cookie).redirect(303, grant.callback.href);
  });

  // The SDK accepts client_secret_post. Normalize RFC 6749 Basic credentials to that same check.
  app.post('/token', express.urlencoded({ extended: false, limit: '8kb' }), (req, res, next) => {
    const header = req.headers.authorization;
    if (!header) return next();
    const parts = /^Basic ([A-Za-z0-9+/]+=*)$/i.exec(header);
    const credentials = parts && Buffer.from(parts[1], 'base64').toString('utf8');
    const colon = credentials ? credentials.indexOf(':') : -1;
    if (colon < 0 || !req.body || req.body.client_secret !== undefined) return res.status(401).json({ error: 'invalid_client' });
    const decode = value => decodeURIComponent(value.replace(/\+/g, ' '));
    try {
      const id = decode(credentials.slice(0, colon));
      if (req.body.client_id !== undefined && req.body.client_id !== id) throw new Error('Invalid client');
      req.body.client_id = id;
      req.body.client_secret = decode(credentials.slice(colon + 1));
    } catch { return res.status(401).json({ error: 'invalid_client' }); }
    next();
  });
  app.use('/token', tokenHandler({ provider, rateLimit: { ...limit, max: 60 } }));
  app.use('/mcp', requireBearerAuth({ verifier: tokens, requiredScopes: [primaryScope], resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource) }));
  return true;
}
