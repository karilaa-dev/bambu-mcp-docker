import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { FleetManager } from './dist/fleet-manager.js';
import { registerStatusTools } from './dist/tools/status.js';
import { syncCloudPrinters } from './dist/tools/cloud.js';
import { localPrinters } from './local-printers.mjs';
import { listFiles } from './dist/ftp-client.js';
import { captureFrame } from './dist/camera-client.js';

const server = new McpServer({ name: 'bambu-cloud', version: '2.0.0' });
class PrinterFleet extends FleetManager {
  resolvePrinters(id) {
    if (id && id !== 'all') return super.resolvePrinters(id);
    // A read for "all" or an implicit single printer should query each device once.
    const routes = new Map();
    for (const route of this.getAllPrinters()) {
      const serial = route.config.serialNumber;
      const selected = routes.get(serial);
      if (!selected || (route.mqtt.isConnected() && (!selected.mqtt.isConnected() || route.config.mode === 'cloud'))) {
        routes.set(serial, route);
      }
    }
    if (routes.size && (id === 'all' || routes.size === 1)) return [...routes.values()];
    return super.resolvePrinters(id);
  }
}
const fleet = new PrinterFleet();
const local = new Map(localPrinters());
const readOnly = { readOnlyHint: true };
const printer = z.string().regex(/^(cloud|lan)-[A-Za-z0-9-]+$/).describe('One route ID, cloud-SERIAL or lan-SERIAL');
const directory = z.string().regex(/^\/[^\r\n\0]*$/).refine(p => !p.split('/').includes('..'));
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

let discoveryIssue = 'Connecting to Bambu Cloud. Try again shortly.';
const lanIssues = new Map();
server.registerTool('list_printers', {
  description: 'List MQTT routes. cloud-SERIAL and lan-SERIAL with the same serial reach the same physical printer.',
  inputSchema: {}, annotations: readOnly,
}, () => {
  if (!fleet.size && (discoveryIssue || lanIssues.size)) {
    return { isError: true, content: [{ type: 'text', text: [discoveryIssue, ...lanIssues.values()].filter(Boolean).join('\n') }] };
  }
  return text(fleet.getAllPrinters().map(({ config, mqtt }) => ({
    id: config.id, name: config.name, model: config.model, transport: config.mode, connected: mqtt.isConnected(),
  })));
});

// Reuse the pinned upstream status handlers, including their input schemas.
registerStatusTools({
  tool(name, description, inputSchema, handler) {
    server.registerTool(name, { description, inputSchema, annotations: readOnly }, handler);
  },
}, fleet);

function lanTarget(id) {
  const target = local.get(id.slice(id.indexOf('-') + 1));
  if (!target?.ip || !target.accessCode) throw new Error('Configure this printer with bambu lan.');
  return target;
}

if (local.size) {
  server.registerTool('list_files', {
    description: 'List an SD directory on a locally configured printer over implicit FTPS.',
    inputSchema: { printer, path: directory.default('/') }, annotations: readOnly,
  }, async ({ printer, path }) => {
    const { ip, accessCode } = lanTarget(printer);
    return text(await listFiles(ip, accessCode, path));
  });
  server.registerTool('get_camera_frame', {
    description: 'Get one JPEG from a locally configured chamber camera.',
    inputSchema: { printer }, annotations: readOnly,
  }, async ({ printer }) => {
    const { ip, accessCode } = lanTarget(printer);
    const jpeg = await captureFrame(ip, accessCode);
    return { content: [{ type: 'image', mimeType: 'image/jpeg', data: jpeg.toString('base64') }] };
  });
}

if (process.env.ENABLE_START_PRINT === 'true') {
  server.registerTool('start_print', {
    description: 'Start an existing sliced SD file using exactly one MQTT route. Never repeat through another route after a timeout. For 3MF supply plate and AMS mapping.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema: {
      printer, path: directory,
      file: z.string().regex(/^[^/\\\r\n\0]+\.(3mf|gcode)$/i),
      plate: z.number().int().positive().optional(),
      ams_mapping: z.array(z.number().int().min(-1)).min(1).optional(),
      use_ams: z.boolean().optional(),
    },
  }, async ({ printer, ...options }) => {
    if (/\.3mf$/i.test(options.file) && (!options.plate || !options.ams_mapping)) {
      throw new Error('Specify plate and ams_mapping for a sliced 3MF.');
    }
    const [target] = fleet.resolvePrinters(printer);
    if (target.config.mode === 'lan' && !target.config.model) {
      throw new Error('Set the printer model with bambu lan SERIAL IPV4 MODEL, then restart before printing via LAN.');
    }
    const reply = await target.mqtt.printFile(options);
    const failed = reply?.error || (reply?.result && String(reply.result).toLowerCase() !== 'success')
      || (reply?.reason && String(reply.reason).toLowerCase() !== 'success');
    return { ...text(reply), isError: Boolean(failed) };
  });
}

await server.connect(new StdioServerTransport());
for (const [serial, entry] of local) {
  const id = `lan-${serial}`;
  lanIssues.set(id, `Connecting to ${id}.`);
  fleet.connectPrinter({
    id, name: `${serial} (LAN)`, mode: 'lan', host: entry.ip, accessCode: entry.accessCode,
    serialNumber: serial, model: entry.model || (serial === process.env.BAMBU_PRINTER_SERIAL ? process.env.BAMBU_PRINTER_MODEL : undefined),
  }).then(() => lanIssues.delete(id)).catch(() => {
    const message = `Could not connect to ${id}. Check the printer IP, WLAN code, certificate and local MQTT availability on TCP 8883.`;
    lanIssues.set(id, message);
    console.error(message);
  });
}
syncCloudPrinters(fleet).then(result => {
  if (!result.loggedIn) discoveryIssue = local.size ? '' : 'Missing Bambu login. Run bambu login in the container console, then restart.';
  else if (result.error?.includes('HTTP 403')) discoveryIssue = 'Bambu denied printer discovery (HTTP 403). Set BAMBU_PRINTER_SERIAL to the serial of a printer bound to this account in the container settings.';
  else if (result.error) discoveryIssue = 'Bambu printer discovery failed. Check the saved login, region and outbound HTTPS.';
  else if (result.failed.length) discoveryIssue = 'Cloud MQTT connection failed for one or more printers. Check the printer serial, account binding, region and outbound TCP 8883.';
  else discoveryIssue = '';
  if (discoveryIssue) console.error(discoveryIssue);
  console.error(`Cloud MQTT connected ${result.connected.length} of ${result.devices.length} printers.`);
}).catch(() => {
  discoveryIssue = 'Could not initialize cloud printers. Check container logs and appdata permissions, then restart.';
  console.error(discoveryIssue);
});
