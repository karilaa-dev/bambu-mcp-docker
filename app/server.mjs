import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { installOAuth } from './oauth.mjs';
import { createPrinterOnboarding } from './onboarding.mjs';
import { CameraPool } from './camera.mjs';
import { Fleet } from './fleet.mjs';
import { describeError } from './errors.mjs';
import { logToolCalls } from './call-log.mjs';
import { toolCatalog } from './tools/catalog.mjs';
import manifest from '../package.json' with { type: 'json' };

function milliseconds(name, fallback, min, max) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be between ${min} and ${max} milliseconds.`);
  return value;
}

// All HTTP requests share the devices, independent of the MCP session.
const cameras = new CameraPool({
  idleMs: milliseconds('BAMBU_CAMERA_IDLE_MS', 30_000, 1000, 600_000),
  maxAgeMs: milliseconds('BAMBU_CAMERA_MAX_AGE_MS', 1000, 0, 10_000),
});
const fleet = new Fleet(cameras);
const app = express();
app.disable('x-powered-by');
app.get('/health', (_req, res) => res.json({ ready: true }));
const profile = process.env.BAMBU_TOOL_PROFILE || 'standard';
const oauthEnabled = installOAuth(app, createPrinterOnboarding(fleet), profile);
const definitions = toolCatalog(fleet, { oauth: oauthEnabled, profile });

app.use('/mcp', (req, res, next) => {
  if (req.headers.origin !== undefined && req.headers.origin !== process.env.MCP_ALLOWED_ORIGIN) {
    return res.sendStatus(403);
  }
  next();
});
app.post('/mcp', express.json(), async (req, res) => {
  const server = new McpServer({ name: 'bambu-farm', version: manifest.version });
  for (const [name, { config, call }] of definitions) server.registerTool(name, config, call);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once('close', () => server.close().catch(() => {}));
  await server.connect(transport);
  logToolCalls(transport);
  await transport.handleRequest(req, res, req.body);
});
app.all('/mcp', (_req, res) => res.set('Allow', 'POST').sendStatus(405));
app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || 500;
  const message = status === 413 ? 'Request too large' : status === 400 ? 'Invalid JSON' : 'MCP request failed';
  res.status(status).json({ jsonrpc: '2.0', id: null, error: { code: status === 400 ? -32700 : -32603, message } });
});

const http = app.listen(8000, '0.0.0.0', () => console.error('MCP listening on port 8000 at /mcp'));
fleet.refreshLan().catch(err => console.error('LAN setup failed. ' + describeError(err)));

async function shutdown() {
  http.close();
  await fleet.close();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
