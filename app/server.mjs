import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { FleetManager } from './dist/fleet-manager.js';
import { registerStatusTools } from './dist/tools/status.js';
import { syncCloudPrinters } from './dist/tools/cloud.js';
import { localPrinters } from './local-printers.mjs';
import { listFiles } from './dist/ftp-client.js';
import { captureCameraFrame } from './camera.mjs';
import { printerFolder, printFileName } from './tool-args.mjs';
import { logToolCalls } from './call-log.mjs';
import { createUploadManager, MAX_CHUNK_BASE64, MAX_FILE_BYTES } from './sd-upload.mjs';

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
// ChatGPT rejected calls to tools whose schemas used regex escapes, `default` or
// `exclusiveMinimum` with a bare INVALID_ARGUMENT, while tools limited to plain types, lengths,
// numeric bounds and backslash-free patterns worked. Keep schemas to that subset and validate
// details in the handlers, where a bad value gets an actionable message.
const folder = z.string().max(256);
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
    inputSchema: { printer, path: folder.optional().describe('Printer folder to list; omit for "/" (storage root)') }, annotations: readOnly,
  }, async ({ printer, path }) => {
    const dir = printerFolder(path);
    const { ip, accessCode } = lanTarget(printer);
    return text(await listFiles(ip, accessCode, dir));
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
    description: 'Start an existing sliced file on one printer. path is its folder (omit for "/", where commit_sd_upload stores files) and file its bare name. Prefer cloud MQTT, otherwise use connected LAN MQTT. Never repeat after a timeout. For 3MF supply plate and ams_mapping.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema: {
      printer,
      path: folder.optional().describe('Folder containing the file, e.g. "/"; omit for "/"'),
      file: z.string().min(1).max(128).describe('Bare .gcode or .3mf file name, e.g. "part.gcode.3mf"'),
      plate: z.number().int().min(1).max(64).optional().describe('1-based plate number of a sliced 3MF'),
      ams_mapping: z.array(z.number().int().min(-1).max(255)).min(1).max(32).optional()
        .describe('One AMS tray index per filament used by the plate, in slicer order; -1 for external spool'),
      use_ams: z.boolean().optional(),
    },
  }, async ({ printer, path, file, ...rest }) => {
    const options = { path: printerFolder(path), file: printFileName(file), ...rest };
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

if (process.env.ENABLE_SD_UPLOAD === 'true' && local.size) {
  const uploads = createUploadManager({
    storageHint({ serial }) {
      const sdcard = fleet.preferred(serial)?.mqtt.getCachedStatus?.()?.sdcard;
      return sdcard === false ? 'The printer reports no SD card or storage inserted.' : '';
    },
  });
  const staging = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  const uploadId = z.string().uuid().describe('upload_id from begin_sd_upload');
  const reply = fn => async args => text(await fn(args));
  server.registerTool('begin_sd_upload', {
    description: 'Step 1 of uploading a sliced .gcode or .gcode.3mf to one LAN-configured printer\'s storage. '
      + 'Declare the exact byte size and SHA-256 of the whole file. Checks the printer login, folder and that the name is free. Never overwrites and never prints.',
    annotations: staging,
    inputSchema: {
      printer,
      file_name: z.string().min(1).max(96).describe('Destination file name ending in .gcode or .3mf, no slashes'),
      size_bytes: z.number().int().min(1).max(MAX_FILE_BYTES),
      sha256: z.string().regex(/^[0-9a-fA-F]{64}$/).describe('Hex SHA-256 of the whole file'),
      directory: z.string().max(200).optional().describe('Existing printer folder, default "/" (storage root, where start_print looks by default)'),
    },
  }, reply(({ printer: id, ...args }) => uploads.begin({ ...args, printer: id, target: lanTarget(id) })));
  server.registerTool('append_sd_upload', {
    description: `Step 2: send the next chunk of a staged upload as standard base64 (at most ${MAX_CHUNK_BASE64} characters). offset is the number of bytes already received; resend the same chunk after an error.`,
    annotations: staging,
    inputSchema: {
      upload_id: uploadId,
      offset: z.number().int().min(0),
      data_base64: z.string().min(4).max(MAX_CHUNK_BASE64 + 4096),
      chunk_sha256: z.string().regex(/^[0-9a-fA-F]{64}$/).optional().describe('Optional hex SHA-256 of this decoded chunk'),
    },
  }, reply(args => uploads.append(args)));
  server.registerTool('commit_sd_upload', {
    description: 'Step 3: verify size, SHA-256 and sliced-file structure, then write the file to the printer over LAN FTPS. Does not start a print; use start_print separately.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: { upload_id: uploadId },
  }, reply(args => uploads.commit(args)));
  server.registerTool('cancel_sd_upload', {
    description: 'Discard a staged upload that has not been committed. Nothing on the printer is changed.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { upload_id: uploadId },
  }, reply(args => uploads.cancel(args)));
}

const transport = new StdioServerTransport();
await server.connect(transport);
logToolCalls(transport);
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
