import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Client } from '/opt/bambu/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '/opt/bambu/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import { BambuMQTTClient } from '/opt/bambu/dist/mqtt-client.js';
import { connectClient, withHttpServer } from './http-client.mjs';

function cli(...args) {
  return spawnSync('bambu', args, { encoding: 'utf8', timeout: 5000 });
}

test('CLI help and configuration checks are available before startup', () => {
  assert.notEqual(process.getuid(), 0);
  const help = cli();
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Commands:.*diagnose/);
  assert.equal(cli('help').stdout, help.stdout);
  assert.match(cli('check').stderr, /Bambu credentials/);
  assert.match(cli('login').stderr, /interactive console/);
  assert.equal(cli('health').status, 1);
});

test('HTTP clients discover the upstream tool definitions with read/write annotations', async () => {
  await withHttpServer({}, async client => {
    assert.equal(cli('health').status, 0);
    const upstream = new Client({ name: 'reference', version: '1' });
    const peer = await connectClient();
    try {
      await upstream.connect(new StdioClientTransport({
        command: 'node', args: ['/opt/bambu/dist/index.js'], env: { BAMBU_MCP_CONFIG_DIR: '/tmp/reference-config' },
      }));
      const [actual, expected, pong] = await Promise.all([client.listTools(), upstream.listTools(), peer.ping()]);
      assert.equal(actual.tools.length, 31);
      const readOnly = actual.tools.filter(tool => tool.annotations.readOnlyHint).map(tool => tool.name).sort();
      assert.deepEqual(readOnly, ['cloud_status', 'get_camera_frame', 'get_status', 'get_version', 'list_files', 'list_printers']);
      for (const tool of actual.tools) {
        assert.equal(typeof tool.annotations.readOnlyHint, 'boolean', tool.name);
        assert.equal(typeof tool.annotations.destructiveHint, 'boolean', tool.name);
        assert.equal(typeof tool.annotations.openWorldHint, 'boolean', tool.name);
      }
      assert.equal(actual.tools.find(tool => tool.name === 'delete_file').annotations.destructiveHint, true);
      assert.equal(actual.tools.find(tool => tool.name === 'get_camera_frame').annotations.openWorldHint, true);
      const upstreamTools = actual.tools.map(({ annotations, ...definition }) => definition);
      assert.deepEqual({ ...actual, tools: upstreamTools }, expected);
      assert.deepEqual(pong, {});
    } finally {
      await upstream.close();
      await peer.close();
    }
  });
});

test('native file transfer, printer management and print tools work over HTTP', async () => {
  const config = '/tmp/managed-printer';
  const root = '/tmp/managed-sd';
  mkdirSync(config);
  mkdirSync(root);
  const env = {
    BAMBU_MCP_CONFIG_DIR: config, TEST_FTP_ROOT: root,
    NODE_OPTIONS: '--import=/tests/printer-fixture.mjs --import=/tests/ftp-fixture.mjs',
  };
  const printer = 'workshop';
  await withHttpServer(env, async client => {
    const added = await client.callTool({ name: 'add_printer', arguments: {
      id: printer, name: 'Workshop', serial_number: 'FIXTURE', host: '192.0.2.1', access_code: 'test1234', model: 'P1S',
    } });
    assert.match(added.content[0].text, /connected successfully/i);
  });
  await withHttpServer(env, async client => {
    const call = async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text;
    assert.match(await call('list_printers', {}), /Workshop.*workshop[\s\S]*Connected/);
    const contents = Buffer.from('G1 X10 Y10 F3000\n'.repeat(70000));
    writeFileSync('/files/input.gcode', contents);
    const remote_path = '/plate.gcode';
    assert.match(await call('upload_file', { local_path: '/files/input.gcode', remote_path }), /Uploaded input.gcode/);
    assert.ok(contents.equals(readFileSync(root + remote_path)));
    assert.match(await call('list_files', { printer }), /plate.gcode/);
    await call('download_file', { printer, remote_path, local_path: '/files/download.gcode' });
    assert.ok(contents.equals(readFileSync('/files/download.gcode')));
    const started = await call('start_print', { file: 'plate.gcode', bed_leveling: true });
    assert.match(started, /Print started: plate.gcode/);
    assert.match(started, /"bed_leveling":true/);
    assert.match(started, /"starts":1/);
    assert.match(await call('start_prints', { jobs: [{ printer, file: 'plate.gcode' }] }), /Print started/);
    await call('delete_file', { printer, remote_path });
    assert.ok(!existsSync(root + remote_path));
    assert.match(await call('remove_printer', { id: printer }), /removed/);
  });
});

test('cloud discovery and explicit serial selection use their respective MQTT brokers', async () => {
  for (const [region, serial, printer, host] of [
    ['US', '', 'cloud-FIXTURE', 'us.mqtt.bambulab.com'],
    ['China', 'TESTSERIAL', 'cloud-TESTSERIAL', 'cn.mqtt.bambulab.com'],
  ]) {
    const config = '/tmp/cloud-' + region;
    mkdirSync(config);
    writeFileSync(config + '/cloud.json', JSON.stringify({ accessToken: 'fixture', username: 'u_fixture', region }));
    await withHttpServer({
      BAMBU_MCP_CONFIG_DIR: config, BAMBU_PRINTER_SERIAL: serial, BAMBU_PRINTER_MODEL: 'H2D',
      NODE_OPTIONS: '--import=/tests/printer-fixture.mjs',
    }, async client => {
      const list = await client.callTool({ name: 'list_printers', arguments: {} });
      assert.ok(list.content[0].text.includes(printer), list.content[0].text);
      const version = await client.callTool({ name: 'get_version', arguments: { printer } });
      assert.equal(JSON.parse(version.content[0].text).host, host);
      const job = { printer, file: 'cached.gcode.3mf' };
      for (const [name, args] of [['start_print', job], ['start_prints', { jobs: [job] }]]) {
        const reply = await client.callTool({ name, arguments: args });
        assert.match(reply.content[0].text, /Print started/);
      }
    });
  }
});

test('LAN environment settings configure a printer and validate its address and access code', async () => {
  const env = {
    BAMBU_MCP_CONFIG_DIR: '/tmp/env-lan-fixture', BAMBU_PRINTER_SERIAL: 'FIXTURE', BAMBU_PRINTER_MODEL: 'P1S',
    BAMBU_LAN_IP: '192.0.2.1', BAMBU_LAN_ACCESS_CODE: 'test1234',
  };
  const check = extra => spawnSync('bambu', ['check'], { encoding: 'utf8', env: { ...process.env, ...env, ...extra } });
  assert.equal(check({}).status, 0);
  assert.match(check({ BAMBU_LAN_IP: 'not-an-ip' }).stderr, /IPv4/);
  assert.match(check({ BAMBU_LAN_ACCESS_CODE: 'short' }).stderr, /Access code/);
  await withHttpServer({ ...env, NODE_OPTIONS: '--import=/tests/printer-fixture.mjs' }, async client => {
    const list = await client.callTool({ name: 'list_printers', arguments: {} });
    assert.match(list.content[0].text, /lan-FIXTURE/);
    const camera = await client.callTool({ name: 'get_camera_frame', arguments: { printer: 'lan-FIXTURE', ip: '192.0.2.2' } });
    assert.equal(camera.isError, true);
    assert.match(camera.content[0].text, /Pass access_code/);
    const id = 'lan-FIXTURE';
    const replacement = { id, name: 'Other', host: '192.0.2.2', serial_number: 'OTHER', access_code: 'test1234' };
    for (const [name, args] of [['add_printer', replacement], ['remove_printer', { id }]]) {
      const reply = await client.callTool({ name, arguments: args });
      assert.equal(reply.isError, true, reply.content[0].text);
    }
    const version = await client.callTool({ name: 'get_version', arguments: { printer: id } });
    assert.equal(JSON.parse(version.content[0].text).host, env.BAMBU_LAN_IP);
  });
});

const FILE = 'fixture-plate.gcode.3mf';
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

test('camera module supports RTSPS models (X2D/H2D/X1/P2S), redacts Access code, and ships minimal ffmpeg', async () => {
  const { buildRtspUrl, captureRtspFrame } = await import('/opt/bambu/camera.mjs');
  assert.equal(buildRtspUrl('192.0.2.1', 'abc12345'), 'rtsps://bblp:abc12345@192.0.2.1:322/streaming/live/1');
  assert.equal(
    buildRtspUrl('192.0.2.1', 'abc12345', 'rtsps://10.0.0.5/streaming/live/2'),
    'rtsps://bblp:abc12345@192.0.2.1:322/streaming/live/2',
  );
  assert.equal(
    buildRtspUrl('192.0.2.1', 'abc12345', 'disable'),
    'rtsps://bblp:abc12345@192.0.2.1:322/streaming/live/1',
  );
  const proto = spawnSync('ffmpeg', ['-hide_banner', '-protocols'], { encoding: 'utf8' });
  assert.equal(proto.status, 0, proto.stderr);
  assert.match(proto.stdout, /\btls\b/);
  const demux = spawnSync('ffmpeg', ['-hide_banner', '-demuxers'], { encoding: 'utf8' });
  assert.equal(demux.status, 0);
  assert.match(demux.stdout, /\brtsp\b/);
  const enc = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  assert.equal(enc.status, 0);
  assert.match(enc.stdout, /\bmjpeg\b/);
  await assert.rejects(
    captureRtspFrame('127.0.0.1', 'secret99', { reportedUrl: 'rtsps://127.0.0.1:1/streaming/live/1', timeoutMs: 3000, cooldownMs: 0 }),
    err => {
      assert.match(err.message, /RTSPS camera capture/);
      assert.match(err.message, /exit \d+/);
      assert.ok(!err.message.includes('secret99'), 'Access code must be redacted from error messages');
      return true;
    },
  );
  // Concurrent calls for the same IP share one in-flight RTSPS capture.
  const first = captureRtspFrame('127.0.0.1', 'secret99', { reportedUrl: 'rtsps://127.0.0.1:1/streaming/live/1', timeoutMs: 3000, cooldownMs: 0 });
  const second = captureRtspFrame('127.0.0.1', 'secret99', { reportedUrl: 'rtsps://127.0.0.1:1/streaming/live/1', timeoutMs: 3000, cooldownMs: 0 });
  assert.equal(first, second);
  await assert.rejects(first);
});
