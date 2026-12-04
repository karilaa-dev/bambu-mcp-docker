import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { captureFrame as capturePort6000 } from './dist/camera-client.js';

const JPEG_START = Buffer.from([0xff, 0xd8, 0xff]);
const JPEG_END = Buffer.from([0xff, 0xd9]);
const RTSPS_MODELS = /^(X1|X2|H2|H3|P2|P3)/i;
const PORT6000_MODELS = /^(A1|A2|P1)/i;
const COOLDOWN_MS = 500;

const inFlight = new Map();
const lastEndedAt = new Map();

function redact(text, accessCode) {
  if (!text) return '';
  let out = text;
  if (accessCode) {
    out = out.replaceAll(encodeURIComponent(accessCode), '[redacted]').replaceAll(accessCode, '[redacted]');
  }
  return out.trim();
}

export function buildRtspUrl(ip, accessCode, reportedUrl) {
  let scheme = 'rtsps';
  let port = 322;
  let path = '/streaming/live/1';
  if (typeof reportedUrl === 'string' && /^rtsps?:\/\//i.test(reportedUrl)) {
    try {
      const parsed = new URL(reportedUrl);
      scheme = parsed.protocol.slice(0, -1).toLowerCase();
      port = parsed.port ? Number(parsed.port) : (scheme === 'rtsps' ? 322 : 554);
      if (parsed.pathname && parsed.pathname !== '/') path = parsed.pathname + parsed.search;
    } catch {}
  }
  return `${scheme}://bblp:${encodeURIComponent(accessCode)}@${ip}:${port}${path}`;
}

function runRtspCapture(ip, accessCode, { reportedUrl, timeoutMs = 20000, ffmpegBin = 'ffmpeg' } = {}) {
  const url = buildRtspUrl(ip, accessCode, reportedUrl);
  const ioTimeoutUs = Math.min(Math.max(timeoutMs - 2000, 1000), 10000) * 1000;
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner',
      '-loglevel', 'warning',
      '-rtsp_transport', 'tcp',
      '-allowed_media_types', 'video',
      '-use_wallclock_as_timestamps', '1',
      '-analyzeduration', '1500000',
      '-probesize', '1000000',
      '-timeout', String(ioTimeoutUs),
      '-i', url,
      '-an', '-sn', '-dn',
      '-frames:v', '1',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-q:v', '4',
      'pipe:1',
    ];
    const child = spawn(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let killTimer;

    const done = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      lastEndedAt.set(ip, Date.now());
      if (err) reject(err);
      else resolve(data);
    };

    const formatDetail = (code, signal) => {
      const safeErr = redact(stderr, accessCode);
      const parts = [];
      if (code != null) parts.push(`exit ${code}`);
      else if (signal) parts.push(`signal ${signal}`);
      if (safeErr) parts.push(safeErr.slice(-500));
      return parts.length ? ` (${parts.join('; ')})` : '';
    };

    const timer = setTimeout(() => {
      timedOut = true;
      // Send SIGTERM first so FFmpeg can send RTSP TEARDOWN and release the printer's session slot.
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        const msg = `RTSPS camera capture timed out after ${timeoutMs}ms${formatDetail(null, 'SIGKILL')}. Check that no other liveview stream is holding the printer's RTSP slot, "LAN Only Liveview" is enabled, and TCP 322 is reachable.`;
        console.error(msg);
        done(new Error(msg));
      }, 1500);
    }, timeoutMs);

    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => {
      if (stderr.length < 8192) stderr += chunk.toString('utf8');
    });
    child.on('error', err => done(new Error(`Could not start camera decoder: ${err.message}`)));
    child.on('close', (code, signal) => {
      const buf = Buffer.concat(chunks);
      const start = buf.indexOf(JPEG_START);
      const end = start >= 0 ? buf.lastIndexOf(JPEG_END) : -1;
      if (!timedOut && code === 0 && start >= 0 && end > start) {
        return done(null, buf.subarray(start, end + 2));
      }
      const detail = formatDetail(code, signal);
      const hint = reportedUrl === 'disable'
        ? ' Enable "LAN Only Liveview" in the printer settings.'
        : ' Verify "LAN Only Liveview" is enabled on the printer, the Access code is correct, no other liveview stream is saturating port 322, and TCP 322 is reachable.';
      const msg = timedOut
        ? `RTSPS camera capture timed out after ${timeoutMs}ms${detail}.${hint}`
        : `RTSPS camera capture failed${detail}.${hint}`;
      console.error(msg);
      done(new Error(msg));
    });
  });
}

export function captureRtspFrame(ip, accessCode, opts = {}) {
  const existing = inFlight.get(ip);
  if (existing) return existing;
  let run;
  run = (async () => {
    try {
      const cooldown = opts.cooldownMs ?? COOLDOWN_MS;
      const elapsed = Date.now() - (lastEndedAt.get(ip) ?? 0);
      if (cooldown > 0 && elapsed < cooldown) await delay(cooldown - elapsed);
      return await runRtspCapture(ip, accessCode, opts);
    } finally {
      if (inFlight.get(ip) === run) inFlight.delete(ip);
    }
  })();
  inFlight.set(ip, run);
  return run;
}

export async function captureCameraFrame(ip, accessCode, { model = '', reportedUrl } = {}) {
  const hasRtspUrl = typeof reportedUrl === 'string' && /^rtsps?:\/\//i.test(reportedUrl);
  const preferRtsp = hasRtspUrl || RTSPS_MODELS.test(model.trim());
  const preferPort6000 = !hasRtspUrl && PORT6000_MODELS.test(model.trim());
  if (preferRtsp) return captureRtspFrame(ip, accessCode, { reportedUrl });
  if (preferPort6000) return capturePort6000(ip, accessCode);
  try {
    return await capturePort6000(ip, accessCode);
  } catch (port6000Err) {
    try {
      return await captureRtspFrame(ip, accessCode, { reportedUrl });
    } catch (rtspErr) {
      throw new Error(`Camera capture failed over port 6000 (${port6000Err.message}) and RTSPS port 322 (${rtspErr.message})`);
    }
  }
}
