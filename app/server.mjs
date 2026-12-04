import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { FleetManager } from './dist/fleet-manager.js';
import { registerStatusTools } from './dist/tools/status.js';
import { syncCloudPrinters } from './dist/tools/cloud.js';
import { getCamera, loadCameras } from './dist/camera-store.js';
import { listFiles } from './dist/ftp-client.js';
import { captureFrame } from './dist/camera-client.js';

const server = new McpServer({ name: 'bambu-cloud', version: '2.0.0' });
const fleet = new FleetManager();
const readOnly = { readOnlyHint: true };
const printer = z.string().regex(/^cloud-[A-Za-z0-9-]+$/).describe('One cloud printer ID from list_printers');
const directory = z.string().regex(/^\/[^\r\n\0]*$/).refine(p => !p.split('/').includes('..'));
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

server.registerTool('list_printers', {
  description: 'List cloud printers connected during account discovery.',
  inputSchema: {}, annotations: readOnly,
}, () => text(fleet.getAllPrinters().map(({ config, mqtt }) => ({
  id: config.id, name: config.name, model: config.model, connected: mqtt.isConnected(),
}))));

// Reuse the pinned upstream status handlers, including their input schemas.
registerStatusTools({
  tool(name, description, inputSchema, handler) {
    server.registerTool(name, { description, inputSchema, annotations: readOnly }, handler);
  },
}, fleet);

function lanTarget(id) {
  const target = getCamera(id.slice('cloud-'.length));
  if (!target?.ip || !target.accessCode) throw new Error('Configure this printer with bambu lan.');
  return target;
}

if (Object.keys(loadCameras()).length) {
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
    description: 'Start an existing sliced SD file on one printer. Supply the exact directory. For 3MF supply plate and AMS mapping.',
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
    const reply = await target.mqtt.printFile(options);
    const failed = reply?.error || (reply?.result && String(reply.result).toLowerCase() !== 'success')
      || (reply?.reason && String(reply.reason).toLowerCase() !== 'success');
    return { ...text(reply), isError: Boolean(failed) };
  });
}

await server.connect(new StdioServerTransport());
syncCloudPrinters(fleet).then(result => {
  if (result.error) console.error('Cloud discovery failed. Check login and outbound connectivity.');
  else console.error(`Cloud discovery connected ${result.connected.length} of ${result.devices.length} printers.`);
}).catch(() => console.error('Cloud discovery failed. Check login and restart.'));
