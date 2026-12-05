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
import { CloudSignInError, PrinterOwnershipError } from './onboarding.mjs';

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
  const serial = process.env.BAMBU_PRINTER_SERIAL;
  if (serial && !/^[A-Za-z0-9]+$/.test(serial)) throw new Error('Set BAMBU_PRINTER_SERIAL to the serial number of the printer to authorize.');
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
function tokenStore(config) {
  const file = '/config/oauth-tokens.sqlite';
  closeSync(openSync(file, 'a', 0o600));
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS tokens (access BLOB PRIMARY KEY, refresh BLOB UNIQUE NOT NULL, scopes TEXT NOT NULL, access_exp INTEGER NOT NULL, refresh_exp INTEGER NOT NULL)');
  const key = digest(JSON.stringify([config.resource.href, config.oauth_client_id, config.oauth_client_secret, config.serial]));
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

function setupForms(grant, form) {
  const serialField = id => `<label for="${id}">Printer serial number</label>
<input id="${id}" name="serial" value="${grant.serial || grant.defaultSerial || ''}" pattern="[A-Za-z0-9]+" maxlength="64" autocapitalize="none" spellcheck="false" ${grant.serial ? 'readonly' : 'required'}>`;
  if (grant.needsOwner) {
    return form('unlock', 'Unlock printer setup', `<p>Enter the OAuth client secret you used to configure this connector in ChatGPT to choose a printer for this server.</p>
<label for="setup-secret">Connector client secret</label><input id="setup-secret" type="password" name="setup_secret" autocomplete="current-password" required>`, 'Continue to printer setup');
  }
  const forms = [];
  if (!grant.cloud) {
    if (grant.cloudLogin?.candidate) {
      const reset = '<button type="submit" name="action" value="cloud_reset" formnovalidate>Use a different Bambu account</button>';
      if (grant.cloudLogin.candidate.username) {
        forms.push(form('cloud_printer', 'Verify your printer', '', 'Retry printer check', reset));
      } else {
        forms.push(form('cloud_account', 'Complete Bambu sign-in', `<p id="account-help">Bambu accepted your code. In Bambu Studio, open the configuration folder and find the numbered folder under <code>user/</code> for this account.</p>
<label for="account-id">Bambu account ID</label><input id="account-id" name="account_id" type="text" inputmode="numeric" pattern="[0-9]{1,20}" maxlength="20" aria-describedby="account-help" required>`, 'Verify printer access', reset));
      }
    } else if (grant.challengeType) {
      const label = grant.challengeType === 'tfa' ? 'Code from your authenticator app' : 'Code emailed by Bambu Lab';
      forms.push(form('cloud_verify', 'Verify your Bambu account', `<label for="code">${label}</label>
<input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>`, 'Verify code',
      '<button type="submit" name="action" value="cloud_reset" formnovalidate>Request another code</button>'));
    } else {
      forms.push(form('cloud_send', 'Connect Bambu Cloud', `${serialField('cloud-serial')}<label for="email">Bambu account email</label>
<input id="email" name="email" type="email" autocomplete="email" autocapitalize="none" spellcheck="false" maxlength="254" required>
<label for="region">Account region</label><select id="region" name="region"><option value="US">Global</option><option value="China">Mainland China</option></select>`, 'Send verification code'));
    }
  }
  if (!grant.lan) {
    forms.push(form('lan', 'Connect over LAN', `${serialField('lan-serial')}
<label for="lan-ip">Printer LAN IP address</label>
<input id="lan-ip" name="ip" value="${grant.ip || ''}" placeholder="192.168.1.50" maxlength="15" spellcheck="false" required>
<label for="lan-model">Printer model (optional)</label><input id="lan-model" name="model" maxlength="40" placeholder="P1S">
<label for="access_code">Printer access code</label><p id="lan-help">Find the eight-character code in your printer’s network settings to enable SD file transfers and camera setup.</p>
<input id="access_code" aria-describedby="lan-help" name="access_code" type="password" autocomplete="current-password" pattern="[A-Za-z0-9]{8}" maxlength="8" required>`, 'Verify LAN access'));
  }
  if (grant.cloud || grant.lan) {
    let label = 'Review connection';
    if (!grant.lan) label = 'Skip LAN and review';
    if (!grant.cloud) label = 'Skip Bambu Cloud and review';
    forms.push(form('review', 'Ready to continue?', '', label));
  }
  return forms.join('');
}

function loginForm(res, id, grant, status = 200, error = '') {
  // Only validated serials and IPv4 addresses may be echoed. Never reflect credentials.
  const form = (action, title, fields, submit, secondary = '') => `<form method="post" action="/login" aria-labelledby="${action}">
<h2 id="${action}">${title}</h2><input type="hidden" name="request_id" value="${id}">
${fields}<button type="submit" name="action" value="${action}">${submit}</button>${secondary}</form>`;
  const title = grant.reviewing ? 'Review ChatGPT access' : 'Set up your printer';
  const summary = `<dl><div><dt>Bambu Cloud</dt><dd>${grant.cloud ? 'Verified' : grant.reviewing ? 'Skipped' : 'Awaiting setup'}</dd></div>
<div><dt>Printer LAN</dt><dd>${grant.lan ? 'Verified' : grant.reviewing ? 'Skipped' : 'Awaiting setup'}</dd></div></dl>`;
  const offline = grant.cloudOffline ? '<button type="submit" name="action" value="authorize_offline">Return to ChatGPT with cloud control offline</button>' : '';
  const content = grant.reviewing
    ? form('authorize', 'Allow printer access?', '<p>ChatGPT can read printer status, manage files and control prints. Approving saves the verified connections for future requests.</p>',
      grant.cloudOffline ? 'Retry cloud connection' : 'Allow access and return to ChatGPT',
      offline + '<button type="submit" name="action" value="edit_setup">Back to printer setup</button>')
    : setupForms(grant, form);
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  // Preserve Origin on form POSTs without including the authorization query in Referer.
  res.set('Referrer-Policy', 'strict-origin');
  res.status(status).send(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Bambu MCP</title>
<style>
body{font:1rem/1.5 system-ui;color:#192d26;background:#f4f7f5;max-width:33rem;margin:2rem auto;padding:0 1rem}
h1,h2{line-height:1.2;margin:.3rem 0 .8rem}h2{font-size:1.25rem}
dl,form{background:white;border:1px solid #c4d2c9;border-radius:.8rem;padding:1.2rem;margin:1rem 0}
dl div{display:flex;justify-content:space-between;gap:1rem}dl div+div{margin-top:.5rem}dd{margin:0;font-weight:600}
label,input,select,button{display:block}input,select,button{box-sizing:border-box;font:inherit;padding:.65rem;width:100%;min-height:3rem;border:1px solid #65786e;border-radius:.4rem}
input,select{margin:.25rem 0 1rem}button{background:#176249;color:white;cursor:pointer;font-weight:600}
button+button{margin-top:.5rem;background:white;color:#174e3b}:focus-visible{outline:3px solid #185cad;outline-offset:3px}
[role=alert]{padding:.75rem;background:#fff0de;border-inline-start:4px solid #935015}
</style><main><small>Step ${grant.reviewing ? '2' : '1'} of 2</small><h1>${title}</h1>
<p>${grant.reviewing ? 'Check your connections before returning to ChatGPT.' : 'Verify the connections you want to use. You’ll review them before granting ChatGPT access.'}</p>
${grant.needsOwner ? '' : summary}
${grant.reviewing ? `<p>Printer <strong>${grant.serial}</strong>${grant.lan ? ` at <strong>${grant.lan.ip}</strong>` : ''}</p>` : ''}
${error ? `<p role="alert">${error}</p>` : ''}${content}</main></html>`);
}

export function installOAuth(app, onboard) {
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
    const id = remember(pending, { defaultSerial: config.serial, ip: process.env.BAMBU_ONBOARDING_LAN_IP, needsOwner: !config.serial, browser, callback, redirect: redirect_uri, scopes, challenge: code_challenge, failures: 0 }, 600);
    res.cookie(cookieName, browser, { ...cookie, maxAge: 600000 });
    loginForm(res, id, pending.get(id));
  });
  const sendLimit = rateLimit({ ...limit, limit: 3, windowMs: 600000, skip: req => req.body?.action !== 'cloud_send' });
  const proofLimit = rateLimit({
    ...limit, limit: 10, windowMs: 600000, skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.statusCode < 400 || res.statusCode >= 500,
    skip: req => !['unlock', 'cloud_verify', 'cloud_account', 'cloud_printer', 'lan'].includes(req.body?.action),
  });
  app.post('/login', rateLimit({ ...limit, limit: 60 }), express.urlencoded({ extended: false, limit: '8kb' }), sendLimit, proofLimit, async (req, res) => {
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
    if (action === 'review') {
      if (!grant.cloud && !grant.lan) return res.status(403).send('Verify access to your printer first.');
      grant.reviewing = true;
      return loginForm(res, request_id, grant);
    }
    if (action === 'edit_setup') {
      grant.reviewing = false;
      grant.cloudOffline = false;
      return loginForm(res, request_id, grant);
    }
    if (action === 'authorize' || action === 'authorize_offline') {
      if (!grant.reviewing) return loginForm(res, request_id, grant, 403, 'Review your connections before granting access.');
      if (action === 'authorize_offline' && !grant.cloudOffline) return res.sendStatus(400);
      if (action === 'authorize') {
        grant.busy = true;
        try {
          if (await onboard(action, {}, grant) === 'cloud_offline') {
            grant.cloudOffline = true;
            return loginForm(res, request_id, grant, 503, 'Your settings were saved. Cloud MQTT could not connect. Retry or continue with cloud control offline.');
          }
        } catch {
          return loginForm(res, request_id, grant, 503, 'Could not apply printer settings. Try again.');
        } finally {
          grant.busy = false;
        }
      }
      if (grant.expires <= now()) return res.status(403).send('Sign-in request expired. Reconnect from ChatGPT.');
      pending.delete(request_id);
      const code = remember(codes, { redirect: grant.redirect, challenge: grant.challenge, scopes: grant.scopes }, 120);
      grant.callback.searchParams.set('code', code);
      return res.clearCookie(cookieName, cookie).redirect(303, grant.callback.href);
    }
    if (grant.reviewing) return loginForm(res, request_id, grant, 409, 'Go back to printer setup to change your connections.');
    if (action === 'cloud_reset' && grant.challengeType && !grant.cloud) {
      grant.challengeType = undefined;
      delete grant.cloudLogin;
      if (!grant.lan) delete grant.serial;
      return loginForm(res, request_id, grant);
    }
    const candidate = grant.cloudLogin?.candidate;
    const allowed = (action === 'lan' && !grant.lan)
      || (action === 'cloud_send' && !grant.cloud && !grant.challengeType)
      || (action === 'cloud_verify' && !grant.cloud && grant.challengeType && !candidate)
      || (action === 'cloud_account' && candidate && !candidate.username)
      || (action === 'cloud_printer' && candidate?.username);
    if (!allowed) return res.status(400).send('This verification step is unavailable.');
    const serial = req.body.serial ?? grant.serial ?? grant.defaultSerial;
    if (typeof serial !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(serial) || (grant.serial && grant.serial !== serial)) {
      return loginForm(res, request_id, grant, 400, 'Enter the serial number from your printer. Both connections must use the same printer.');
    }
    if (!grant.owner && !grant.serial && serial !== config.serial) {
      grant.defaultSerial = serial;
      grant.needsOwner = true;
      return loginForm(res, request_id, grant);
    }
    if (action === 'lan') {
      const ip = req.body.ip ?? grant.ip;
      if (!isIPv4(ip)) return loginForm(res, request_id, grant, 400, 'Enter the printer’s IPv4 address, such as 192.168.1.50.');
      grant.ip = ip;
      if (!grant.owner && !grant.cloud && ip !== process.env.BAMBU_ONBOARDING_LAN_IP) {
        grant.needsOwner = true;
        return loginForm(res, request_id, grant);
      }
    }
    grant.busy = true;
    try {
      const result = await onboard(action, { ...req.body, serial }, grant);
      grant.serial = serial;
      if (grant.expires <= now()) return res.status(403).send('Sign-in request expired. Reconnect from ChatGPT.');
      grant.cloudOffline = false;
      if (action === 'cloud_send') grant.challengeType = 'email';
      else if (result === 'tfa') grant.challengeType = 'tfa';
      return loginForm(res, request_id, grant);
    } catch (err) {
      if (err instanceof CloudSignInError && err.status === 503) return loginForm(res, request_id, grant, err.status, err.message);
      if (++grant.failures >= 5) {
        pending.delete(request_id);
        return res.status(429).send('Too many failed attempts. Reconnect from ChatGPT.');
      }
      if (err instanceof CloudSignInError) return loginForm(res, request_id, grant, err.status, err.message);
      if (err instanceof PrinterOwnershipError) {
        grant.challengeType = undefined;
        delete grant.cloudLogin;
        if (!grant.lan) delete grant.serial;
        return loginForm(res, request_id, grant, 401, 'Bambu Cloud could not confirm this printer belongs to your account. Check the account in Bambu Handy.');
      }
      const message = action === 'cloud_send' ? 'Could not send a code. Check your Bambu account email and region.'
        : 'Could not verify access to this printer. Check your code and try again.';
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
