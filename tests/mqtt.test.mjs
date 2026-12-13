import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PrinterMqtt } from '../app/protocol/mqtt.mjs';
import { publicReport } from '../app/errors.mjs';

function printer(t) {
  const mqtt = new PrinterMqtt({ deviceId: 'SERIAL' }, { timeoutMs: 250, persistent: false });
  const socket = new EventEmitter();
  const sent = [];
  mqtt.openSocket = () => {
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  };
  socket.subscribe = (topic, done) => {
    assert.equal(topic, 'device/SERIAL/report');
    done(null, [{ topic, qos: 0 }]);
  };
  socket.publish = (topic, message, cb) => {
    assert.equal(topic, 'device/SERIAL/request');
    sent.push(JSON.parse(message));
    cb();
  };
  socket.end = () => {};
  const report = (body, serial = 'SERIAL') => socket.emit('message', 'device/' + serial + '/report', Buffer.from(JSON.stringify(body)));
  t.after(() => mqtt.disconnect());
  return { mqtt, report, sent, socket };
}

test('coalesce connect and full status, merge deltas and reset on a new snapshot', async t => {
  const { mqtt, report, sent } = printer(t);
  const connecting = mqtt.connect();
  assert.equal(connecting, mqtt.connect());
  await connecting;
  const first = mqtt.requestStatus();
  assert.equal(first, mqtt.requestStatus());
  assert.equal(sent.length, 1);
  assert.equal(sent[0].pushing.command, 'pushall');
  report({ print: { command: 'push_status', msg: 1, bed_temper: 20 } });
  report({ print: { command: 'push_status', msg: 0, gcode_state: 'IDLE', ams: { tray_now: 0, other: 1 }, hms: [1] } });
  assert.equal((await first).gcode_state, 'IDLE');
  report({ print: { command: 'push_status', msg: 1, ams: { tray_now: 3 }, hms: [] } });
  const result = await mqtt.status();
  assert.deepEqual(result.ams, { tray_now: 3, other: 1 });
  assert.deepEqual(result.hms, []);
  assert.equal(result.bed_temper, undefined);
  assert.equal(result.gcode_state, 'IDLE');
  assert.equal(sent.length, 1);
  report({ print: { command: 'push_status', msg: 0, bed_temper: 23 } });
  assert.equal(mqtt.cachedStatus().ams, undefined);
});

test('only a matching topic, section, sequence and command can complete a request', async t => {
  const { mqtt, report, socket, sent } = printer(t);
  await mqtt.connect();
  const request = mqtt.getVersion();
  const { info } = sent[0];
  report({ info }, 'DIFFERENT');
  report({ info: { ...info, command: 'wrong' } });
  report({ system: info });
  report({ info: { ...info, sequence_id: 'different' } });
  report({ info: { ...info, sequence_id: Number(info.sequence_id), correct: true } });
  assert.equal((await request).correct, true);
  const refused = mqtt.command('print', 'pause');
  report({ print: { ...sent[1].print, result: 'FAIL', err_code: 123 } });
  await assert.rejects(refused, /rejected.*123/);
  const lost = mqtt.command('print', 'stop');
  socket.emit('close');
  await assert.rejects(lost, /Outcome unknown/);
  assert.equal(mqtt.connected, false);
});

test('malformed MQTT reports leave live requests pending for the correct reply', async t => {
  const { mqtt, report, socket, sent } = printer(t);
  await mqtt.connect();
  const pending = mqtt.requestStatus();
  socket.emit('message', mqtt.reportTopic, Buffer.from('{'));
  report({ print: { command: 'push_status', msg: { toString: 'invalid' } } });
  report({ pushing: { command: 'pushall', sequence_id: 'status' } });
  report({ print: { command: 'push_status', msg: 0, nozzle_temper: 24 } });
  assert.equal((await pending).nozzle_temper, 24);
  const version = mqtt.getVersion();
  report({ info: { ...sent[1].info, sequence_id: [sent[1].info.sequence_id] } });
  report({ info: { ...sent[1].info, result: 'success' } });
  assert.equal((await version).result, 'success');
});

test('writes time out once and status reports never include network credentials', async t => {
  const { mqtt, sent } = printer(t);
  await mqtt.connect();
  await assert.rejects(mqtt.command('print', 'project_file'), /Outcome unknown/);
  assert.equal(sent.length, 1);
  assert.deepEqual(publicReport({ ipcam: { rtsp_url: 'rtsps://bblp:SECRET@printer/live?token=SECRET' }, access_code: 'SECRET' }),
    { ipcam: { rtsp_url: 'rtsps://printer/live' } });
});
