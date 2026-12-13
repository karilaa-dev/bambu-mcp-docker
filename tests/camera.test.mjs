import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { printerRequests } from '../app/protocol/rtsp.mjs';
import { CameraPool } from '../app/camera.mjs';
import { cameraProtocols, frameParser, streamPath } from '../app/protocol/camera.mjs';

const printer = { serial: 'FIXTURE', ip: '192.0.2.1', accessCode: 'test1234', model: 'P1S' };
const jpeg = n => Buffer.from([0xff, 0xd8, 0xff, n, 0xff, 0xd9]);

function fixture(t, options = {}) {
  const sources = [];
  let active = 0;
  const pool = new CameraPool({
    idleMs: 1500, cooldownMs: 2, timeoutMs: 500, ...options,
    open(target, protocol, emit) {
      const done = Promise.withResolvers();
      const record = { target, protocol, emit, active: ++active, stop: false };
      sources.push(record);
      record.drop = () => done.resolve();
      done.promise.then(() => --active);
      return {
        closed: done.promise,
        stop() { record.stop = true; setTimeout(record.drop, 5); },
      };
    },
  });
  t.after(() => pool.close());
  return { pool, sources };
}
async function waitFor(condition) {
  const limit = Date.now() + 1000;
  while (!condition()) {
    if (Date.now() > limit) throw new Error('Condition timed out');
    await delay(2);
  }
}

test('concurrent and sequential liveview callers share one slot until idle, including fresh requests', async t => {
  const { pool, sources } = fixture(t, { idleMs: 50 });
  const first = Promise.all(Array.from({ length: 80 }, () => pool.capture(printer)));
  await waitFor(() => sources.length === 1);
  sources[0].emit(jpeg(1));
  assert.ok((await first).every(frame => frame.jpeg.equals(jpeg(1))));
  assert.deepEqual((await pool.capture(printer)).jpeg, jpeg(1));
  const followup = Promise.all([pool.capture(printer, true), pool.capture(printer, true)]);
  sources[0].emit(jpeg(2));
  assert.ok((await followup).every(frame => frame.jpeg.equals(jpeg(2))));
  sources[0].emit(jpeg(3));
  assert.deepEqual((await pool.capture(printer)).jpeg, jpeg(3));
  await waitFor(() => sources[0].stop);
  assert.equal(sources.length, 1);
  const next = pool.capture(printer);
  await waitFor(() => sources.length === 2);
  assert.equal(sources[1].active, 1);
  sources[1].emit(jpeg(4));
  assert.deepEqual((await next).jpeg, jpeg(4));
});

test('credentials never share a cached frame or open a second socket during teardown', async t => {
  const { pool, sources } = fixture(t);
  const first = pool.capture(printer);
  await waitFor(() => sources.length);
  sources[0].emit(jpeg(7));
  await first;
  const next = pool.capture({ ...printer, accessCode: 'test2345' });
  assert.ok(sources[0].stop);
  assert.equal(sources.length, 1);
  await waitFor(() => sources.length === 2);
  assert.equal(sources[1].active, 1);
  sources[1].emit(jpeg(8));
  assert.deepEqual((await next).jpeg, jpeg(8));
  await pool.close();
  assert.ok(sources[1].stop);
});

test('an address stays reserved until the previous stream has closed after a move', async t => {
  const { pool, sources } = fixture(t);
  const first = pool.capture(printer);
  await waitFor(() => sources.length);
  sources[0].emit(jpeg(1));
  await first;
  const other = { ...printer, serial: 'OTHER' };
  const moved = pool.capture({ ...printer, ip: '192.0.2.2' });
  assert.throws(() => pool.capture(other), /already in use/);
  await waitFor(() => sources.length === 2);
  assert.equal(sources[1].active, 1);
  sources[1].emit(jpeg(2));
  await moved;
  const newPrinter = pool.capture(other);
  await waitFor(() => sources.length === 3);
  sources[2].emit(jpeg(3));
  assert.deepEqual((await newPrinter).jpeg, jpeg(3));
  await Promise.all([pool.release(other.serial), pool.release(other.serial)]);
  assert.ok(sources[2].stop);
  assert.ok(!sources[1].stop);
});

test('a lost stream is retried once, never returns stale data, and does not restart without a caller', async t => {
  const { pool, sources } = fixture(t, { maxAgeMs: 1 });
  const first = pool.capture(printer);
  await waitFor(() => sources.length);
  sources[0].emit(jpeg(1));
  await first;
  await delay(5);
  const next = pool.capture(printer);
  sources[0].drop();
  await waitFor(() => sources.length === 2);
  assert.equal(sources[1].active, 1);
  sources[1].emit(jpeg(2));
  assert.deepEqual((await next).jpeg, jpeg(2));
  sources[1].drop();
  await delay(20);
  assert.equal(sources.length, 2);
});

test('stalled cameras have bounded timeouts, with no overlap or leaked access code', async t => {
  const { pool, sources } = fixture(t, { timeoutMs: 20 });
  await assert.rejects(pool.capture({ ...printer, model: '' }), err => {
    assert.match(err.message, /timed out/);
    assert.ok(!err.message.includes(printer.accessCode));
    return true;
  });
  assert.deepEqual(sources.map(s => s.protocol), ['jpeg', 'rtsps']);
  assert.ok(sources.every(s => s.active === 1 && s.stop));
});

test('different physical printers have independent streams and closing rejects waiters', async t => {
  const { pool, sources } = fixture(t);
  const pending = Promise.allSettled([pool.capture(printer), pool.capture({ ...printer, serial: 'TWO', ip: '192.0.2.2', model: 'X2D' })]);
  await waitFor(() => sources.length === 2);
  assert.deepEqual(sources.map(s => s.protocol), ['jpeg', 'rtsps']);
  await pool.close();
  assert.ok((await pending).every(p => p.status === 'rejected'));
});

test('frame decoders handle arbitrary boundaries, multiple frames and malformed lengths', () => {
  for (const framed of [false, true]) {
    const bytes = Buffer.concat([1, 2, 3].map(n => {
      if (!framed) return jpeg(n);
      const header = Buffer.alloc(16);
      header.writeUInt32LE(jpeg(n).length);
      return Buffer.concat([header, jpeg(n)]);
    }));
    for (let step = 1; step <= bytes.length; step++) {
      const frames = [];
      const parse = frameParser(framed, frame => frames.push(frame));
      for (let i = 0; i < bytes.length; i += step) parse(bytes.subarray(i, i + step));
      assert.deepEqual(frames, [1, 2, 3].map(jpeg));
    }
  }
  assert.throws(() => frameParser(true, () => {})(Buffer.alloc(16, 255)), /frame size/);
  assert.throws(() => frameParser(false, () => {})(Buffer.concat([jpeg(1).subarray(0, 3), Buffer.alloc(9 * 1024 * 1024)])), /limit/);
});

test('model names and device codes select the right camera, with only the stream path from MQTT', () => {
  for (const model of ['Bambu Lab X2D', 'N6', 'P2S', 'H2D', 'O1D', 'X1C', 'BL-P001']) {
    assert.deepEqual(cameraProtocols({ model }), ['rtsps']);
  }
  for (const model of ['P1S', 'A1 Mini', 'C12', 'N1', 'N2S']) assert.deepEqual(cameraProtocols({ model }), ['jpeg']);
  assert.equal(streamPath('rtsps://example.invalid:9000/streaming/live/2?secret=secret'), '/streaming/live/2');
  assert.equal(streamPath("rtsp://foo/streaming/live/3'\nfile /config/oauth.json"), '/streaming/live/1');
});

test('a successful retry resets the failure counter and keeps the detected protocol for later reconnects', async t => {
  const { pool, sources } = fixture(t, { maxAgeMs: 0 });
  const target = { ...printer, model: undefined };
  let request = pool.capture(target);
  await waitFor(() => sources.length === 1);
  sources[0].drop();
  for (let n = 1; n <= 4; ++n) {
    await waitFor(() => sources.length === n + 1);
    const source = sources[n];
    assert.equal(source.protocol, 'rtsps');
    assert.equal(source.active, 1);
    source.emit(jpeg(n));
    assert.deepEqual((await request).jpeg, jpeg(n));
    if (n < 4) {
      request = pool.capture(target);
      source.drop();
    }
  }
});

test('large fragmented frames remain intact while the next frame arrives', () => {
  const big = Buffer.concat([Buffer.from([255, 216]), Buffer.alloc(3_000_000, 5), Buffer.from([255, 217])]);
  for (const framed of [true, false]) {
    const frames = [];
    const parse = frameParser(framed, value => frames.push(value));
    for (const bytes of [big, jpeg(7)]) {
      if (framed) {
        const header = Buffer.alloc(16);
        header.writeUInt32LE(bytes.length);
        parse(header);
      }
      for (let i = 0; i < bytes.length; i += 4093) parse(bytes.subarray(i, i + 4093));
    }
    assert.deepEqual(frames, [big, jpeg(7)]);
  }
});

test('RTSP proxy rewrites only request targets and preserves fragmented RTCP, headers and body', async () => {
  const body = 'rtsp://127.0.0.1:123/live';
  const header = ' RTSP/1.0\r\nAuthorization: Digest uri="' + body + '"\r\nContent-Length: ' + body.length + '\r\n\r\n';
  const rtcp = Buffer.from([36, 1, 0, 7, 0, 255, 36, 13, 10, 13, 10]);
  const input = url => Buffer.concat([Buffer.from('OPTIONS ' + url + header + body), rtcp,
    Buffer.from('GET_PARAMETER ' + url + ' RTSP/1.0\r\nCSeq: 2\r\n\r\n')]);
  for (const step of [1, 8, 125, 1024]) {
    const stream = printerRequests('192.0.2.1', 322);
    const output = [];
    stream.on('data', bytes => output.push(bytes));
    const bytes = input(body);
    for (let pos = 0; pos < bytes.length; pos += step) stream.write(bytes.subarray(pos, pos + step));
    stream.end();
    await once(stream, 'end');
    assert.deepEqual(Buffer.concat(output), input('rtsps://192.0.2.1:322/live'));
  }
});

test('a cached reader cannot trigger idle shutdown while another client waits for a fresh frame', async t => {
  const { pool, sources } = fixture(t, { idleMs: 30, timeoutMs: 1000 });
  const first = pool.capture(printer);
  await waitFor(() => sources.length === 1);
  sources[0].emit(jpeg(1));
  await first;
  const fresh = Promise.allSettled([pool.capture(printer, true)]);
  assert.deepEqual((await pool.capture(printer)).jpeg, jpeg(1));
  await delay(60);
  assert.equal(sources[0].stop, false);
  sources[0].emit(jpeg(2));
  assert.deepEqual((await fresh)[0].value.jpeg, jpeg(2));
  await waitFor(() => sources[0].stop);
});
