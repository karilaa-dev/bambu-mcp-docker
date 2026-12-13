import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { connect } from 'node:tls';
import { Transform } from 'node:stream';
import { printerTLS } from './tls.mjs';
import { UserError } from '../errors.mjs';

export function streamPath(reportedUrl) {
  const url = typeof reportedUrl === 'string' && URL.parse(reportedUrl);
  // The report cannot choose a destination, specify credentials or inject
  // extra FFmpeg options. Only a numeric stream ID is used.
  return url && /^\/streaming\/live\/\d+$/.test(url.pathname) ? url.pathname : '/streaming/live/1';
}

// FFmpeg sees an ordinary loopback RTSP socket. The X2D redirects even
// OPTIONS if the request line does not specify the secure printer URL.
// Rewrite only request targets. Authentication headers, bodies and
// interleaved binary RTCP packets must pass through byte for byte.
export function printerRequests(ip, port) {
  let pending = Buffer.alloc(0);
  const invalid = () => new UserError('Invalid request from the camera decoder.');
  return new Transform({
    transform(chunk, _, done) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length) {
        if (pending[0] === 36) {
          if (pending.length < 4) break;
          const size = 4 + pending.readUInt16BE(2);
          if (pending.length < size) break;
          this.push(pending.subarray(0, size));
          pending = pending.subarray(size);
          continue;
        }
        const end = pending.indexOf('\r\n\r\n');
        if (end < 0 && pending.length < 65536) break;
        if (end < 0 || end > 65536) return done(invalid());
        const headers = pending.toString('latin1', 0, end + 4);
        const bytes = Number(headers.match(/\r\nContent-Length:\s*(\d+)/i)?.[1] ?? 0);
        if (bytes > 65536) return done(invalid());
        const size = end + 4 + bytes;
        if (pending.length < size) break;
        const rewritten = headers.replace(/^([A-Z_]+) rtsp:\/\/127\.0\.0\.1:\d+\//, `$1 rtsps://${ip}:${port}/`);
        this.push(Buffer.from(rewritten, 'latin1'));
        if (bytes) this.push(pending.subarray(end + 4, size));
        pending = pending.subarray(size);
      }
      done();
    },
  });
}

function decoder(port, { accessCode, reportedUrl }) {
  // A one-entry concat input keeps the code out of argv, ps and Docker logs.
  const url = `rtsp://bblp:${encodeURIComponent(accessCode)}@127.0.0.1:${port}${streamPath(reportedUrl)}`;
  const input = [
    'ffconcat version 1.0', `file '${url}'`, 'option rtsp_transport tcp', 'option allowed_media_types video',
    'option timeout 10000000', 'option analyzeduration 1000000', 'option probesize 1000000',
  ].join('\n');
  const child = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'concat', '-safe', '0', '-protocol_whitelist', 'pipe,tcp,rtp,rtsp',
    '-analyzeduration', '1000000', '-probesize', '1000000', '-threads', '2', '-i', 'pipe:0',
    '-an', '-sn', '-dn', '-vf', 'fps=2', '-threads', '2', '-vcodec', 'mjpeg', '-q:v', '4',
    '-f', 'image2pipe', '-flush_packets', '1', 'pipe:1',
  ], { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH } });
  child.stdin.end(input + '\n');
  return child;
}

// The printer certificate names the serial, while we connect by IPv4.
// Terminate TLS here so MQTT, FTPS and both cameras check the same identity.
// FFmpeg uses one short-lived loopback listener to negotiate RTSP, including
// digest auth and interleaved RTP, over the already verified TLS connection.
export function rtspStream(target, parse) {
  const { ip, serial, ca, port = 322 } = target;
  const camera = connect({ host: ip, port, ...printerTLS(serial, ca) });
  const done = Promise.withResolvers();
  let child, relay, local, killTimer, failure;
  let cameraClosed = false, stopping = false;

  function finish() {
    if (cameraClosed && !child && !relay) done.resolve(failure);
  }
  function stop(err) {
    failure ??= err;
    if (stopping) return;
    stopping = true;
    if (relay?.listening) relay.close();
    if (child) {
      // Leave the channel available for RTSP TEARDOWN until FFmpeg exits.
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child?.kill('SIGKILL'), 1500).unref();
    } else {
      local?.destroy();
      camera.destroy();
    }
  }
  camera.once('error', err => { failure ??= err; });
  camera.once('close', () => {
    cameraClosed = true;
    local?.destroy();
    stop();
    finish();
  });
  camera.once('secureConnect', () => {
    if (stopping) return;
    relay = createServer(socket => {
      if (stopping || local) return socket.destroy();
      local = socket;
      relay.close();
      socket.on('error', () => stop());
      socket.once('close', () => camera.end());
      const requests = printerRequests(ip, port);
      requests.on('error', stop);
      socket.pipe(requests).pipe(camera).pipe(socket);
    });
    relay.once('close', () => { relay = undefined; finish(); });
    relay.once('error', () => {
      relay = undefined;
      stop(new UserError('Cannot connect the local camera decoder.'));
      finish();
    });
    relay.listen(0, '127.0.0.1', () => {
      if (stopping) return relay.close();
      try {
        child = decoder(relay.address().port, target);
      } catch {
        return stop(new UserError('Could not start the FFmpeg camera decoder.'));
      }
      child.on('error', () => stop(new UserError('Could not start the FFmpeg camera decoder.')));
      child.stdin.on('error', () => stop());
      child.stdout.on('error', () => stop());
      child.stdout.on('data', chunk => {
        try { parse(chunk); } catch (err) { stop(err); }
      });
      child.once('close', code => {
        clearTimeout(killTimer);
        child = undefined;
        failure ??= new UserError(`RTSPS camera decoder closed${code == null ? '' : ' (exit ' + code + ')'}.`);
        if (relay?.listening) relay.close();
        local?.destroy();
        camera.destroy();
        finish();
      });
    });
  });
  return { closed: done.promise, stop };
}
