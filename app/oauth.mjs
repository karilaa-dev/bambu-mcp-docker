import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { InvalidGrantError, InvalidScopeError, InvalidTargetError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, mcpAuthMetadataRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { UserError } from './errors.mjs';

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
  for (const field of ['server_url', 'oauth_client_id', 'oauth_client_secret']) {
    if (typeof config?.[field] !== 'string' || !config[field]) throw new Error(`Missing OAuth setting: ${field}`);
  }
  const configured = process.env.BAMBU_PRINTER_SERIAL;
  if (configured && !/^[A-Za-z0-9]{1,64}$/.test(configured)) throw new Error('Set BAMBU_PRINTER_SERIAL to the serial number of the printer to authorize.');
  const serial = configured?.toUpperCase();
  if (process.env.BAMBU_ONBOARDING_LAN_IP && !isIPv4(process.env.BAMBU_ONBOARDING_LAN_IP)) throw new Error('BAMBU_ONBOARDING_LAN_IP must be an IPv4 address.');
  const resource = URL.parse(config.server_url);
  if (resource?.protocol !== 'https:' || resource.username || resource.password || resource.search || resource.hash || resource.pathname !== '/mcp') {
    throw new Error('server_url must be the public HTTPS URL ending in /mcp.');
  }
  const redirects = config.redirect_uris ?? ['https://chatgpt.com/connector_platform_oauth_redirect'];
  if (!Array.isArray(redirects) || !redirects.length || !redirects.every(value => {
    const url = typeof value === 'string' && URL.parse(value);
    return url?.protocol === 'https:' && !url.username && !url.password && !url.hash;
  })) throw new Error('redirect_uris must contain exact HTTPS callback URLs.');
  return { oauth_client_id: config.oauth_client_id, oauth_client_secret: config.oauth_client_secret, resource, redirects, serial };
}

// One row per authorization. Replacing both hashes in one UPDATE makes refresh single-use,
// including when two clients race. Only random, keyed token digests are persisted.
function tokenStore(config, profile) {
  const file = '/config/oauth-tokens.sqlite';
  closeSync(openSync(file, 'a', 0o600));
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS tokens (access BLOB PRIMARY KEY, refresh BLOB UNIQUE NOT NULL, scopes TEXT NOT NULL, access_exp INTEGER NOT NULL, refresh_exp INTEGER NOT NULL)');
  // Consent belongs to a specific tool profile. An old read-only grant must
  // never acquire hardware controls when the operator changes profiles.
  const key = digest(JSON.stringify([config.resource.href, config.oauth_client_id, config.oauth_client_secret, config.serial, profile]));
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

function loginForm(res, id, grant, status = 200, error = '') {
  const form = (action, title, fields, submit, secondary = '') => `<form method="post" action="/login" aria-labelledby="${action}">
<h2 id="${action}">${title}</h2><input type="hidden" name="request_id" value="${id}">
${fields}<button type="submit" name="action" value="${action}">${submit}</button>${secondary}</form>`;
  const title = grant.lan ? 'Review ChatGPT access' : 'Set up your printer';
  const access = {
    'read-only': 'ChatGPT can read status, camera frames, file information and previews.',
    standard: 'ChatGPT can read status and camera frames, manage files, control prints, switch lights and change filament.',
    advanced: 'ChatGPT can read status and camera frames, manage files and control prints and hardware, including motion, heating, raw G-code and firmware commands.',
  }[grant.profile];
  let content;
  if (grant.needsOwner) {
    content = form('unlock', 'Unlock printer setup', `<p>Enter the OAuth client secret you used to configure this connector in ChatGPT.</p>
<label for="setup-secret">Connector client secret</label><input id="setup-secret" type="password" name="setup_secret" autocomplete="current-password" required>`, 'Continue to printer setup');
  } else if (grant.lan) {
    content = form('authorize', 'Allow printer access?', `<p>Verified LAN printer <strong>${grant.serial}</strong> at <strong>${grant.lan.ip}</strong>.</p>
<p>${access} This grants access to all printers configured on this connector. Approving saves these settings.</p>`,
      'Allow access and return to ChatGPT', '<button type="submit" name="action" value="edit_setup">Back to printer setup</button>');
  } else {
    content = form('lan', 'Connect over LAN', `<label for="lan-serial">Printer serial number</label>
<input id="lan-serial" name="serial" value="${grant.defaultSerial || ''}" pattern="[A-Za-z0-9]+" maxlength="64" autocapitalize="none" spellcheck="false" required>
<label for="lan-ip">Printer LAN IP address</label>
<input id="lan-ip" name="ip" value="${grant.ip || ''}" placeholder="192.168.1.50" maxlength="15" spellcheck="false" required>
<label for="lan-model">Printer model (optional)</label><input id="lan-model" name="model" maxlength="40" placeholder="X2D or P1S">
<label for="access_code">Printer access code</label><p id="lan-help">Enter the eight-character code from the printer’s network settings.</p>
<input id="access_code" aria-describedby="lan-help" name="access_code" type="password" autocomplete="current-password" pattern="[A-Za-z0-9]{8}" maxlength="8" required>`, 'Verify LAN access');
  }
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  // Preserve Origin on form POSTs without including the authorization query in Referer.
  res.set('Referrer-Policy', 'strict-origin');
  res.status(status).send(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Bambu MCP</title>
<style>
body{font:1rem/1.5 system-ui;color:#192d26;background:#f4f7f5;max-width:33rem;margin:2rem auto;padding:0 1rem}
h1,h2{line-height:1.2;margin:.3rem 0 .8rem}h2{font-size:1.25rem}
form{background:white;border:1px solid #c4d2c9;border-radius:.8rem;padding:1.2rem;margin:1rem 0}
label,input,button{display:block}input,button{box-sizing:border-box;font:inherit;padding:.65rem;width:100%;min-height:3rem;border:1px solid #65786e;border-radius:.4rem}
input{margin:.25rem 0 1rem}button{background:#176249;color:white;cursor:pointer;font-weight:600}
button+button{margin-top:.5rem;background:white;color:#174e3b}:focus-visible{outline:3px solid #185cad;outline-offset:3px}
[role=alert]{padding:.75rem;background:#fff0de;border-inline-start:4px solid #935015}
</style><main><small>Step ${grant.lan ? '2' : '1'} of 2</small><h1>${title}</h1>
${error ? `<p role="alert">${error}</p>` : ''}${content}</main></html>`);
}

export function installOAuth(app, onboard, profile) {
  const config = readConfig();
  if (!config) return false;
  const { resource, redirects } = config;
  const issuer = resource.origin;
  const client = { client_id: config.oauth_client_id, client_secret: config.oauth_client_secret, redirect_uris: redirects };
  const tokens = tokenStore(config, profile);
  const pending = new Map();
  const codes = new Map();
  function remember(store, value, ttl) {
    const timestamp = now();
    const id = randomToken();
    store.set(id, { ...value, expires: timestamp + ttl });
    setTimeout(() => store.delete(id), ttl * 1000).unref();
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
    const ip = process.env.BAMBU_ONBOARDING_LAN_IP;
    const id = remember(pending, {
      profile, defaultSerial: config.serial, ip, needsOwner: !config.serial || !ip, browser, callback,
      redirect: redirect_uri, scopes, challenge: code_challenge, failures: 0,
    }, 600);
    res.cookie(cookieName, browser, { ...cookie, maxAge: 600000 });
    loginForm(res, id, pending.get(id));
  });
  const proofLimit = rateLimit({
    ...limit, limit: 10, windowMs: 600000, skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.statusCode < 400 || res.statusCode >= 500,
    skip: req => !['unlock', 'lan'].includes(req.body?.action),
  });
  app.post('/login', rateLimit({ ...limit, limit: 60 }), express.urlencoded({ extended: false, limit: '8kb' }), proofLimit, async (req, res) => {
    const { request_id, action } = req.body || {};
    const grant = pending.get(request_id);
    const browser = req.headers.cookie?.split(/;\s*/).find(pair => pair.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    if (!grant || grant.expires <= now() || !equal(browser, grant.browser) || (req.headers.origin && req.headers.origin !== issuer)) {
      return res.status(403).send('Sign-in request expired or invalid. Reconnect from ChatGPT.');
    }
    if (grant.busy) return res.status(409).send('A verification is in progress.');
    if (grant.needsOwner) {
      if (action !== 'unlock' || !equal(req.body.setup_secret, client.client_secret)) {
        return loginForm(res, request_id, grant, 403, 'Enter the client secret from this server’s OAuth configuration.');
      }
      grant.needsOwner = false;
      grant.owner = true;
      return loginForm(res, request_id, grant);
    }
    if (action === 'edit_setup' && grant.lan) {
      grant.defaultSerial = grant.serial;
      delete grant.lan;
      delete grant.serial;
      return loginForm(res, request_id, grant);
    }
    if (action === 'authorize') {
      if (!grant.lan) return res.status(403).send('Verify LAN access first.');
      grant.busy = true;
      try {
        await onboard.save(grant.serial, grant.lan);
      } catch {
        return loginForm(res, request_id, grant, 503, 'Could not apply printer settings. Try again.');
      } finally {
        grant.busy = false;
      }
      if (grant.expires <= now()) return res.status(403).send('Sign-in request expired. Reconnect from ChatGPT.');
      pending.delete(request_id);
      const code = remember(codes, { redirect: grant.redirect, challenge: grant.challenge, scopes: grant.scopes }, 120);
      grant.callback.searchParams.set('code', code);
      return res.clearCookie(cookieName, cookie).redirect(303, grant.callback.href);
    }
    if (action !== 'lan' || grant.lan) return res.status(400).send('This verification step is unavailable.');
    const input = req.body.serial ?? grant.defaultSerial;
    const serial = typeof input === 'string' && /^[A-Za-z0-9]{1,64}$/.test(input) && input.toUpperCase();
    if (!serial) return loginForm(res, request_id, grant, 400, 'Enter the serial number from your printer.');
    const ip = req.body.ip ?? grant.ip;
    if (!isIPv4(ip)) return loginForm(res, request_id, grant, 400, 'Enter the printer’s IPv4 address, such as 192.168.1.50.');
    grant.defaultSerial = serial;
    grant.ip = ip;
    if (!grant.owner && (serial !== config.serial || ip !== process.env.BAMBU_ONBOARDING_LAN_IP)) {
      grant.needsOwner = true;
      return loginForm(res, request_id, grant);
    }
    grant.busy = true;
    try {
      grant.lan = await onboard.verify({ ...req.body, serial, ip });
      grant.serial = serial;
      if (grant.expires <= now()) return res.status(403).send('Sign-in request expired. Reconnect from ChatGPT.');
      return loginForm(res, request_id, grant);
    } catch (err) {
      if (++grant.failures >= 5) {
        pending.delete(request_id);
        return res.status(429).send('Too many failed attempts. Reconnect from ChatGPT.');
      }
      const message = err instanceof UserError ? err.message : err.code === 'ERR_TLS_CERT_ALTNAME_INVALID'
        ? 'The printer certificate does not match this serial. Check the serial number and IP address.'
        : 'Could not verify LAN access. Check the IP address, access code and network connection.';
      return loginForm(res, request_id, grant, 401, message);
    } finally {
      grant.busy = false;
    }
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
