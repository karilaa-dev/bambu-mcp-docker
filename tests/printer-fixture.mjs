// Exercise cloud discovery and argument routing without opening a printer socket.
import { BambuMQTTClient } from '/opt/bambu/dist/mqtt-client.js';
import assert from 'node:assert/strict';

globalThis.fetch = async url => {
  assert.ok(!process.env.BAMBU_PRINTER_SERIAL, 'Direct serial selection must skip HTTP discovery');
  assert.equal(new URL(url).pathname, '/v1/iot-service/api/user/bind');
  if (process.env.TEST_DISCOVERY_DENIED) return new Response('<html>blocked</html>', { status: 403 });
  if (process.env.TEST_NO_DEVICES) return Response.json({ devices: [] });
  return Response.json({ devices: [{ dev_id: 'FIXTURE', name: 'Offline fixture', online: true }] });
};
BambuMQTTClient.prototype.connect = async function () {
  if (process.env.BAMBU_PRINTER_SERIAL) {
    assert.equal(this.config.host, 'cn.mqtt.bambulab.com');
    assert.equal(this.config.port, 8883);
    assert.equal(this.config.username, 'u_fixture');
    assert.equal(this.config.password, 'fixture');
    assert.equal(this.config.deviceId, 'TESTSERIAL');
    assert.equal(this.config.model, 'H2D');
    if (process.env.TEST_MQTT_DENIED) throw new Error('Subscription refused');
  }
  this.connected = true;
};
BambuMQTTClient.prototype.printFile = async function (options) {
  return { result: options.file === 'reject.gcode' ? 'FAIL' : 'success', options };
};
