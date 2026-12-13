import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { appendFileSync } from 'node:fs';

let starts = 0;
export function simulatedBroker(client) {
  const { host, deviceId } = client.config;
  const socket = new EventEmitter();
  socket.end = () => {};
  socket.subscribe = (topic, cb) => {
    assert.equal(topic, `device/${deviceId}/report`);
    cb(null, [{ qos: 0 }]);
  };
  socket.publish = (topic, message, done) => {
    assert.equal(topic, `device/${deviceId}/request`);
    const [[section, request]] = Object.entries(JSON.parse(message));
    const respond = (key, reply, serial = deviceId) => socket.emit('message', `device/${serial}/report`, Buffer.from(JSON.stringify({ [key]: reply })));
    queueMicrotask(() => {
      done();
      if (request.command === 'pushall') return respond('print', {
        command: 'push_status', msg: 0, host, gcode_state: 'IDLE', access_code: 'secret42',
        ipcam: { rtsp_url: 'rtsps://bblp:secret42@192.0.2.1:322/streaming/live/1?token=hidden' },
        ams: { ams: [{ id: '0', tray: [{ id: '1', tray_color: '0000FFFF' }] }] },
        hms: [{ attr: 0x07000100, code: 0x00020002 }],
      });
      if (process.env.TEST_PUBLISH_LOG) appendFileSync(process.env.TEST_PUBLISH_LOG, JSON.stringify({ host, ...request }) + '\n');
      const reply = { ...request, host, result: 'success' };
      if (request.command === 'get_version') reply.module = [{ name: 'mc', sw_ver: '1.0' }];
      if (request.command === 'project_file' || request.command === 'gcode_file') reply.starts = ++starts;
      if (request.command === 'silent_command') return;
      if (request.command === 'rejected_command') Object.assign(reply, { result: 'fail', err_code: 123 });
      respond(section, reply);
    });
  };
  client.timeoutMs = 200;
  queueMicrotask(() => socket.emit('connect'));
  return socket;
}
