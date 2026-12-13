import test from 'node:test';
import assert from 'node:assert/strict';
import { broker } from './mqtt-server.mjs';

test('LAN MQTT over verified TLS subscribes once, correlates out-of-order replies and recovers without replay', async t => {
  const held = [], commands = [];
  const { client, events } = await broker(t, ({ pushing, info, print }, report, socket) => {
    if (pushing) {
      assert.equal(pushing.command, 'pushall');
      report({ print: { command: 'push_status', msg: 0, bed_temper: 23 } });
      return;
    }
    if (info) {
      assert.equal(info.command, 'get_version');
      held.push(info.sequence_id);
      if (held.length === 3) {
        for (const sequence_id of [...held].reverse()) report({ info: { ...info, sequence_id, result: 'SUCCESS' } });
      }
      return;
    }
    commands.push(print.command);
    socket.destroy();
  });
  const mqtt = client();
  await Promise.all([mqtt.connect(), mqtt.connect()]);
  assert.equal((await mqtt.status()).bed_temper, 23);
  const versions = await Promise.all([mqtt.getVersion(), mqtt.getVersion(), mqtt.getVersion()]);
  assert.deepEqual(versions.map(v => v.sequence_id), held);
  assert.deepEqual(events.slice(0, 3), ['connect', 'subscribe', 'publish']);
  await assert.rejects(mqtt.command('print', 'stop'), /Outcome unknown/);
  assert.match(mqtt.lastError, /MQTT connection failed/);
  await mqtt.connect();
  assert.equal(mqtt.lastError, undefined);
  assert.equal((await mqtt.status()).bed_temper, 23);
  assert.deepEqual(commands, ['stop']);
  assert.equal(events.filter(name => name === 'connect').length, 2);
});

test('MQTT never sends credentials with an invalid serial and reports a refused login', async t => {
  const { client, events } = await broker(t, () => assert.fail('No requests expected'));
  const unknown = client({ deviceId: 'OTHER' });
  await assert.rejects(unknown.connect(), /certificate/);
  unknown.disconnect();
  assert.deepEqual(events, []);
  const rejected = client({ password: 'different' });
  await assert.rejects(rejected.connect(), /login rejected/);
  assert.match(rejected.lastError, /login rejected/);
  assert.doesNotMatch(rejected.lastError, /different/);
  assert.deepEqual(events, ['connect']);
});
