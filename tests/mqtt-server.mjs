import assert from 'node:assert/strict';
import { target, tlsServer } from './tls-fixture.mjs';
import mqttPacket from 'mqtt-packet';
import { PrinterMqtt } from '../app/protocol/mqtt.mjs';

export async function broker(t, handle, listenPort) {
  const events = [];
  const port = await tlsServer(t, socket => {
    const decoder = mqttPacket.parser();
    const send = packet => socket.write(mqttPacket.generate(packet));
    const report = body => send({ cmd: 'publish', topic: 'device/FIXTURE/report', payload: JSON.stringify(body) });
    socket.on('data', buffer => decoder.parse(buffer));
    decoder.on('packet', message => {
      events.push(message.cmd);
      switch (message.cmd) {
        case 'connect':
          assert.equal(message.username, 'bblp');
          assert.equal(socket.servername, target.serial);
          send({ cmd: 'connack', returnCode: message.password.toString() === target.accessCode ? 0 : 5 });
          break;
        case 'subscribe':
          assert.equal(message.subscriptions[0].topic, 'device/FIXTURE/report');
          send({ cmd: 'suback', messageId: message.messageId, granted: [0] });
          break;
        case 'publish':
          assert.equal(message.topic, 'device/FIXTURE/request');
          handle(JSON.parse(message.payload), report, socket);
          break;
        case 'pingreq': send({ cmd: 'pingresp' }); break;
        case 'disconnect': socket.end(); break;
        default: assert.fail(message.cmd);
      }
    });
  }, {}, listenPort);
  return {
    events,
    client(overrides = {}) {
      const mqtt = new PrinterMqtt({
        host: target.ip, port, username: 'bblp', password: target.accessCode, deviceId: target.serial, ca: target.ca, ...overrides,
      }, { timeoutMs: 2000 });
      t.after(() => mqtt.disconnect());
      return mqtt;
    },
  };
}
