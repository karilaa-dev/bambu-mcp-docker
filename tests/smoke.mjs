import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '/opt/bambu/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '/opt/bambu/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';

const id = 'tunnel_' + 'a'.repeat(32);
process.env.CONTROL_PLANE_TUNNEL_ID = id;
function cli(...args) {
  return spawnSync('bambu', args, { encoding: 'utf8', timeout: 5000 });
}

test('first start is private, noninteractive and unready', () => {
  assert.notEqual(process.getuid(), 0);
  assert.ok(existsSync('/etc/ssl/certs/ca-certificates.crt'));
  const help = cli();
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Commands:.*diagnose/);
  assert.equal(cli('help').stdout, help.stdout);
  assert.match(cli('check').stderr, /runtime key/);
  assert.match(cli('tunnel-key').stderr, /interactive console/);
  assert.match(cli('login').stderr, /interactive console/);
  const health = cli('health');
  assert.equal(health.status, 1);
  assert.match(health.stderr, /restart bambu-mcp/);
  assert.equal(cli('status').stderr, health.stderr);
  assert.ok(!existsSync('/config/runtime-key'));
});

async function withClient(enable, fn, env = {}) {
  const transport = new StdioClientTransport({
    command: 'node', args: ['--experimental-test-module-mocks', '/opt/bambu/server.mjs'],
    env: { ENABLE_START_PRINT: enable, BAMBU_MCP_CONFIG_DIR: '/config/bambu', ...env },
    stderr: 'inherit',
  });
  const client = new Client({ name: 'smoke', version: '1' });
  await client.connect(transport);
  try { await fn(client); } finally { await client.close(); }
}

test('MCP handshake, default tools and denied writes', async () => {
  await withClient('false', async client => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), ['get_status', 'get_version', 'list_printers']);
    assert.ok(tools.every(t => t.annotations.readOnlyHint));
    const printers = await client.callTool({ name: 'list_printers', arguments: {} });
    assert.equal(printers.isError, true);
    assert.match(printers.content[0].text, /bambu login/);
    const denied = await client.callTool({ name: 'start_print', arguments: {} });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /not found/i);
  });
});

test('LAN and print opt-in advertise only the intended extra tools', async () => {
  const env = { BAMBU_MCP_CONFIG_DIR: '/tmp/lan-catalog', NODE_OPTIONS: '--import=/tests/printer-fixture.mjs' };
  const lan = spawnSync('node', ['lan.mjs', 'TEST', '192.0.2.1'], { input: 'test1234', env: { ...process.env, ...env } });
  assert.equal(lan.status, 0);
  await withClient('true', async client => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), [
      'get_camera_frame', 'get_status', 'get_version', 'list_files', 'list_printers', 'start_print',
    ]);
    const start = tools.find(t => t.name === 'start_print');
    assert.equal(start.annotations.readOnlyHint, false);
    assert.deepEqual(start.inputSchema.required.sort(), ['file', 'path', 'printer']);
    assert.ok(!new RegExp(start.inputSchema.properties.printer.pattern).test('all'));
    const blocked = await client.callTool({ name: 'start_print', arguments: { printer: 'lan-TEST', file: 'job.gcode', path: '/' } });
    assert.match(blocked.content[0].text, /Set the printer model/);
  }, env);
});

test('hybrid tools share one printer ID and send a print through exactly one route', async () => {
  const config = '/tmp/dual-printer';
  const env = { BAMBU_MCP_CONFIG_DIR: config, NODE_OPTIONS: '--import=/tests/printer-fixture.mjs', TEST_LAN_READS: '1' };
  const lan = spawnSync('node', ['lan.mjs', 'FIXTURE', '192.0.2.1', 'P1S'], { input: 'test1234', env: { ...process.env, BAMBU_MCP_CONFIG_DIR: config } });
  assert.equal(lan.status, 0);
  const check = spawnSync('bambu', ['check'], { env: { ...process.env, BAMBU_MCP_CONFIG_DIR: config, CONTROL_PLANE_API_KEY: 'offline-key' } });
  assert.equal(check.status, 0, 'LAN setup alone should satisfy the local printer configuration check');
  const printer = 'printer-FIXTURE';
  const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
  const json = async (client, name, args) => {
    const reply = await call(client, name, args);
    assert.ok(!reply.isError, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  async function checkPrinter(client, transport) {
    const rows = await json(client, 'list_printers');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, printer);
    assert.equal(rows[0].transport, transport);
    assert.equal(rows[0].connected, Boolean(transport));
    assert.equal(rows[0].lan_configured, true);
  }
  const start = (client, printer, file) => call(client, 'start_print', { printer, path: '/', file });
  await withClient('false', client => checkPrinter(client, 'lan'), env);
  writeFileSync(config + '/cloud.json', JSON.stringify({ accessToken: 'fixture', username: 'u_fixture', region: 'US' }));
  await withClient('true', async client => {
    await checkPrinter(client, 'cloud');
    assert.equal((await json(client, 'get_status', { printer, format: 'json' })).host, 'us.mqtt.bambulab.com');
    assert.equal((await json(client, 'get_status', { printer: 'lan-FIXTURE', format: 'json' })).host, '192.0.2.1');
    for (const args of [{}, { printer: 'all' }, { printer: 'cloud-FIXTURE' }]) {
      assert.equal((await json(client, 'get_version', args)).host, 'us.mqtt.bambulab.com');
    }
    assert.match((await start(client, printer, 'timeout.gcode')).content[0].text, /acknowledgement timeout/);
    const cloud = JSON.parse((await start(client, printer, 'job.gcode')).content[0].text);
    assert.equal(cloud.host, 'us.mqtt.bambulab.com');
    assert.equal(cloud.starts, 2);
    assert.equal(JSON.parse((await start(client, 'lan-FIXTURE', 'job.gcode')).content[0].text).host, '192.0.2.1');
  }, env);
  await withClient('true', async client => {
    await checkPrinter(client, 'lan');
    assert.equal((await json(client, 'get_version', { printer })).host, '192.0.2.1');
    assert.equal(JSON.parse((await start(client, printer, 'job.gcode')).content[0].text).host, '192.0.2.1');
  }, { ...env, TEST_CLOUD_DISCONNECTED: '1' });
  await withClient('false', client => checkPrinter(client, 'cloud'), { ...env, TEST_LAN_DENIED: '1' });
  await withClient('true', async client => {
    const rows = await json(client, 'list_printers');
    assert.deepEqual(rows.map(row => [row.id, row.lan_configured]), [[printer, true], ['printer-OTHER', false]]);
    assert.equal((await call(client, 'get_status')).isError, true);
    assert.match((await call(client, 'list_files', { printer: 'printer-OTHER' })).content[0].text, /Configure this printer/);
    const job = await start(client, 'printer-OTHER', 'job.gcode');
    assert.equal(JSON.parse(job.content[0].text).serial, 'OTHER');
  }, { ...env, TEST_SECOND_PRINTER: '1' });
  await withClient('true', async client => {
    await checkPrinter(client, null);
    assert.equal((await start(client, printer, 'job.gcode')).isError, true);
    for (const id of [printer, 'cloud-FIXTURE', 'lan-FIXTURE']) {
      assert.deepEqual(await json(client, 'list_files', { printer: id, path: '/cache/' }), ['job.gcode']);
      const image = await call(client, 'get_camera_frame', { printer: id });
      assert.equal(image.content[0].type, 'image');
      assert.equal(image.content[0].data, Buffer.from('fixture-frame').toString('base64'));
    }
  }, { ...env, TEST_DISCOVERY_DENIED: '1', TEST_LAN_DENIED: '1' });
});

async function checkPolling(key, keyEnv = {}) {
  writeFileSync('/config/bambu/cloud.json', JSON.stringify({
    username: 'test', region: 'US', accessToken: 'offline-placeholder',
  }));
  assert.equal(cli('check').status, 0);
  let accept = true;
  let polls = 0;
  let firstPoll;
  const http = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer ' + key || !accept) {
      res.writeHead(401).end();
    } else if (req.url.split('?')[0] === '/v1/tunnels/' + id + '/poll') {
      polls++;
      if (polls === 1) {
        firstPoll = res;
        return;
      }
      setTimeout(() => res.writeHead(204).end(), 100);
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id, name: 'offline-test' }));
    }
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const child = spawn('bambu', ['serve'], {
    env: { ...process.env, ...keyEnv, CONTROL_PLANE_BASE_URL: 'http://127.0.0.1:' + http.address().port },
  });
  let log = '';
  child.stdout.on('data', data => log += data);
  child.stderr.on('data', data => log += data);
  const exited = once(child, 'exit');
  async function until(probe) {
    for (let i = 0; i < 60; i++) {
      assert.equal(child.exitCode, null, log.replaceAll(key, '[redacted]'));
      if (await probe()) return;
      await delay(100);
    }
    assert.fail('Timed out: ' + log.replaceAll(key, '[redacted]'));
  }
  async function probe() {
    // Keep the event loop serving the mock while the probe runs.
    const p = spawn('bambu', ['health'], { stdio: 'ignore' });
    return (await once(p, 'exit'))[0];
  }
  try {
    await until(() => Boolean(firstPoll));
    const pending = cli('health');
    assert.equal(pending.status, 1);
    assert.match(pending.stderr, /first control-plane poll is in progress/);
    firstPoll.writeHead(204).end();
    await until(async () => polls > 0 && await probe() === 0);
    const status = spawn('bambu', ['status']);
    let report = '';
    status.stdout.on('data', chunk => report += chunk);
    assert.equal((await once(status, 'exit'))[0], 0);
    assert.equal(JSON.parse(report).polling.status, 'ok');
    accept = false;
    await until(async () => await probe() === 1);
    assert.ok(!log.includes(key), 'runtime key appeared in log');
  } finally {
    child.kill('SIGTERM');
    const [code, signal] = await exited;
    http.closeAllConnections();
    http.close();
    assert.equal(signal, null);
    assert.equal(code, 0);
  }
}

test('runtime authenticates with the saved key', { timeout: 25000 }, async () => {
  const key = 'fake-file-key';
  writeFileSync('/config/runtime-key', key + '\n', { mode: 0o600 });
  assert.match(cli('check').stderr, /Bambu credentials/);
  await checkPolling(key);
});

test('masked template key takes precedence over the saved key', { timeout: 25000 }, async () => {
  const key = 'fake-template-key';
  await checkPolling(key, { CONTROL_PLANE_API_KEY: key });
});

test('one SD-file request reaches the stub printer with the selected plate and mapping', async () => {
  const config = '/tmp/print-fixture';
  mkdirSync(config);
  writeFileSync(config + '/cloud.json', JSON.stringify({ accessToken: 'fixture', username: 'u_fixture', region: 'US' }));
  await withClient('true', async client => {
    const args = { printer: 'cloud-FIXTURE', file: 'fixture.3mf', path: '/cache/', plate: 2, ams_mapping: [1] };
    const start = changes => client.callTool({ name: 'start_print', arguments: { ...args, ...changes } });
    const accepted = await start({});
    assert.equal(accepted.isError, false);
    const { printer, ...options } = args;
    assert.deepEqual(JSON.parse(accepted.content[0].text).options, options);
    for (const invalid of [{ printer: 'all' }, { plate: undefined }, { ams_mapping: undefined }, { file: 'reject.gcode' }]) {
      assert.equal((await start(invalid)).isError, true);
    }
  }, { BAMBU_MCP_CONFIG_DIR: config, NODE_OPTIONS: '--import=/tests/printer-fixture.mjs' });
});

test('discovery denial and direct serial selection use separate cloud paths', async () => {
  const config = '/tmp/manual-cloud-fixture';
  mkdirSync(config);
  writeFileSync(config + '/cloud.json', JSON.stringify({ accessToken: 'fixture', username: 'u_fixture', region: 'China' }));
  const env = { BAMBU_MCP_CONFIG_DIR: config, NODE_OPTIONS: '--import=/tests/printer-fixture.mjs' };
  const list = client => client.callTool({ name: 'list_printers', arguments: {} });
  await withClient('false', async client => {
    const reply = await list(client);
    assert.deepEqual(JSON.parse(reply.content[0].text), []);
  }, { ...env, TEST_NO_DEVICES: '1' });
  await withClient('false', async client => {
    const reply = await list(client);
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /HTTP 403.*BAMBU_PRINTER_SERIAL/);
  }, { ...env, TEST_DISCOVERY_DENIED: '1' });
  const direct = { ...env, BAMBU_PRINTER_SERIAL: 'TESTSERIAL', BAMBU_PRINTER_MODEL: 'H2D' };
  await withClient('false', async client => {
    const reply = await list(client);
    const [printer] = JSON.parse(reply.content[0].text);
    assert.equal(printer.id, 'printer-TESTSERIAL');
    assert.equal(printer.lan_configured, false);
    assert.equal(printer.model, 'H2D');
    assert.equal(printer.connected, true);
  }, direct);
  await withClient('false', async client => {
    const reply = await list(client);
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /Cloud MQTT connection failed/);
  }, { ...direct, TEST_MQTT_DENIED: '1' });
});

test('check rejects invalid serials and requires a model for manual printing', () => {
  const config = '/tmp/manual-check-fixture';
  mkdirSync(config);
  writeFileSync(config + '/cloud.json', JSON.stringify({ accessToken: 'fixture', username: 'u_fixture', region: 'US' }));
  const check = extra => spawnSync('bambu', ['check'], {
    encoding: 'utf8',
    env: {
      ...process.env, BAMBU_MCP_CONFIG_DIR: config, CONTROL_PLANE_API_KEY: 'fixture',
      BAMBU_PRINTER_SERIAL: 'TESTSERIAL', ENABLE_START_PRINT: 'true', ...extra,
    },
  });
  assert.match(check({ BAMBU_PRINTER_SERIAL: '+' }).stderr, /letters and digits/);
  assert.match(check({}).stderr, /Set BAMBU_PRINTER_MODEL/);
  assert.equal(check({ BAMBU_PRINTER_MODEL: 'H2D' }).status, 0);
  assert.equal(check({ ENABLE_START_PRINT: 'false' }).status, 0);
});

test('LAN environment variables configure local mode without bambu lan and validate inputs', async () => {
  const config = '/tmp/env-lan-fixture';
  mkdirSync(config);
  const check = extra => spawnSync('bambu', ['check'], {
    encoding: 'utf8',
    env: { ...process.env, BAMBU_MCP_CONFIG_DIR: config, CONTROL_PLANE_API_KEY: 'fixture', ...extra },
  });
  assert.match(check({ BAMBU_LAN_IP: '192.0.2.1', BAMBU_LAN_ACCESS_CODE: 'test1234' }).stderr, /BAMBU_PRINTER_SERIAL/);
  assert.match(check({ BAMBU_PRINTER_SERIAL: 'FIXTURE', BAMBU_LAN_IP: 'not-an-ip', BAMBU_LAN_ACCESS_CODE: 'test1234' }).stderr, /IPv4/);
  assert.match(check({ BAMBU_PRINTER_SERIAL: 'FIXTURE', BAMBU_LAN_IP: '192.0.2.1', BAMBU_LAN_ACCESS_CODE: 'short' }).stderr, /Access code/);
  const lanEnv = {
    BAMBU_MCP_CONFIG_DIR: config,
    BAMBU_PRINTER_SERIAL: 'FIXTURE',
    BAMBU_PRINTER_MODEL: 'P1S',
    BAMBU_LAN_IP: '192.0.2.1',
    BAMBU_LAN_ACCESS_CODE: 'test1234',
  };
  assert.equal(check({ ...lanEnv, ENABLE_START_PRINT: 'true' }).status, 0);
  const mcpEnv = { ...lanEnv, NODE_OPTIONS: '--import=/tests/printer-fixture.mjs', TEST_LAN_READS: '1' };
  await withClient('true', async client => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), [
      'get_camera_frame', 'get_status', 'get_version', 'list_files', 'list_printers', 'start_print',
    ]);
    const rows = JSON.parse((await client.callTool({ name: 'list_printers', arguments: {} })).content[0].text);
    assert.deepEqual(rows, [{
      id: 'printer-FIXTURE', name: 'FIXTURE', model: 'P1S', transport: 'lan', connected: true, lan_configured: true,
    }]);
    const files = await client.callTool({ name: 'list_files', arguments: { printer: 'printer-FIXTURE', path: '/cache/' } });
    assert.deepEqual(JSON.parse(files.content[0].text), ['job.gcode']);
    const started = await client.callTool({ name: 'start_print', arguments: { printer: 'printer-FIXTURE', path: '/', file: 'job.gcode' } });
    assert.equal(started.isError, false);
    assert.equal(JSON.parse(started.content[0].text).host, '192.0.2.1');
  }, mcpEnv);
  // BAMBU_LAN_SERIAL allows LAN env config alongside cloud auto-discovery without setting BAMBU_PRINTER_SERIAL.
  writeFileSync(config + '/cloud.json', JSON.stringify({ accessToken: 'fixture', username: 'u_fixture', region: 'US' }));
  await withClient('false', async client => {
    const rows = JSON.parse((await client.callTool({ name: 'list_printers', arguments: {} })).content[0].text);
    assert.deepEqual(rows.map(r => [r.id, r.transport, r.lan_configured]), [
      ['printer-FIXTURE', 'cloud', true],
      ['printer-OTHER', 'cloud', false],
    ]);
  }, {
    BAMBU_MCP_CONFIG_DIR: config,
    BAMBU_LAN_SERIAL: 'FIXTURE',
    BAMBU_LAN_IP: '192.0.2.1',
    BAMBU_LAN_ACCESS_CODE: 'test1234',
    NODE_OPTIONS: '--import=/tests/printer-fixture.mjs',
    TEST_SECOND_PRINTER: '1',
  });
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
