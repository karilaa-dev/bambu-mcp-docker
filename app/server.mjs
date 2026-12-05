import express from 'express';
import { installOAuth } from './oauth.mjs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { FleetManager } from './dist/fleet-manager.js';
import { loadConfig, setLocalPrinters } from './dist/config.js';
import { decodeIp, getCamera } from './dist/camera-store.js';
import { registerAmsTools } from './dist/tools/ams.js';
import { registerCameraTools } from './dist/tools/camera.js';
import { registerCloudTools, syncCloudPrinters } from './dist/tools/cloud.js';
import { registerFileTools } from './dist/tools/files.js';
import { registerGcodeTools } from './dist/tools/gcode.js';
import { registerHardwareTools } from './dist/tools/hardware.js';
import { registerManagementTools } from './dist/tools/management.js';
import { registerPrintControlTools } from './dist/tools/print-control.js';
import { registerSigningTools } from './dist/tools/signing.js';
import { registerStatusTools } from './dist/tools/status.js';
import { localPrinters } from './local-printers.mjs';
import { logToolCalls } from './call-log.mjs';

setLocalPrinters(localPrinters().map(([serial, entry]) => ({
  id: `lan-${serial}`, name: `${serial} (LAN)`, serialNumber: serial, mode: 'lan',
  host: entry.ip, accessCode: entry.accessCode, model: entry.model,
})));

function distinctPrinters(printers) {
  const routes = new Map();
  for (const printer of printers) {
    const { serialNumber, mode } = printer.config;
    const previous = routes.get(serialNumber);
    if (!previous || (printer.mqtt?.isConnected() && (mode === 'cloud' || !previous.mqtt?.isConnected()))) {
      routes.set(serialNumber, printer);
    }
  }
  return [...routes.values()];
}

// Cloud MQTT and LAN storage can be configured for the same physical printer.
function withLanAddress(printer) {
  if (printer?.config.mode !== 'cloud') return printer;
  const { config, mqtt } = printer;
  const lan = loadConfig().printers.find(p => p.mode !== 'cloud' && p.serialNumber === config.serialNumber);
  const camera = getCamera(config.serialNumber);
  const host = lan?.host || camera?.ip || decodeIp(mqtt?.getCachedStatus()?.net?.info?.[0]?.ip);
  return { ...printer, config: { ...config, host, accessCode: lan?.accessCode || camera?.accessCode } };
}

class PrinterFleet extends FleetManager {
  getPrinter(id) { return withLanAddress(super.getPrinter(id)); }
  getAllPrinters() { return distinctPrinters(super.getAllPrinters()).map(withLanAddress); }
}
const fleet = new PrinterFleet();

// FTPS uses saved LAN credentials even while MQTT is disconnected.
const files = new FleetManager();
const fileConnection = config => fleet.getPrinter(config.id) || withLanAddress({ config });
files.getAllPrinters = () => distinctPrinters(loadConfig().printers.map(fileConnection));
files.getPrinter = id => {
  const config = loadConfig().printers.find(p => p.id === id);
  return config && fileConnection(config);
};

const readOnlyTools = new Set(['list_printers', 'get_status', 'get_version', 'list_files', 'get_camera_frame', 'cloud_status']);
// File transfers can overwrite a destination. Print starts and arbitrary G-code can irreversibly alter a job.
const destructiveTools = new Set([
  'add_printer', 'remove_printer', 'sync_cloud_printers', 'cloud_logout', 'set_camera_access',
  'upload_file', 'download_file', 'delete_file', 'start_print', 'start_prints', 'stop_print', 'skip_objects', 'send_gcode',
]);
// These tools accept a caller-selected network destination.
const openWorldTools = new Set(['add_printer', 'get_camera_frame']);

const app = express();
app.get('/health', (_req, res) => res.json({ ready: true }));
const oauthEnabled = installOAuth(app);
app.use('/mcp', (req, res, next) => {
  if (req.headers.origin !== undefined && req.headers.origin !== process.env.MCP_ALLOWED_ORIGIN) {
    return res.sendStatus(403);
  }
  next();
});
app.post('/mcp', express.json(), async (req, res) => {
  const server = new McpServer({ name: 'bambu-farm', version: '1.0.0' });
  const tools = {
    tool(name, description, inputSchema, handler) {
      return server.registerTool(name, {
        description, inputSchema,
        annotations: {
          readOnlyHint: readOnlyTools.has(name),
          destructiveHint: destructiveTools.has(name),
          openWorldHint: openWorldTools.has(name),
        },
        _meta: oauthEnabled ? { securitySchemes: [{ type: 'oauth2', scopes: ['bambu.mcp'] }] } : undefined,
      }, handler);
    },
  };
  registerManagementTools(tools, fleet);
  registerStatusTools(tools, fleet);
  registerPrintControlTools(tools, fleet);
  registerHardwareTools(tools, fleet);
  registerFileTools(tools, files);
  registerCameraTools(tools, fleet);
  registerAmsTools(tools, fleet);
  registerGcodeTools(tools, fleet);
  registerSigningTools(tools);
  registerCloudTools(tools, fleet);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  logToolCalls(transport);
  res.once('close', () => server.close());
  await transport.handleRequest(req, res, req.body);
});
app.all('/mcp', (_req, res) => res.set('Allow', 'POST').sendStatus(405));
app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || 500;
  const message = status === 413 ? 'Request too large' : status === 400 ? 'Invalid JSON' : 'MCP request failed';
  res.status(status).json({ jsonrpc: '2.0', id: null, error: { code: status === 400 ? -32700 : -32603, message } });
});
app.listen(8000, '0.0.0.0', () => console.error('MCP listening on port 8000 at /mcp'));

for (const config of loadConfig().printers.filter(p => p.mode !== 'cloud')) {
  fleet.connectPrinter(config).catch(err => console.error(`Could not connect to ${config.id}: ${err.message}`));
}
syncCloudPrinters(fleet).then(result => {
  if (result.error) console.error(result.error);
  for (const failure of result.failed) console.error(`Could not connect to ${failure.id}: ${failure.error}`);
}).catch(err => console.error(`Cloud discovery failed: ${err.message}`));
