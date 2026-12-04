// Exercise cloud discovery and argument routing without opening a printer socket.
import { BambuMQTTClient } from '/opt/bambu/dist/mqtt-client.js';

globalThis.fetch = async () => Response.json({
  devices: [{ dev_id: 'FIXTURE', name: 'Offline fixture', online: true }],
});
BambuMQTTClient.prototype.connect = async function () {};
BambuMQTTClient.prototype.printFile = async function (options) {
  return { result: options.file === 'reject.gcode' ? 'FAIL' : 'success', options };
};
