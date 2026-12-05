// Only loaded into the OAuth test server inside the network-isolated container.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BambuMQTTClient } from '/opt/bambu/dist/mqtt-client.js';

const owner = 'owner@example.invalid';
const sent = new Set();
globalThis.fetch = async (url, init) => {
  const { origin, pathname } = new URL(url);
  const body = JSON.parse(init.body || '{}');
  if (origin === 'https://bambulab.com' && pathname === '/api/sign-in/tfa') {
    assert.deepEqual(body, { tfaKey: 'fixture-challenge', tfaCode: '123456' });
    return new Response(null, { headers: { 'Set-Cookie': 'token=fixture-owner;' } });
  }
  assert.equal(origin, 'https://api.bambulab.cn');
  if (pathname.endsWith('/sendemail/code')) {
    assert.equal(body.type, 'codeLogin');
    sent.add(body.email);
    return Response.json({});
  }
  if (pathname.endsWith('/user/login')) {
    if (!sent.has(body.account) || body.code !== '234567') return Response.json({}, { status: 401 });
    if (body.account === 'two-factor@example.invalid') return Response.json({ loginType: 'tfa', tfaKey: 'fixture-challenge' });
    for (const state of ['blocked', 'report', 'offline']) {
      if (body.account === state + '@example.invalid') return Response.json({ accessToken: 'fixture-' + state });
    }
    return Response.json({ accessToken: body.account === owner ? 'fixture-owner' : 'fixture-other' });
  }
  if (pathname.endsWith('/my/preference')) return Response.json({ uid: 12345 });
  if (pathname.endsWith('/user/bind')) {
    if (['Bearer fixture-blocked', 'Bearer fixture-report'].includes(init.headers.Authorization)) return new Response(null, { status: 403 });
    const devices = [{ dev_id: 'OTHER' }];
    if (['Bearer fixture-owner', 'Bearer fixture-offline'].includes(init.headers.Authorization)) devices.push({ dev_id: 'FIXTURE', dev_model_name: 'P1S' });
    return Response.json({ devices });
  }
  throw new Error('Unexpected cloud endpoint');
};

BambuMQTTClient.prototype.connect = async function () {
  assert.equal(this.config.deviceId, 'FIXTURE');
  const lan = this.config.localPrinter;
  assert.equal(this.config.host, lan ? '192.0.2.1' : 'cn.mqtt.bambulab.com');
  if (this.config.password === 'fixture-offline') throw new Error('MQTT unavailable');
  assert.ok(lan ? this.config.password === 'test1234' : ['fixture-owner', 'fixture-blocked', 'fixture-report'].includes(this.config.password));
  this.connected = true;
  this.client = new EventEmitter();
  this.client.end = () => {};
  this.client.publish = (topic, message, done) => {
    assert.equal(topic, 'device/FIXTURE/request');
    const { info } = JSON.parse(message);
    assert.equal(info.command, 'get_version');
    const firmware = { ...info, host: this.config.host, module: [{ name: 'mc', sw_ver: '1.0' }] };
    const respond = (serial, info) => this.client.emit('message', 'device/' + serial + '/report', Buffer.from(JSON.stringify({ info })));
    queueMicrotask(() => {
      done();
      if (this.config.password === 'fixture-blocked') {
        respond('OTHER', firmware);
        respond('FIXTURE', { ...info, command: 'other' });
      } else {
        respond('FIXTURE', firmware);
      }
    });
  };
};
