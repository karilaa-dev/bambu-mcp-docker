import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { Client } from '/opt/bambu/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '/opt/bambu/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import { BambuMQTTClient } from '/opt/bambu/dist/mqtt-client.js';
import { printerFolder, printFileName } from '/opt/bambu/tool-args.mjs';

// Synthetic names only. The call shape matches what ChatGPT sent after a successful commit_sd_upload.
const FILE = 'fixture-plate.gcode.3mf';
const CHATGPT_START = { printer: 'printer-FIXTURE', path: '/', file: FILE, plate: 1, ams_mapping: [3], use_ams: true };

async function withServer(env, fn, stderr = 'inherit') {
  mkdirSync('/tmp/connector-config', { recursive: true });
  const transport = new StdioClientTransport({
    command: 'node', args: ['--experimental-test-module-mocks', '/opt/bambu/server.mjs'],
    env: {
      BAMBU_MCP_CONFIG_DIR: '/tmp/connector-config', BAMBU_PRINTER_SERIAL: 'FIXTURE', BAMBU_PRINTER_MODEL: 'X2D',
      BAMBU_LAN_IP: '192.0.2.1', BAMBU_LAN_ACCESS_CODE: 'test1234', ENABLE_START_PRINT: 'true', ENABLE_SD_UPLOAD: 'true',
      TEST_LAN_READS: '1', NODE_OPTIONS: '--import=/tests/printer-fixture.mjs', ...env,
    },
    stderr,
  });
  const client = new Client({ name: 'connector-test', version: '1' });
  let log = '';
  transport.stderr?.on('data', chunk => { log += chunk; });
  await client.connect(transport);
  try { await fn(client, () => log); } finally { await client.close(); }
}

// The subset every tool that worked through ChatGPT used. Anything else must be checked in the handler.
const ALLOWED = new Set([
  'type', 'properties', 'required', 'additionalProperties', '$schema', 'description', 'items',
  'enum', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems', 'pattern', 'format',
]);
function portabilityProblems(schema, at = '') {
  const problems = [];
  for (const [key, value] of Object.entries(schema)) {
    if (!ALLOWED.has(key)) problems.push(`${at}.${key}`);
    if (key === 'pattern' && /\\/.test(value)) problems.push(`${at}.pattern uses a backslash escape: ${value}`);
    if (key === 'properties') {
      for (const [name, child] of Object.entries(value)) problems.push(...portabilityProblems(child, `${at}.${name}`));
    }
    if (key === 'items') problems.push(...portabilityProblems(value, `${at}[]`));
  }
  return problems;
}

test('every published tool schema stays in the connector-portable subset', async () => {
  await withServer({}, async client => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), [
      'append_sd_upload', 'begin_sd_upload', 'cancel_sd_upload', 'commit_sd_upload', 'get_camera_frame',
      'get_status', 'get_version', 'list_files', 'list_printers', 'start_print',
    ]);
    for (const tool of tools) assert.deepEqual(portabilityProblems(tool.inputSchema, tool.name), [], tool.name);
    const start = tools.find(t => t.name === 'start_print').inputSchema;
    assert.deepEqual(start.required.sort(), ['file', 'printer']);
    assert.deepEqual(start.properties.plate, { type: 'integer', minimum: 1, maximum: 64, description: start.properties.plate.description });
    assert.equal(tools.find(t => t.name === 'list_files').inputSchema.required.join(), 'printer');
  });
});

test('the exact ChatGPT start_print shape reaches the printer client once, without a live printer', async () => {
  await withServer({}, async client => {
    const reply = await client.callTool({ name: 'start_print', arguments: CHATGPT_START });
    assert.equal(reply.isError, false, reply.content[0].text);
    const body = JSON.parse(reply.content[0].text);
    assert.equal(body.starts, 1);
    assert.equal(body.host, '192.0.2.1');
    const { printer, ...options } = CHATGPT_START;
    assert.deepEqual(body.options, options);

    // Omitted path defaults to the storage root used by commit_sd_upload.
    const { path, ...noPath } = CHATGPT_START;
    assert.equal(JSON.parse((await client.callTool({ name: 'start_print', arguments: noPath })).content[0].text).options.path, '/');

    // Bad values are rejected in the handler with actionable text, before any printer call.
    const reject = async (args, pattern) => {
      const r = await client.callTool({ name: 'start_print', arguments: { ...CHATGPT_START, ...args } });
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, pattern);
    };
    await reject({ path: '/../etc' }, /"\." or "\.\." segments/);
    await reject({ path: 'a\\b' }, /backslashes/);
    await reject({ file: 'cache/x.gcode.3mf' }, /bare \.gcode or \.3mf file name/);
    await reject({ file: 'x.stl' }, /bare \.gcode or \.3mf/);
    await reject({ plate: undefined }, /Specify plate and ams_mapping/);
    await reject({ plate: 0 }, /plate/);
    await reject({ printer: 'all' }, /printer/);
    const after = await client.callTool({ name: 'start_print', arguments: CHATGPT_START });
    assert.equal(JSON.parse(after.content[0].text).starts, 3, 'rejected calls never reached printFile');
  });
});

test('list_files accepts "/", "/cache" and an omitted path', async () => {
  await withServer({}, async client => {
    const list = async args => JSON.parse((await client.callTool({ name: 'list_files', arguments: { printer: 'printer-FIXTURE', ...args } })).content[0].text);
    assert.deepEqual(await list({ path: '/' }), ['root.gcode']);
    assert.deepEqual(await list({}), ['root.gcode']);
    assert.deepEqual(await list({ path: '/cache' }), ['job.gcode']);
    assert.deepEqual(await list({ path: 'cache/' }), ['job.gcode']);
  });
});

test('argument helpers normalize folders and reject unsafe names', () => {
  assert.equal(printerFolder(undefined), '/');
  assert.equal(printerFolder(''), '/');
  assert.equal(printerFolder('//cache'), '/cache/');
  assert.equal(printerFolder('/a/b/'), '/a/b/');
  assert.throws(() => printerFolder('/a/./b'), /segments/);
  assert.throws(() => printerFolder('/a\nb'), /control/);
  assert.equal(printFileName('Part (2).GCODE'), 'Part (2).GCODE');
  assert.throws(() => printFileName('a\\b.gcode'), /bare/);
});

// Exercise the patched upstream command builder directly; sendCommand is replaced, so nothing is sent.
async function projectFile(model, options) {
  const mqtt = new BambuMQTTClient({ model, deviceId: 'FIXTURE' });
  mqtt.sendCommand = async (command, params) => ({ command, params });
  return mqtt.printFile({ file: FILE, plate: 1, ams_mapping: [3], use_ams: true, ...options });
}

test('X2D and other non-legacy printers get ftp:/// project URLs; legacy printers keep sdcard URLs', async () => {
  for (const model of ['X2D', 'N6', 'Bambu Lab X2D', 'H2D', 'O1D', 'P2S']) {
    const { command, params } = await projectFile(model, { path: '/' });
    assert.equal(command, 'print.project_file');
    assert.equal(params.url, `ftp:///${FILE}`, model);
    assert.equal(params.param, 'Metadata/plate_1.gcode');
    assert.deepEqual(params.ams_mapping, [3]);
    assert.equal(params.use_ams, true);
    assert.equal(params.subtask_name, FILE);
    assert.ok(!('file' in params), `${model} must not send file`);
  }
  assert.equal((await projectFile('X2D', { path: '/cache/' })).params.url, `ftp:///cache/${FILE}`, 'no doubled slashes');
  assert.equal((await projectFile('H2D', {})).params.nozzle_offset_cali, 0, 'H2D keeps its calibration flag');
  for (const model of ['X1C', 'BL-P001', 'P1S', 'C12', 'A1 mini', 'N1', '']) {
    const { params } = await projectFile(model, { path: '/cache/' });
    assert.equal(params.url, `file:///sdcard/cache/${FILE}`, model || '(no model)');
    assert.equal(params.file, FILE);
  }
  assert.equal((await projectFile('P1S', { path: '/' })).params.url, `file:///sdcard/${FILE}`);
});

test('each tools/call is logged with name and outcome, never arguments', async () => {
  await withServer({}, async (client, log) => {
    await client.callTool({ name: 'start_print', arguments: CHATGPT_START });
    await client.callTool({ name: 'start_print', arguments: { ...CHATGPT_START, path: '/../secret-dir' } });
    await client.callTool({ name: 'list_files', arguments: { printer: 'printer-FIXTURE' } });
    await client.callTool({ name: 'no_such_tool', arguments: {} });
    await new Promise(resolve => setTimeout(resolve, 100));
    const lines = log().split('\n').filter(line => line.startsWith('tools/call '));
    assert.equal(lines.length, 4, log());
    assert.match(lines[0], /^tools\/call start_print -> ok \(\d+ ms\)$/);
    assert.match(lines[1], /^tools\/call start_print -> tool error: path must not contain/);
    assert.match(lines[2], /^tools\/call list_files -> ok/);
    assert.match(lines[3], /^tools\/call no_such_tool -> tool error: .*not found/);
    for (const secret of ['test1234', FILE, '"ams_mapping"']) assert.ok(!log().includes(secret), `${secret} leaked into logs`);
  }, 'pipe');
});
