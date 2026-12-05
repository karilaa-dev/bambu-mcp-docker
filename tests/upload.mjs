import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { Client } from '/opt/bambu/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '/opt/bambu/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import {
  createUploadManager, explainFtpError, ftpsAccessOptions, normalizeDirectory, validateFileName, validateSliced,
  MAX_CHUNK_BASE64, MAX_CHUNK_BYTES, MAX_SESSIONS, SESSION_IDLE_MS, UploadError,
} from '/opt/bambu/sd-upload.mjs';

// Synthetic fixtures only: tiny G-code and a stored (uncompressed) ZIP shaped like a sliced 3MF.
const GCODE = Buffer.from('; HEADER_BLOCK_START\n; synthetic test file\n; HEADER_BLOCK_END\nG28\nG1 X10 Y10 F3000\nM400\n');
function zip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, body] of Object.entries(entries)) {
    const n = Buffer.from(name);
    const data = Buffer.from(body);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6);
    dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(data.length, 24); dir.writeUInt16LE(n.length, 28);
    dir.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    central.push(dir, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8); end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
const SLICED_3MF = zip({
  '[Content_Types].xml': '<Types/>', '3D/3dmodel.model': '<model/>',
  'Metadata/plate_1.gcode': GCODE, 'Metadata/plate_1.gcode.md5': 'x', 'Metadata/plate_3.gcode': GCODE,
});
const PROJECT_3MF = zip({ '[Content_Types].xml': '<Types/>', '3D/3dmodel.model': '<model/>' });
const sha256 = data => createHash('sha256').update(data).digest('hex');
const rejects = (promise, pattern) => assert.rejects(promise, err => err instanceof UploadError && pattern.test(err.message));
const throws = (fn, pattern) => assert.throws(fn, err => err instanceof UploadError && pattern.test(err.message));

test('file names, directories and sliced content are validated', () => {
  assert.equal(validateFileName('Benchy plate_1.gcode.3mf'), '3mf');
  assert.equal(validateFileName('cube (v2).GCODE'), 'gcode');
  for (const bad of ['../x.gcode', 'a/b.gcode', 'x.stl', '.hidden.gcode', ' x.gcode', 'x.gcode ', 'ünïcode.gcode', 'a\0.gcode', 'x'.repeat(97) + '.gcode']) {
    throws(() => validateFileName(bad), /file_name/);
  }
  assert.equal(normalizeDirectory(), '/');
  assert.equal(normalizeDirectory(''), '/');
  assert.equal(normalizeDirectory('//cache/'), '/cache');
  assert.equal(normalizeDirectory('models/2026'), '/models/2026');
  for (const bad of ['/../etc', '/cache/..', '/./x', '/a/b/c/d', '/sd\ncard', '/a\\b']) throws(() => normalizeDirectory(bad), /directory/);

  assert.deepEqual(validateSliced('3mf', SLICED_3MF), { plates: [1, 3] });
  throws(() => validateSliced('3mf', PROJECT_3MF), /no sliced plate G-code/);
  throws(() => validateSliced('3mf', GCODE), /not a ZIP/);
  throws(() => validateSliced('3mf', SLICED_3MF.subarray(0, SLICED_3MF.length - 30)), /truncated|out of bounds|corrupt/);
  assert.deepEqual(validateSliced('gcode', GCODE), { bambu_header: true });
  throws(() => validateSliced('gcode', Buffer.from('hello\nworld\n')), /no G0-G3 moves/);
  throws(() => validateSliced('gcode', Buffer.concat([GCODE, Buffer.from([0])])), /NUL/);
});

test('FTPS verifies the printer certificate and errors are actionable without secrets', () => {
  const target = { ip: '192.0.2.1', accessCode: 'secret99', serial: 'FIXTURE' };
  const options = ftpsAccessOptions(target);
  assert.equal(options.port, 990);
  assert.equal(options.secure, 'implicit');
  assert.equal(options.secureOptions.rejectUnauthorized, true);
  assert.equal(options.secureOptions.servername, 'FIXTURE');
  assert.match(String(options.secureOptions.ca), /BEGIN CERTIFICATE/);
  const explain = err => explainFtpError(err, target, 'The printer reports no SD card or storage inserted.');
  assert.match(explain(Object.assign(new Error('530 Login incorrect'), { code: 530 })), /BAMBU_LAN_ACCESS_CODE/);
  assert.match(explain(Object.assign(new Error('550 Failed'), { code: 550 })), /list_files.*no SD card/);
  assert.match(explain(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })), /192\.0\.2\.1:990/);
  assert.match(explain(Object.assign(new Error('Hostname/IP does not match certificate'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })), /BAMBU_PRINTER_SERIAL/);
  assert.ok(!explain(new Error('weird secret99 echo')).includes('secret99'));
});

function fakeFtp(initial = {}) {
  const files = new Map(Object.entries(initial));
  const log = [];
  const open = async target => ({
    async list(dir) {
      log.push(['list', dir]);
      if (dir === '/missing') throw Object.assign(new Error('550 No such directory'), { code: 550 });
      return [...files].filter(([path]) => path.startsWith(dir === '/' ? '/' : dir + '/'))
        .map(([path, data]) => ({ name: path.slice(path.lastIndexOf('/') + 1), size: data.length }));
    },
    async uploadFrom(stream, remote) {
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      log.push(['stor', remote]);
      if (open.failStor) { this.broken = true; files.set(remote, Buffer.from('partial')); throw Object.assign(new Error('426 Connection closed'), { code: 426 }); }
      files.set(remote, Buffer.concat(chunks));
    },
    async size(remote) { return open.wrongSize ? 1 : files.get(remote).length; },
    async remove(remote) {
      // After a failed transfer the original control channel is unusable, as on a real socket error.
      if (this.broken) throw new Error('Client is closed');
      log.push(['dele', remote]); files.delete(remote);
    },
    close() { this.broken = true; log.push(['close', target.ip]); },
  });
  return { files, log, open };
}
const target = { ip: '192.0.2.1', accessCode: 'test1234', serial: 'FIXTURE' };
const begin = (manager, data, extra = {}) => manager.begin({
  target, printer: 'printer-FIXTURE', file_name: 'part.gcode.3mf', size_bytes: data.length, sha256: sha256(data), ...extra,
});

test('staged upload writes exact bytes once, after integrity and structure checks', async () => {
  const ftp = fakeFtp();
  const manager = createUploadManager({ open: ftp.open });
  const started = await begin(manager, SLICED_3MF, { directory: '/' });
  assert.equal(started.destination, '/part.gcode.3mf');
  assert.equal(started.max_chunk_bytes, MAX_CHUNK_BYTES);
  assert.ok(!ftp.files.size, 'begin must not write anything');
  const half = Math.floor(SLICED_3MF.length / 2);
  const parts = [SLICED_3MF.subarray(0, half), SLICED_3MF.subarray(half)];
  const id = started.upload_id;
  let r = manager.append({ upload_id: id, offset: 0, data_base64: parts[0].toString('base64'), chunk_sha256: sha256(parts[0]) });
  assert.equal(r.received_bytes, half);
  r = manager.append({ upload_id: id, offset: 0, data_base64: parts[0].toString('base64') });
  assert.equal(r.duplicate, true, 'an exact retry is acknowledged once');
  throws(() => manager.append({ upload_id: id, offset: 5, data_base64: 'AAAA' }), /Expected offset/);
  throws(() => manager.append({ upload_id: id, offset: half, data_base64: parts[1].toString('base64'), chunk_sha256: '0'.repeat(64) }), /corrupted/);
  throws(() => manager.append({ upload_id: id, offset: half, data_base64: 'not base64!' }), /standard base64/);
  throws(() => manager.append({ upload_id: id, offset: half, data_base64: 'AA-_' }), /standard base64/);
  await rejects(manager.commit({ upload_id: id }), /Continue append_sd_upload at offset/);
  // Base64 with line breaks (as many encoders emit) is accepted.
  const wrapped = parts[1].toString('base64').replace(/(.{60})/g, '$1\n');
  r = manager.append({ upload_id: id, offset: half, data_base64: wrapped });
  assert.equal(r.complete, true);
  const done = await manager.commit({ upload_id: id });
  assert.deepEqual(
    { ...done, next_step: undefined },
    { uploaded: true, printer: 'printer-FIXTURE', path: '/', file: 'part.gcode.3mf', size_bytes: SLICED_3MF.length, sha256: sha256(SLICED_3MF), plates: [1, 3], next_step: undefined },
  );
  assert.match(done.next_step, /Nothing was started.*start_print/);
  assert.deepEqual(ftp.files.get('/part.gcode.3mf'), SLICED_3MF);
  assert.equal(ftp.log.filter(([op]) => op === 'stor').length, 1);
  assert.equal(ftp.log.filter(([op]) => op === 'close').length, 2, 'every FTPS session is closed');
  await rejects(manager.commit({ upload_id: id }), /Unknown or expired/);
});

test('uploads never overwrite and reject bad declarations before transfer', async () => {
  const ftp = fakeFtp({ '/part.gcode.3mf': Buffer.from('existing'), '/cache/job.gcode': GCODE });
  const manager = createUploadManager({ open: ftp.open });
  await rejects(begin(manager, SLICED_3MF), /already exists.*never overwrite/);
  await rejects(begin(manager, GCODE, { file_name: 'job.gcode', directory: '/cache/' }), /already exists/);
  await rejects(begin(manager, GCODE, { file_name: 'x.gcode', directory: '/missing' }), /FTP 550.*list_files/);
  await rejects(begin(manager, GCODE, { file_name: 'x.gcode', size_bytes: 0 }), /size_bytes/);
  await rejects(begin(manager, GCODE, { file_name: 'x.gcode', size_bytes: 64 * 1024 * 1024 }), /size_bytes/);
  await rejects(begin(manager, GCODE, { file_name: 'x.gcode', sha256: 'abc' }), /sha256/);
  await rejects(begin(manager, GCODE, { file_name: 'x.stl' }), /\.gcode or \.3mf/);
  assert.equal(manager.sessions.size, 0);
  assert.equal(ftp.log.filter(([op]) => op === 'stor').length, 0);

  // A file that appears between begin and commit is still not overwritten.
  const late = await begin(manager, GCODE, { file_name: 'late.gcode' });
  manager.append({ upload_id: late.upload_id, offset: 0, data_base64: GCODE.toString('base64') });
  ftp.files.set('/late.gcode', Buffer.from('someone else'));
  await rejects(manager.commit({ upload_id: late.upload_id }), /appeared on the printer/);
  assert.deepEqual(ftp.files.get('/late.gcode'), Buffer.from('someone else'));
});

test('integrity, structure and transfer failures leave nothing partial behind', async () => {
  const ftp = fakeFtp();
  const manager = createUploadManager({ open: ftp.open });
  const send = async (data, extra) => {
    const { upload_id } = await begin(manager, data, extra);
    manager.append({ upload_id, offset: 0, data_base64: data.toString('base64') });
    return upload_id;
  };
  let id = await send(GCODE, { file_name: 'a.gcode', sha256: sha256(Buffer.from('other')) });
  await rejects(manager.commit({ upload_id: id }), /SHA-256 mismatch.*discarded/);
  assert.ok(!manager.sessions.has(id));
  id = await send(PROJECT_3MF, { file_name: 'project.3mf' });
  await rejects(manager.commit({ upload_id: id }), /project file/);
  id = await send(GCODE, { file_name: 'b.gcode' });
  throws(() => manager.append({ upload_id: id, offset: GCODE.length, data_base64: 'AAAA' }), /exceed the declared size/);

  ftp.open.failStor = true;
  await rejects(manager.commit({ upload_id: id }), /Printer FTPS failed: 426/);
  assert.ok(!ftp.files.has('/b.gcode'), 'partial upload is removed');
  assert.ok(manager.sessions.has(id), 'a transfer failure keeps the staged data for a retry');
  ftp.open.failStor = false;
  ftp.open.wrongSize = true;
  await rejects(manager.commit({ upload_id: id }), /reports 1 bytes/);
  assert.ok(!ftp.files.has('/b.gcode'));
  ftp.open.wrongSize = false;
  assert.equal((await manager.commit({ upload_id: id })).uploaded, true);
  assert.deepEqual(ftp.files.get('/b.gcode'), GCODE);
});

test('names collide ignoring case and concurrent begins cannot exceed the limits', async () => {
  const ftp = fakeFtp({ '/Part.GCODE': GCODE });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const slowOpen = async target => { await gate; return ftp.open(target); };
  const manager = createUploadManager({ open: slowOpen });
  const first = begin(manager, GCODE, { file_name: 'a.gcode' });
  await rejects(begin(manager, GCODE, { file_name: 'A.gcode' }), /already staged/);
  const second = begin(manager, GCODE, { file_name: 'b.gcode' });
  await rejects(begin(manager, GCODE, { file_name: 'c.gcode' }), /At most/);
  assert.equal(manager.sessions.size, MAX_SESSIONS, 'in-flight begins hold their slots');
  release();
  const started = await Promise.all([first, second]);
  started.forEach(({ upload_id }) => manager.cancel({ upload_id }));
  await rejects(begin(manager, GCODE, { file_name: 'part.gcode' }), /already exists.*ignoring case/);
  assert.equal(manager.sessions.size, 0, 'a failed begin releases its slot');
});

test('staging is bounded in count, chunk size and idle time', async () => {
  let clock = 0;
  const ftp = fakeFtp();
  const manager = createUploadManager({ open: ftp.open, now: () => clock });
  const ids = [];
  for (let i = 0; i < MAX_SESSIONS; i++) ids.push((await begin(manager, GCODE, { file_name: `f${i}.gcode` })).upload_id);
  await rejects(begin(manager, GCODE, { file_name: 'extra.gcode' }), /At most/);
  await rejects(begin(manager, GCODE, { file_name: 'f0.gcode' }), /At most|already staged/);
  throws(() => manager.append({ upload_id: ids[0], offset: 0, data_base64: 'A'.repeat(MAX_CHUNK_BASE64 + 4) }), /more than/);
  assert.deepEqual(manager.cancel({ upload_id: ids[0] }), { upload_id: ids[0], cancelled: true, discarded_bytes: 0 });
  clock += SESSION_IDLE_MS + 1;
  throws(() => manager.append({ upload_id: ids[1], offset: 0, data_base64: 'AAAA' }), /expired/);
  assert.equal(manager.sessions.size, 0);
});

// End-to-end through the MCP server with a fake FTPS client and no printer sockets.
async function withServer(env, fn) {
  const transport = new StdioClientTransport({
    command: 'node', args: ['--experimental-test-module-mocks', '/opt/bambu/server.mjs'],
    env: {
      BAMBU_MCP_CONFIG_DIR: '/tmp/upload-config', BAMBU_PRINTER_SERIAL: 'FIXTURE', BAMBU_PRINTER_MODEL: 'X2D',
      BAMBU_LAN_IP: '192.0.2.1', BAMBU_LAN_ACCESS_CODE: 'test1234', TEST_FTP_ROOT: '/tmp/fake-sd',
      NODE_OPTIONS: '--import=/tests/printer-fixture.mjs --import=/tests/ftp-fixture.mjs', ...env,
    },
    stderr: 'inherit',
  });
  const client = new Client({ name: 'upload-test', version: '1' });
  await client.connect(transport);
  try { await fn(client); } finally { await client.close(); }
}

test('MCP tools are opt-in, portable, and upload without starting a print', async () => {
  mkdirSync('/tmp/upload-config', { recursive: true });
  mkdirSync('/tmp/fake-sd/cache', { recursive: true });
  await withServer({ ENABLE_START_PRINT: 'true' }, async client => {
    const names = (await client.listTools()).tools.map(t => t.name);
    assert.ok(!names.some(n => n.includes('upload')), 'upload tools stay hidden unless ENABLE_SD_UPLOAD=true');
  });
  await withServer({ ENABLE_SD_UPLOAD: 'true', ENABLE_START_PRINT: 'false' }, async client => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), [
      'append_sd_upload', 'begin_sd_upload', 'cancel_sd_upload', 'commit_sd_upload',
      'get_camera_frame', 'get_status', 'get_version', 'list_files', 'list_printers',
    ]);
    for (const tool of tools) {
      // \0 inside a pattern is a backreference to Rust/RE2-style validators and breaks the whole tool call.
      assert.ok(!JSON.stringify(tool.inputSchema).includes('\\\\0'), `${tool.name} exposes a non-portable pattern`);
      if (tool.name.includes('upload')) assert.equal(tool.annotations.destructiveHint, false);
    }
    const begin = tools.find(t => t.name === 'begin_sd_upload');
    assert.deepEqual(begin.inputSchema.required.sort(), ['file_name', 'printer', 'sha256', 'size_bytes']);

    const call = async (name, args) => {
      const reply = await client.callTool({ name, arguments: args });
      return { error: reply.isError, body: reply.isError ? reply.content[0].text : JSON.parse(reply.content[0].text) };
    };
    const ok = async (name, args) => {
      const { error, body } = await call(name, args);
      assert.ok(!error, body);
      return body;
    };
    const declared = { printer: 'printer-FIXTURE', file_name: 'synthetic.gcode', size_bytes: GCODE.length, sha256: sha256(GCODE) };
    const { upload_id } = await ok('begin_sd_upload', declared);
    for (let offset = 0; offset < GCODE.length; offset += 16) {
      await ok('append_sd_upload', { upload_id, offset, data_base64: GCODE.subarray(offset, offset + 16).toString('base64') });
    }
    const done = await ok('commit_sd_upload', { upload_id });
    assert.equal(done.path, '/');
    assert.equal(done.file, 'synthetic.gcode');
    assert.deepEqual(readFileSync('/tmp/fake-sd/synthetic.gcode'), GCODE);

    assert.match((await call('begin_sd_upload', declared)).body, /already exists/);
    assert.match((await call('begin_sd_upload', { ...declared, printer: 'printer-OTHER' })).body, /Configure this printer/);
    assert.match((await call('begin_sd_upload', { ...declared, printer: 'all' })).body, /printer/);
    assert.match((await call('begin_sd_upload', { ...declared, file_name: 'x.gcode', directory: '/../etc' })).body, /directory/);
    const staged = await ok('begin_sd_upload', { ...declared, file_name: 'cancel-me.gcode' });
    assert.equal((await ok('cancel_sd_upload', { upload_id: staged.upload_id })).cancelled, true);
    assert.ok(!existsSync('/tmp/fake-sd/cancel-me.gcode'));
    assert.deepEqual(readdirSync('/tmp/fake-sd').sort(), ['cache', 'synthetic.gcode']);
    assert.match((await call('start_print', { printer: 'printer-FIXTURE', path: '/', file: 'synthetic.gcode' })).body, /not found/i);
  });
  await withServer({ ENABLE_SD_UPLOAD: 'true', BAMBU_LAN_ACCESS_CODE: 'wrong123' }, async client => {
    const reply = await client.callTool({ name: 'begin_sd_upload', arguments: {
      printer: 'printer-FIXTURE', file_name: 'x.gcode', size_bytes: GCODE.length, sha256: sha256(GCODE),
    } });
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /FTP 530/);
    assert.ok(!reply.content[0].text.includes('wrong123'));
  });
});


test('bambu check validates ENABLE_SD_UPLOAD and requires a LAN printer for it', async () => {
  const { spawnSync } = await import('node:child_process');
  mkdirSync('/tmp/upload-check', { recursive: true });
  const check = extra => spawnSync('bambu', ['check'], {
    encoding: 'utf8',
    env: {
      ...process.env, BAMBU_MCP_CONFIG_DIR: '/tmp/upload-check', CONTROL_PLANE_API_KEY: 'fixture',
      CONTROL_PLANE_TUNNEL_ID: 'tunnel_' + 'a'.repeat(32), ...extra,
    },
  });
  assert.match(check({ ENABLE_SD_UPLOAD: 'yes' }).stderr, /ENABLE_SD_UPLOAD must be true or false/);
  writeFileSync('/tmp/upload-check/cloud.json', JSON.stringify({ accessToken: 'fixture', username: 'u_fixture', region: 'US' }));
  assert.match(check({ ENABLE_SD_UPLOAD: 'true' }).stderr, /needs a LAN printer/);
  const lan = { BAMBU_PRINTER_SERIAL: 'FIXTURE', BAMBU_LAN_IP: '192.0.2.1', BAMBU_LAN_ACCESS_CODE: 'test1234' };
  assert.equal(check({ ...lan, ENABLE_SD_UPLOAD: 'true' }).status, 0);
  assert.equal(check({ ENABLE_SD_UPLOAD: 'false' }).status, 0);
});
