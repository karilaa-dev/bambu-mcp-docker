// Exercise cloud discovery and argument routing without opening a printer socket.
import { BambuMQTTClient } from '/opt/bambu/dist/mqtt-client.js';
import assert from 'node:assert/strict';
import { mock } from 'node:test';

if (process.env.TEST_LAN_READS) {
  function checkLanTarget(host, code) {
    assert.equal(host, '192.0.2.1');
    assert.equal(code, 'test1234');
  }
  mock.module('/opt/bambu/dist/ftp-client.js', { namedExports: {
    listFiles(host, code, path) {
      checkLanTarget(host, code);
      assert.ok(['/', '/cache/'].includes(path), path);
      return path === '/' ? ['root.gcode'] : ['job.gcode'];
    },
  } });
  mock.module('/opt/bambu/dist/camera-client.js', { namedExports: {
    captureFrame(host, code) {
      checkLanTarget(host, code);
      return Buffer.from('fixture-frame');
    },
  } });
}

globalThis.fetch = async url => {
  assert.ok(!process.env.BAMBU_PRINTER_SERIAL, 'Direct serial selection must skip HTTP discovery');
  assert.equal(new URL(url).pathname, '/v1/iot-service/api/user/bind');
  if (process.env.TEST_DISCOVERY_DENIED) return new Response('<html>blocked</html>', { status: 403 });
  if (process.env.TEST_NO_DEVICES) return Response.json({ devices: [] });
  const devices = [{ dev_id: 'FIXTURE', name: 'Offline fixture', online: true }];
  if (process.env.TEST_SECOND_PRINTER) devices.push({ dev_id: 'OTHER', name: 'Second fixture', online: true });
  return Response.json({ devices });
};
BambuMQTTClient.prototype.connect = async function () {
  if (this.config.localPrinter) {
    assert.equal(this.config.host, '192.0.2.1');
    assert.equal(this.config.port, 8883);
    assert.equal(this.config.username, 'bblp');
    assert.equal(this.config.password, 'test1234');
    if (process.env.TEST_LAN_DENIED) throw new Error('Offline LAN fixture');
  } else if (process.env.BAMBU_PRINTER_SERIAL) {
    assert.equal(this.config.host, 'cn.mqtt.bambulab.com');
    assert.equal(this.config.port, 8883);
    assert.equal(this.config.username, 'u_fixture');
    assert.equal(this.config.password, 'fixture');
    assert.equal(this.config.deviceId, 'TESTSERIAL');
    assert.equal(this.config.model, 'H2D');
    if (process.env.TEST_MQTT_DENIED) throw new Error('Subscription refused');
  }
  this.connected = this.config.localPrinter || !process.env.TEST_CLOUD_DISCONNECTED;
};
let starts = 0;
BambuMQTTClient.prototype.printFile = async function (options) {
  starts++;
  if (options.file === 'timeout.gcode') throw new Error('Fixture acknowledgement timeout');
  return { result: options.file === 'reject.gcode' ? 'FAIL' : 'success', options, host: this.config.host, serial: this.config.deviceId, starts };
};
BambuMQTTClient.prototype.getVersion = async function () { return { host: this.config.host }; };
BambuMQTTClient.prototype.getCachedStatus = function () { return { host: this.config.host }; };
