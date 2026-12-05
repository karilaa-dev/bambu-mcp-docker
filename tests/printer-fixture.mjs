// Exercise cloud discovery and argument routing without opening a printer socket.
import { BambuMQTTClient } from '/opt/bambu/dist/mqtt-client.js';
import assert from 'node:assert/strict';
globalThis.fetch = async url => {
  assert.ok(!process.env.BAMBU_PRINTER_SERIAL, 'Direct serial selection must skip HTTP discovery');
  assert.equal(new URL(url).pathname, '/v1/iot-service/api/user/bind');
  const devices = [{ dev_id: 'FIXTURE', name: 'Offline fixture', online: true }];
  return Response.json({ devices });
};
BambuMQTTClient.prototype.connect = async function () {
  if (this.config.localPrinter) {
    assert.equal(this.config.host, '192.0.2.1');
    assert.equal(this.config.port, 8883);
    assert.equal(this.config.username, 'bblp');
    assert.equal(this.config.password, 'test1234');
  } else if (process.env.BAMBU_PRINTER_SERIAL) {
    assert.equal(this.config.host, 'cn.mqtt.bambulab.com');
    assert.equal(this.config.port, 8883);
    assert.equal(this.config.username, 'u_fixture');
    assert.equal(this.config.password, 'fixture');
    assert.equal(this.config.deviceId, 'TESTSERIAL');
    assert.equal(this.config.model, 'H2D');
  }
  this.connected = true;
};
let starts = 0;
BambuMQTTClient.prototype.printFile = async function (options) {
  starts++;
  return { result: 'success', options, host: this.config.host, serial: this.config.deviceId, starts };
};
BambuMQTTClient.prototype.getVersion = async function () { return { host: this.config.host }; };
BambuMQTTClient.prototype.getCachedStatus = function () { return { host: this.config.host }; };
