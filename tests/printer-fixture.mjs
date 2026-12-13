import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { PrinterMqtt } from '../app/protocol/mqtt.mjs';
import { CameraPool } from '../app/camera.mjs';
import { simulatedBroker } from './broker-fixture.mjs';

globalThis.fetch = async url => {
  if (new URL(url).hostname === 'files.oaiusercontent.com') return new Response('G28\n');
  assert.fail('Unexpected external request');
};
PrinterMqtt.prototype.openSocket = function () {
  assert.ok(['192.0.2.1', '192.0.2.2'].includes(this.config.host));
  assert.equal(this.config.port, 8883);
  assert.equal(this.config.username, 'bblp');
  assert.equal(this.config.password, 'test1234');
  if (process.env.TEST_LAN_OFFLINE) throw new Error('LAN offline');
  return simulatedBroker(this);
};

// Retain the real shared pool and substitute only the physical stream.
if (process.env.TEST_CAMERA_LOG) {
  const capture = CameraPool.prototype.capture;
  CameraPool.prototype.capture = function (...args) {
    this.options.open = (target, protocol, emit) => {
      const done = Promise.withResolvers();
      const log = event => appendFileSync(process.env.TEST_CAMERA_LOG, event + '\n');
      log('open');
      let count = 0;
      const timer = setInterval(() => emit(Buffer.from([255, 216, 255, ++count % 256, 255, 217])), 30);
      return { closed: done.promise, stop() { clearInterval(timer); log('stop'); done.resolve(); } };
    };
    return capture.apply(this, args);
  };
}
