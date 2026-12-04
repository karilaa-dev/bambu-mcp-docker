import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { FleetManager } from './dist/fleet-manager.js';
import { registerStatusTools } from './dist/tools/status.js';
import { syncCloudPrinters } from './dist/tools/cloud.js';
import { localPrinters } from './local-printers.mjs';
import { listFiles } from './dist/ftp-client.js';
import { captureCameraFrame } from './camera.mjs';

const server = new McpServer({ name: 'bambu-cloud', version: '2.0.0' });
const local = new Map(localPrinters());
class PrinterFleet extends FleetManager {
  serials() {
    const serials = new Set(local.keys());
    for (const { config } of this.getAllPrinters()) serials.add(config.serialNumber);
    return [...serials].sort();
  }

  preferred(serial) {
    const cloud = this.getPrinter(`cloud-${serial}`);
    if (cloud?.mqtt.isConnected()) return cloud;
    const lan = this.getPrinter(`lan-${serial}`);
    if (lan?.mqtt.isConnected()) return lan;
  }

  resolvePrinters(id) {
    if (id?.startsWith('printer-')) {
      const target = this.preferred(id.slice('printer-'.length));
      if (!target) throw new Error(`No connected MQTT route for ${id}. Check list_printers and the container logs.`);
      return [target];
    }
    if (id && id !== 'all') return super.resolvePrinters(id);
    const serials = this.serials();
    if (!id && serials.length > 1) throw new Error("Multiple printers configured. Specify a printer ID from list_printers or use 'all'.");
    const targets = serials.map(serial => this.preferred(serial)).filter(Boolean);
    if (!targets.length) throw new Error('No connected MQTT routes. Check list_printers and the container logs.');
    return targets;
  }
}
const fleet = new PrinterFleet();
const readOnly = { readOnlyHint: true };
const printer = z.string().regex(/^(printer|cloud|lan)-[A-Za-z0-9-]+$/).describe('One printer ID from list_printers');
const directory = z.string().regex(/^\/[^\r\n\0]*$/).refine(p => !p.split('/').includes('..'));
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

let discoveryIssue = 'Connecting to Bambu Cloud. Try again shortly.';
const lanIssues = new Map();
server.registerTool('list_printers', {
  description: 'List each printer once. Use its ID for all tools. transport identifies the preferred connected MQTT route. lan_configured means local access is configured for file and camera requests.',
  inputSchema: {}, annotations: readOnly,
}, () => {
  const serials = fleet.serials();
  if (!serials.length && discoveryIssue) {
    return { isError: true, content: [{ type: 'text', text: discoveryIssue }] };
  }
  return text(serials.map(serial => {
    const cloud = fleet.getPrinter(`cloud-${serial}`);
    const route = fleet.preferred(serial);
    const entry = {
      id: `printer-${serial}`, name: cloud?.config.name?.replace(/ \(cloud\)$/, '') || serial,
      model: cloud?.config.model ?? local.get(serial)?.model ?? route?.config.model,
      transport: route?.config.mode ?? null, connected: Boolean(route), lan_configured: local.has(serial),
    };
    if (!route) entry.mqtt_issue = [discoveryIssue, lanIssues.get(`lan-${serial}`)].filter(Boolean).join(' ') || 'MQTT disconnected.';
    return entry;
  }));
});

// Reuse the pinned upstream status handlers, including their input schemas.
registerStatusTools({
  tool(name, description, inputSchema, handler) {
    server.registerTool(name, { description, inputSchema, annotations: readOnly }, handler);
  },
}, fleet);

function lanTarget(id) {
  const serial = id.slice(id.indexOf('-') + 1);
  const target = local.get(serial);
  if (!target?.ip || !target.accessCode) throw new Error('Configure this printer via LAN environment variables or bambu lan.');
  return { ...target, serial };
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
    description: 'Get one JPEG from a locally configured chamber camera (supports port 6000 and RTSPS models).',
    inputSchema: { printer }, annotations: readOnly,
  }, async ({ printer }) => {
    const { ip, accessCode, model, serial } = lanTarget(printer);
    const cloud = fleet.getPrinter(`cloud-${serial}`);
    const route = fleet.preferred(serial);
    const resolvedModel = cloud?.config.model ?? model ?? route?.config.model ?? '';
    const reportedUrl = route?.mqtt.getCachedStatus?.()?.ipcam?.rtsp_url;
    const jpeg = await captureCameraFrame(ip, accessCode, { model: resolvedModel, reportedUrl });
    return { content: [{ type: 'image', mimeType: 'image/jpeg', data: jpeg.toString('base64') }] };
  });
}

if (process.env.ENABLE_START_PRINT === 'true') {
  server.registerTool('start_print', {
    description: 'Start an existing sliced SD file on one printer. Prefer cloud MQTT, otherwise use connected LAN MQTT. Never repeat after a timeout. For 3MF supply plate and AMS mapping.',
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
      throw new Error('Set the printer model in BAMBU_PRINTER_MODEL or with bambu lan SERIAL IPV4 MODEL, then restart before printing via LAN.');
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
    const message = `Could not connect to ${id}. Check the printer IP, Access code, certificate and local MQTT availability on TCP 8883.`;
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
