import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { single, png, zip } from './project-fixture.mjs';
import { connectClient, withHttpServer } from './http-client.mjs';

function configured(name) {
  const config = '/tmp/' + name;
  const root = config + '/printer';
  mkdirSync(root, { recursive: true });
  return {
    BAMBU_MCP_CONFIG_DIR: config, BAMBU_LAN_SERIAL: 'fixture', BAMBU_LAN_IP: '192.0.2.1', BAMBU_LAN_ACCESS_CODE: 'test1234', BAMBU_LAN_MODEL: 'P1S',
    NODE_OPTIONS: '--import=/opt/bambu/tests/printer-fixture.mjs --import=/opt/bambu/tests/ftp-fixture.mjs',
    TEST_FTP_ROOT: root, TEST_PUBLISH_LOG: config + '/commands', TEST_CAMERA_LOG: config + '/camera',
  };
}

function cli(...args) {
  return spawnSync('bambu', args, { encoding: 'utf8', timeout: 5000 });
}
test('CLI validates LAN setup and hides account operations', () => {
  assert.notEqual(process.getuid(), 0);
  const help = cli();
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Commands:.*lan.*remove/);
  assert.doesNotMatch(help.stdout, /login/);
  assert.match(cli('check').stderr, /No printer configured/);
  assert.equal(cli('health').status, 1);
  const env = configured('env');
  const check = extra => spawnSync('bambu', ['check'], { encoding: 'utf8', env: { ...process.env, ...env, ...extra } });
  assert.equal(check({}).status, 0);
  assert.match(check({ BAMBU_LAN_IP: 'not-an-ip' }).stderr, /IPv4/);
  assert.match(check({ BAMBU_LAN_ACCESS_CODE: 'short' }).stderr, /Access code/);
});

test('standard discovery has exactly 14 distinct workflows with strict schemas and no credentials', async () => {
  const env = configured('standard');
  await withHttpServer(env, async client => {
    assert.equal(cli('health').status, 0);
    const { tools } = await client.listTools();
    const names = ['get_status','get_camera_frame','release_camera','list_files','inspect_file','upload_file','download_file',
      'get_transfer','manage_files','start_print','control_print','stop_print','set_light','change_filament'];
    assert.deepEqual(tools.map(t => t.name).sort(), names.sort());
    const read = ['get_status', 'get_camera_frame', 'list_files', 'inspect_file', 'get_transfer'];
    const byName = new Map(tools.map(t => [t.name, t]));
    for (const tool of tools) {
      assert.ok(tool.title && tool.description, tool.name);
      assert.equal(tool.annotations.readOnlyHint, read.includes(tool.name), tool.name);
      assert.equal(typeof tool.annotations.destructiveHint, 'boolean');
      assert.equal(tool.annotations.openWorldHint, tool.name === 'upload_file', tool.name);
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.doesNotMatch(JSON.stringify(tool.inputSchema), /"(ip|host|access_code|channel|token|password|params_json)"/);
    }
    assert.equal(byName.get('stop_print').annotations.destructiveHint, true);
    assert.equal(byName.get('control_print').annotations.destructiveHint, false);
    assert.deepEqual(byName.get('control_print').inputSchema.properties.action.enum, ['pause','resume','set_speed']);
    const attachment = byName.get('upload_file');
    assert.deepEqual(attachment._meta, { 'openai/fileParams': ['file'] });
    assert.deepEqual(attachment.inputSchema.properties.file.required.sort(), ['download_url','file_id']);
    await rejects(client, 'send_gcode', { command: 'G28' }, /not found|unknown tool/i);
    await rejects(client, 'get_status', { view: 'report' }, /.+/);
    await rejects(client, 'get_camera_frame', { access_code: 'test1234' }, /.+/);
    assert.ok(!existsSync(env.TEST_PUBLISH_LOG));
  });
});

test('read-only grants have four tools and no callable mutation path', async () => {
  const env = { ...configured('viewer'), BAMBU_TOOL_PROFILE: 'read-only' };
  await withHttpServer(env, async client => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), ['get_camera_frame', 'get_status', 'inspect_file', 'list_files']);
    assert.ok(tools.every(t => t.annotations.readOnlyHint && !t.annotations.destructiveHint));
    assert.equal((await reply(client, 'get_status')).state, 'IDLE');
    await rejects(client, 'set_light', { mode: 'on' }, /not found|unknown tool/i);
    await rejects(client, 'start_print', { file: 'x.3mf' }, /not found|unknown tool/i);
    await rejects(client, 'manage_files', { action: 'delete', path: '/print.3mf' }, /not found|unknown tool/i);
    assert.ok(!existsSync(env.TEST_PUBLISH_LOG));
  });
});

test('condensed telemetry and print control distinguish lookup, pause, resume, speed and cancellation', async () => {
  const env = configured('status');
  await withHttpServer(env, async (client, logs) => {
    const { printers } = await reply(client, 'get_status', { view: 'printers' });
    assert.equal(printers.length, 1);
    assert.equal(printers[0].mqtt_connected, true);
    const summary = await reply(client, 'get_status', { printer: 'fixture', fresh: true });
    assert.equal(summary.state, 'IDLE');
    assert.equal(summary.ams_units, 1);
    assert.doesNotMatch(JSON.stringify(summary), /test1234|secret42|hidden|ipcam|access_code/);
    const ams = await reply(client, 'get_status', { view: 'ams' });
    assert.equal(ams.units[0].trays[0].color, '0000FFFF');
    assert.equal(ams.units[0].trays[0].tray, 1);
    assert.equal((await reply(client, 'get_status', { view: 'errors' })).hms[0].hms_code, '0700_0100_0002_0002');
    assert.equal((await reply(client, 'get_status', { view: 'firmware' })).modules[0].sw_ver, '1.0');
    await rejects(client, 'control_print', { action: 'stop' }, /.+/);
    await rejects(client, 'control_print', { action: 'resume', percent: 100 }, /Speed parameters/);
    await rejects(client, 'control_print', { action: 'set_speed', profile: 'sport', percent: 90 }, /exactly one/);
    await rejects(client, 'change_filament', { action: 'load' }, /tray/);
    await rejects(client, 'change_filament', { action: 'unload', tray: 0 }, /tray/);
    await rejects(client, 'stop_print', { printer: 'all' }, /one printer/);
    await rejects(client, 'set_light', { mode: 'on', channel: 'lan' }, /.+/);
    assert.equal((await reply(client, 'control_print', { action: 'pause' })).reply.command, 'pause');
    assert.equal((await reply(client, 'control_print', { action: 'resume' })).reply.command, 'resume');
    assert.equal((await reply(client, 'control_print', { action: 'set_speed', profile: 'sport' })).reply.param, '3');
    assert.equal((await reply(client, 'stop_print')).reply.command, 'stop');
    assert.equal(readFileSync(env.TEST_PUBLISH_LOG, 'utf8').trim().split('\n').length, 5);
    assert.doesNotMatch(logs(), /test1234|secret42|hidden/);
  });
});

test('storage stays available while the LAN broker is offline, including attachment and directory operations', async () => {
  const env = { ...configured('offline'), TEST_LAN_OFFLINE: 'true' };
  await withHttpServer(env, async client => {
    const { printers: [device] } = await reply(client, 'get_status', { view: 'printers' });
    assert.equal(device.mqtt_connected, false);
    assert.match(device.error, /MQTT connection failed/);
    await rejects(client, 'get_status', { view: 'firmware' }, /MQTT connection/);
    assert.equal((await ok(client, 'get_camera_frame')).mimeType, 'image/jpeg');
    await ok(client, 'release_camera');
    const file = { file_id: 'id', file_name: 'ChatGPT pièce.gcode', download_url: 'https://files.oaiusercontent.com/file?sig=temporary' };
    await rejects(client, 'upload_file', { file: { ...file, download_url: 'https://localhost/a' } }, /temporary HTTPS/);
    await rejects(client, 'upload_file', { file, local_path: 'one.gcode' }, /either/);
    await rejects(client, 'upload_file', {}, /either/);
    const { remote_path: path, sha256 } = await reply(client, 'upload_file', { file, verify: true });
    assert.equal(path, '/' + file.file_name);
    assert.equal((await reply(client, 'inspect_file', { path, checksum: true })).sha256, sha256);
    await ok(client, 'manage_files', { action: 'create_directory', path: 'jobs/' });
    await rejects(client, 'manage_files', { action: 'delete', path, destination: '/other' }, /destination/);
    await rejects(client, 'manage_files', { action: 'rename', path }, /destination/);
    await ok(client, 'manage_files', { action: 'rename', path, destination: '/jobs/part 1.gcode' });
    const found = await reply(client, 'list_files', { path: '/jobs/', search: 'PART' });
    assert.equal(found.entries[0].path, '/jobs/part 1.gcode');
    await rejects(client, 'download_file', { remote_path: '/jobs/part 1.gcode', local_path: '/config/oauth.json' }, /under \/files/);
    await ok(client, 'manage_files', { action: 'delete', path: '/jobs/part 1.gcode' });
    await ok(client, 'manage_files', { action: 'remove_directory', path: '/jobs/' });
    assert.equal((await reply(client, 'list_files')).total, 0);
  });
});

async function ok(client, name, args = {}) {
  const response = await client.callTool({ name, arguments: args });
  assert.ok(!response.isError, name + ' ' + response.content[0].text);
  return response.content[0];
}
async function reply(client, name, args) {
  return JSON.parse((await ok(client, name, args)).text);
}
async function rejects(client, name, args, match) {
  const response = await client.callTool({ name, arguments: args });
  assert.equal(response.isError, true, name);
  assert.match(response.content[0].text, match);
}

test('two MCP clients and all aliases share one camera, with fresh frames and explicit release', async () => {
  const env = configured('camera');
  await withHttpServer(env, async (client, logs) => {
    const peer = await connectClient();
    try {
      const captures = Array.from({ length: 30 }, (_, i) => ok(i % 2 === 0 ? client : peer, 'get_camera_frame', {
        printer: ['lan-FIXTURE', 'fixture', 'FIXTURE'][i % 3], fresh: i % 3 === 1,
      }));
      const frames = await Promise.all(captures);
      assert.ok(frames.every(item => item.type === 'image' && item.mimeType === 'image/jpeg' && item.data));
      const next = await ok(peer, 'get_camera_frame', { fresh: true });
      assert.notEqual(next.data, (await ok(client, 'get_camera_frame', { fresh: true })).data);
      assert.equal(readFileSync(env.TEST_CAMERA_LOG, 'utf8'), 'open\n');
      await ok(client, 'release_camera', { printer: 'fixture' });
      assert.equal(readFileSync(env.TEST_CAMERA_LOG, 'utf8'), 'open\nstop\n');
      await ok(peer, 'get_camera_frame');
      assert.equal(readFileSync(env.TEST_CAMERA_LOG, 'utf8'), 'open\nstop\nopen\n');
      assert.doesNotMatch(logs(), /test1234|secret42/);
    } finally { await peer.close(); }
  });
  assert.equal(readFileSync(env.TEST_CAMERA_LOG, 'utf8'), 'open\nstop\nopen\nstop\n');
});

test('MCP inspects and previews projects from either location before LAN print selection', async () => {
  const env = configured('project');
  const root = env.TEST_FTP_ROOT;
  const local_path = '/files/sample.3mf';
  const remote_path = '/sample.3mf';
  writeFileSync(local_path, zip(single));
  await withHttpServer(env, async client => {
    assert.equal((await reply(client, 'list_files', { source: 'shared', search: 'sample' })).entries[0].path, local_path);
    await ok(client, 'upload_file', { local_path, verify: true });
    for (const location of [{ path: remote_path }, { source: 'shared', path: local_path }]) {
      assert.deepEqual((await reply(client, 'inspect_file', location)).sliced_plates, [2]);
      const preview = await ok(client, 'inspect_file', { ...location, plate: 2 });
      assert.equal(preview.mimeType, 'image/png');
      assert.deepEqual(Buffer.from(preview.data, 'base64'), png);
    }
    assert.equal(existsSync(env.TEST_PUBLISH_LOG), false, 'uploads and inspections never print');
    const first = await reply(client, 'start_print', { file: 'sample.3mf' });
    assert.equal(first.reply.param, 'Metadata/plate_2.gcode');
    assert.equal(first.reply.url, 'file:///sdcard/sample.3mf');
    assert.deepEqual(first.reply.ams_mapping, [1]);
    mkdirSync(root + '/cache');
    writeFileSync(root + '/cache/sample.3mf', zip([...single, ['Metadata/plate_3.gcode', 'G28\n']]));
    await rejects(client, 'start_print', { file: 'sample.3mf' }, /Both/);
    await rejects(client, 'start_print', { file: '/cache/sample.3mf' }, /Choose one/);
    await rejects(client, 'start_print', { file: '/cache/sample.3mf', plate: 1 }, /not sliced/);
    await rejects(client, 'start_print', { file: 'missing.3mf' }, /not found/);
    const second = await reply(client, 'start_print', { file: '/cache/sample.3mf', plate: 2, ams_mapping: [3] });
    assert.equal(second.reply.starts, 2);
    assert.equal(second.reply.url, 'file:///sdcard/cache/sample.3mf');
    assert.deepEqual(second.reply.ams_mapping, [3]);
  });
});

test('hardware, print, AMS and expert controls send the expected fields via direct LAN MQTT', async () => {
  const env = { ...configured('controls'), BAMBU_TOOL_PROFILE: 'advanced' };
  await withHttpServer(env, async (client, logs) => {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 35);
    assert.ok(tools.some(t => t.name === 'send_lan_command'));
    const snapshot = await reply(client, 'get_status', { view: 'report' });
    assert.doesNotMatch(JSON.stringify(snapshot), /secret42|test1234|hidden/);
    await rejects(client, 'start_prints', { jobs: ['FIXTURE', 'lan-FIXTURE'].map(printer => ({ printer, file: 'x.3mf' })) }, /one job/);
    const commands = [
      ['stop_print', {}, 'stop'],
      ['skip_objects', { object_ids: [2, 7] }, 'skip_objects', { obj_list: [2, 7] }],
      ['control_print', { action: 'set_speed', percent: 110 }, 'gcode_line', { param: 'M220 S110\n' }],
      ['control_print', { action: 'set_speed', profile: 'sport' }, 'print_speed', { param: '3' }],
      ['set_light', { mode: 'on' }, 'ledctrl', { led_mode: 'on', led_node: 'chamber_light' }],
      ['set_temperature', { target: 'bed', temperature: 35 }, 'gcode_line', { param: 'M140 S35\n' }],
      ['set_temperature', { target: 'nozzle', temperature: 0 }, 'gcode_line', { param: 'M104 S0\n' }],
      ['set_fan', { fan: 'chamber', percent: 50 }, 'gcode_line', { param: 'M106 P3 S128\n' }],
      ['set_nozzle', { diameter: 0.4 }, 'set_accessories', { nozzle_diameter: 0.4 }],
      ['set_nozzle', { diameter: 0.6, extruder: 1, nozzle_id: 'HH01' }, 'set_nozzle', { id: 1, type: 'HH01' }],
      ['select_extruder', { extruder: 1 }, 'select_extruder', { extruder_index: 1 }],
      ['set_recording', { enabled: false }, 'ipcam_record_set', { control: 'disable' }],
      ['set_timelapse', { enabled: true }, 'ipcam_timelapse', { control: 'enable' }],
      ['set_camera_resolution', { resolution: '720p' }, 'ipcam_resolution_set', { resolution: '720p' }],
      ['change_filament', { action: 'load', tray: 7, target_temp: 230 }, 'ams_change_filament', { ams_id: 1, slot_id: 3, target: 7, tar_temp: 230 }],
      ['change_filament', { action: 'unload' }, 'ams_change_filament', { target: 255, slot_id: 255, curr_temp: 210 }],
      ['set_ams_filament', { tray: 4, color: '#9933aa', material: 'PLA', filament_id: 'GFL99', min_temp: 190, max_temp: 230 },
        'ams_filament_setting', { tray_color: '9933AAFF', tray_id: 4, slot_id: 0, ams_id: 1, nozzle_temp_max: 230 }],
      ['read_ams_rfid', { tray: 2 }, 'ams_get_rfid', { ams_id: 0, slot_id: 2 }],
      ['ams_control', { action: 'done' }, 'ams_control', { param: 'done' }],
      ['set_ams_options', { read_on_startup: true, read_on_insert: false, estimate_remaining: true },
        'ams_user_setting', { ams_id: -1, startup_read_option: true, tray_read_option: false, calibrate_remain_flag: true }],
      ['set_ams_dryer', { ams_id: 128, mode: 'dry', temperature: 50, hours: 2, material: 'PETG' },
        'ams_filament_drying', { mode: 1, temp: 50, duration: 2, filament: 'PETG' }],
      ['set_ams_dryer', { ams_id: 128, mode: 'off' }, 'ams_filament_drying', { mode: 0 }],
      ['set_print_option', { option: 'auto_recovery', enabled: false }, 'print_option', { auto_recovery: false, option: 0 }],
      ['set_ai_detection', { detector: 'spaghetti_detector', enabled: true }, 'xcam_control_set', { enable: true, halt_print_sensitivity: 'medium' }],
      ['calibrate', { tests: ['bed_leveling', 'vibration', 'nozzle_offset'] }, 'calibration', { option: 22 }],
      ['home_axes', {}, 'gcode_line', { param: 'G28\n' }],
      ['move_axis', { axis: 'Z', distance: -0.1 }, 'gcode_line', { param: 'G91\nG1 Z-0.1 F600\nG90\n' }],
      ['send_gcode', { command: 'G28\r\nM105' }, 'gcode_line', { param: 'G28\nM105\n' }],
      ['send_lan_command', { section: 'info', command: 'model_specific', params_json: '{"flag":true}' }, 'model_specific', { flag: true }],
    ];
    for (const [name, args, command, fields] of commands) {
      const data = await reply(client, name, args);
      assert.equal(data.printer, 'lan-FIXTURE');
      assert.equal(data.reply.command, command, name);
      for (const [key, value] of Object.entries(fields ?? {})) assert.deepEqual(data.reply[key], value, name);
    }
    for (const [name, args] of [
      ['send_gcode', { command: 'G28\nn200 m0999 X1' }],
      ['set_temperature', { target: 'bed', temperature: 121 }],
      ['set_ams_dryer', { ams_id: 0, mode: 'dry' }],
      ['control_print', { action: 'set_speed' }],
      ['control_print', { action: 'set_speed', percent: 9999 }],
      ['send_lan_command', { section: 'print', command: 'gcode_line', params_json: '{"param":"M999"}' }],
      ['send_lan_command', { section: 'print', command: 'project_file' }],
      ['send_lan_command', { section: 'system', command: 'foo', params_json: '{"sequence_id":"secret42"}' }],
      ['send_lan_command', { section: 'system', command: 'foo', channel: 'lan' }],
    ]) await rejects(client, name, args, /.+/);
    assert.equal(readFileSync(env.TEST_PUBLISH_LOG, 'utf8').trim().split('\n').length, commands.length);
    await rejects(client, 'send_lan_command', { section: 'system', command: 'rejected_command' }, /rejected.*123/);
    await rejects(client, 'send_lan_command', { section: 'system', command: 'silent_command' }, /Outcome unknown/);
    assert.equal(readFileSync(env.TEST_PUBLISH_LOG, 'utf8').trim().split('\n').length, commands.length + 2);
    assert.doesNotMatch(logs(), /test1234|secret42|M999/);
  });
});

test('an independent MCP client can retrieve background transfer results and errors', async () => {
  const env = configured('background');
  const remote_path = '/async.gcode';
  writeFileSync('/files/async.gcode', 'G1 X10\n'.repeat(200000));
  await withHttpServer(env, async client => {
    const peer = await connectClient();
    try {
      async function transfer(name, args) {
        const job = await reply(client, name, { ...args, background: true });
        assert.equal(job.status, 'queued');
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          const current = await reply(peer, 'get_transfer', { transfer_id: job.transfer_id });
          if (current.finished_at) return current;
        }
        assert.fail('Background transfer failed to finish');
      }
      const upload = await transfer('upload_file', { local_path: '/files/async.gcode', verify: true });
      assert.equal(upload.status, 'completed');
      assert.equal(upload.bytes, 1_400_000);
      assert.equal(upload.phase, 'verifying');
      const download = await transfer('download_file', { local_path: 'async-out.gcode', remote_path });
      assert.equal(download.result.sha256, upload.result.sha256);
      const repeated = await transfer('upload_file', { local_path: '/files/async.gcode' });
      assert.equal(repeated.status, 'failed');
      assert.match(repeated.error, /already exists/);
      const file = { file_name: 'another.gcode', file_id: 'private_id', download_url: 'https://files.oaiusercontent.com/tmp?sig=do-not-store' };
      const attachment = await transfer('upload_file', { file });
      assert.equal(attachment.result.remote_path, '/another.gcode');
      const history = await reply(peer, 'get_transfer');
      assert.equal(history.transfers.length, 4);
      assert.doesNotMatch(JSON.stringify(history), /do-not-store|private_id|test1234/);
    } finally { await peer.close(); }
  });
});

test('saved LAN aliases merge with environment settings and only explicit printers receive commands', async () => {
  const env = configured('legacy');
  const oldEntry = { id: 'office', mode: 'lan', serialNumber: 'fixture', host: '192.0.2.2', accessCode: 'old12345', name: 'Office' };
  const second = { id: 'studio', serialNumber: 'SECOND', host: '192.0.2.2', accessCode: 'test1234', name: 'Studio' };
  const retired = { id: 'retired', mode: 'remote', serialNumber: 'THIRD' };
  const path = env.BAMBU_MCP_CONFIG_DIR + '/printers.json';
  writeFileSync(path, JSON.stringify({ printers: [oldEntry, second, retired] }));
  await withHttpServer(env, async client => {
    const { printers } = await reply(client, 'get_status', { view: 'printers' });
    assert.deepEqual(printers.map(p => p.printer), ['office', 'studio']);
    assert.ok(printers.every(p => p.mqtt_connected));
    const all = await client.callTool({ name: 'get_status', arguments: {} });
    assert.equal(all.content.length, 2);
    assert.ok(all.content.every(c => JSON.parse(c.text).result.state === 'IDLE'));
    for (const printer of ['fixture', 'lan-FIXTURE', 'office']) {
      assert.equal((await reply(client, 'get_status', { printer })).printer, 'office');
    }
    for (const printer of ['all', 'retired', undefined]) {
      await rejects(client, 'stop_print', { printer }, /one printer/);
    }
    assert.equal(existsSync(env.TEST_PUBLISH_LOG), false);
    await ok(client, 'set_light', { printer: 'office', mode: 'on' });
    assert.equal(JSON.parse(readFileSync(env.TEST_PUBLISH_LOG, 'utf8')).host, env.BAMBU_LAN_IP);
  });
  const remove = serial => spawnSync('bambu', ['remove', serial], { encoding: 'utf8', env: { ...process.env, ...env } });
  assert.equal(remove('fixture').status, 1);
  assert.equal(remove('second').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).printers, [retired, oldEntry]);
});
