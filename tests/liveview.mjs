import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { rtspCamera } from './rtsp-server.mjs';
import { openCamera } from '../app/protocol/camera.mjs';
import { CameraPool } from '../app/camera.mjs';
import { once } from 'node:events';
import { connect } from 'node:tls';
import { loadPrinterIssuer, printerTLS } from '../app/protocol/tls.mjs';
import { leaf, target, tlsServer } from './tls-fixture.mjs';

test('port 6000 protocol authenticates once and gets new JPEG frames over one verified TLS socket', async t => {
  let opens = 0, closes = 0;
  const port = await tlsServer(t, socket => {
    opens++;
    socket.once('data', packet => {
      assert.equal(packet.length, 80);
      assert.equal(packet.readUInt32LE(0), 64);
      assert.equal(packet.readUInt32LE(4), 0x3000);
      assert.equal(packet.toString('ascii', 16, 20), 'bblp');
      assert.equal(packet.toString('ascii', 48, 56), target.accessCode);
      let n = 0;
      const timer = setInterval(() => {
        const header = Buffer.alloc(16);
        header.writeUInt32LE(6);
        socket.write(header);
        socket.write(Buffer.from([0xff, 0xd8, 0xff, ++n, 0xff, 0xd9]));
      }, 25);
      socket.once('close', () => { clearInterval(timer); closes++; });
    });
  });
  const printer = { ...target, port, model: 'P1S' };
  const pool = new CameraPool({ idleMs: 150, cooldownMs: 10, timeoutMs: 1500 });
  t.after(() => pool.close());
  const frames = await Promise.all(Array.from({ length: 25 }, () => pool.capture(printer)));
  assert.equal(frames[0].jpeg[3], 1);
  assert.equal((await pool.capture(printer, true)).jpeg[3], 2);
  assert.equal((await pool.capture(printer, true)).jpeg[3], 3);
  assert.equal(opens, 1);
  await delay(300);
  assert.equal(closes, 1);
  await assert.rejects(pool.capture({ ...printer, serial: 'OTHER' }), /certificate/i);
  assert.equal(opens, 1);
});

test('40 concurrent fresh requests share one reconnect after a live TLS stream drops', { timeout: 8000 }, async t => {
  const active = new Set();
  let opens = 0, peak = 0, current;
  const port = await tlsServer(t, socket => {
    const id = ++opens;
    active.add(socket);
    current = socket;
    peak = Math.max(peak, active.size);
    socket.once('close', () => active.delete(socket));
    socket.once('data', () => {
      // Send exactly one frame on each connection, then wait for a forced drop.
      const header = Buffer.alloc(16);
      header.writeUInt32LE(6);
      socket.write(Buffer.concat([header, Buffer.from([255, 216, 255, id, 255, 217])]));
    });
  });
  const printer = { ...target, port, model: 'A1' };
  const pool = new CameraPool({ cooldownMs: 20, timeoutMs: 1500 });
  t.after(() => pool.close());
  assert.equal((await pool.capture(printer)).jpeg[3], 1);
  for (const frameId of [2, 3, 4]) {
    const batch = Promise.all(Array.from({ length: 40 }, () => pool.capture(printer, true)));
    current.destroy();
    assert.ok((await batch).every(frame => frame.jpeg[3] === frameId));
    assert.equal(opens, frameId);
    assert.equal(peak, 1);
  }
  await pool.release(printer.serial);
  assert.equal(active.size, 0);
  assert.equal((await pool.capture(printer)).jpeg[3], 5);
  await pool.close();
  assert.equal(active.size, 0);
  assert.equal(peak, 1);
});

test('X2D RTSPS liveview reuses one authenticated session and one FFmpeg for repeated snapshots', { timeout: 22000 }, async t => {
  const { port, counts } = await rtspCamera(t);
  const printer = { ...target, port, model: 'X2D', reportedUrl: 'rtsps://printer/streaming/live/2' };
  const pool = new CameraPool({ cooldownMs: 10, timeoutMs: 8000 });
  t.after(() => pool.close());
  const frames = await Promise.all(Array.from({ length: 20 }, () => pool.capture(printer)));
  assert.ok(frames.every(frame => frame.jpeg.length > 100 && frame.jpeg.readUInt16BE() === 0xffd8));
  const next = await pool.capture(printer, true);
  assert.ok(next.at >= frames[0].at);
  assert.equal(counts().plays, 1);
  assert.equal(counts().opens, 1);
  await pool.release(printer.serial);
  await delay(30);
  assert.equal(counts().teardowns, 1);
  assert.equal(counts().closes, 1);
  await assert.rejects(pool.capture({ ...printer, serial: 'OTHER' }), /certificate/i);
  assert.equal(counts().opens, 1);
});

test('X2D camera leaf requires a trusted issuer and a matching serial before authentication', async t => {
  const ca = Buffer.from(target.ca); // isolate the cache for this trust store
  const port = await tlsServer(t, socket => socket.end(), { cert: leaf });
  async function handshake(serial = target.serial, root = ca) {
    const socket = connect({ host: target.ip, port, ...printerTLS(serial, root) });
    try {
      await once(socket, 'secureConnect');
      assert.ok(socket.authorized);
    } finally { socket.destroy(); }
  }
  await assert.rejects(handshake(), /unable to verify|unable to get local issuer/);
  let logins = 0;
  await tlsServer(t, socket => socket.on('data', () => logins++), {}, 8883);
  await loadPrinterIssuer({ ...target, ca });
  await handshake();
  assert.equal(logins, 0);
  await assert.rejects(handshake('OTHER'), /certificate/i);
  await assert.rejects(handshake(target.serial, Buffer.from('wrong CA')), /certificate/i);
});

test('an unconfigured camera model can fall back to RTSPS and obtain the missing issuer via FTPS alone', { timeout: 20000 }, async t => {
  const ca = Buffer.from(target.ca);
  const { port, counts } = await rtspCamera(t, 0, { cert: leaf, stream: 1 });
  const printer = { ...target, ca, port };
  // There is no MQTT listener or TLS JPEG service. The printer reports
  // no stream path until MQTT is available, so the fallback path is 1.
  await tlsServer(t, socket => socket.end(), {}, 990);
  const attempts = [];
  const pool = new CameraPool({ cooldownMs: 10, timeoutMs: 5000, open(target, protocol, emit) {
    attempts.push(protocol);
    if (protocol === 'jpeg') throw Object.assign(new Error(), { code: 'ECONNREFUSED' });
    return openCamera(target, protocol, emit);
  } });
  t.after(() => pool.close());
  const frames = await Promise.all(Array.from({ length: 10 }, () => pool.capture(printer, true)));
  assert.ok(frames.every(frame => frame.jpeg.readUInt16BE(0) === 0xffd8));
  assert.deepEqual(attempts, ['jpeg', 'rtsps', 'rtsps']);
  assert.equal(counts().plays, 1);
  await pool.release(printer.serial);
});
