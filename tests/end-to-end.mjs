import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { broker } from './mqtt-server.mjs';
import { storage } from './storage-server.mjs';
import { rtspCamera } from './rtsp-server.mjs';
import { target } from './tls-fixture.mjs';
import { zip, single } from './project-fixture.mjs';
import { connectClient, withHttpServer } from './http-client.mjs';

test('unmodified HTTP service talks to a TLS LAN printer across MQTT, FTPS and RTSPS', { timeout: 25_000 }, async t => {
  const starts = [];
  const { events } = await broker(t, ({ pushing, print }, report) => {
    if (pushing) {
      return report({ print: {
        command: 'push_status', msg: 0, gcode_state: 'IDLE',
        ipcam: { rtsp_url: 'rtsps://192.0.2.1:322/streaming/live/2' },
        ams: { ams: [{ id: '0', tray: [{ id: '1', tray_color: '0000FFFF' }] }] },
      } });
    }
    assert.equal(print.command, 'project_file');
    starts.push(print);
    report({ print: { command: print.command, sequence_id: print.sequence_id, result: 'SUCCESS' } });
    report({ print: { command: 'push_status', msg: 1, gcode_state: 'PREPARE', subtask_name: print.subtask_name } });
  }, 8883);
  const { files, commands } = await storage(t, 990);
  const { counts } = await rtspCamera(t, 322);
  const filename = 'Пример 1.3mf';
  const bytes = zip(single);
  await writeFile('/files/' + filename, bytes);
  await withHttpServer({
    BAMBU_LAN_IP: target.ip, BAMBU_LAN_SERIAL: target.serial, BAMBU_LAN_ACCESS_CODE: target.accessCode, BAMBU_LAN_MODEL: 'X2D',
    BAMBU_PRINTER_CA: '/fixtures/cert.pem',
  }, async (client, logs) => {
    const peer = await connectClient();
    const run = async (name, args = {}, caller = client) => {
      const response = await caller.callTool({ name, arguments: args });
      assert.ok(!response.isError, name + ' ' + response.content[0].text);
      const item = response.content[0];
      return item.type === 'image' ? item : JSON.parse(item.text);
    };
    try {
      const status = await run('get_status', {});
      assert.equal(status.state, 'IDLE');
      const upload = await run('upload_file', { local_path: filename, verify: true });
      assert.deepEqual(files.get('/' + filename), bytes);
      const project = await run('inspect_file', { path: upload.remote_path });
      assert.deepEqual(project.sliced_plates, [2]);
      const downloads = () => commands.filter(command => command === 'RETR').length;
      const before = downloads();
      const preview = await client.callTool({ name: 'inspect_file', arguments: { path: upload.remote_path, view: 'preview', checksum: true } });
      assert.equal(preview.content[0].mimeType, 'image/png');
      const details = JSON.parse(preview.content[1].text);
      assert.equal(details.preview_plate, 2);
      assert.equal(details.sha256, upload.sha256);
      assert.deepEqual(details.sliced_plates, [2]);
      assert.equal(downloads(), before + 1, 'preview, checksum and plate details require one file read');
      assert.deepEqual(starts, []);
      const result = await run('start_print', { file: filename });
      assert.equal(result.printer, 'lan-FIXTURE');
      assert.equal(starts.length, 1);
      assert.equal(starts[0].url, 'ftp:///' + filename);
      assert.equal(starts[0].param, 'Metadata/plate_2.gcode');
      assert.deepEqual(starts[0].ams_mapping, [1]);
      const frames = await Promise.all(Array.from({ length: 24 }, (_, i) => run('get_camera_frame',
        { printer: i % 2 ? 'lan-FIXTURE' : 'FIXTURE' }, i % 2 ? peer : client)));
      assert.ok(frames.every(item => item.mimeType === 'image/jpeg' && Buffer.from(item.data, 'base64').readUInt16BE(0) === 0xffd8));
      assert.equal((await run('get_status', {}, peer)).state, 'PREPARE');
      await run('get_camera_frame', { fresh: true });
      assert.deepEqual(counts(), { opens: 1, plays: 1, closes: 0, teardowns: 0 });
      await peer.callTool({ name: 'release_camera', arguments: {} });
      assert.deepEqual(counts(), { opens: 1, plays: 1, closes: 1, teardowns: 1 });
      assert.equal(events.filter(name => name === 'connect').length, 1);
      assert.doesNotMatch(logs(), /test1234|PRIVATE KEY/);
    } finally { await peer.close(); }
  });
});
