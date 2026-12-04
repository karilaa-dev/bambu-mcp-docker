import { spawn } from 'node:child_process';
import { captureFrame as capturePort6000 } from './dist/camera-client.js';

const JPEG_START = Buffer.from([0xff, 0xd8, 0xff]);
const JPEG_END = Buffer.from([0xff, 0xd9]);
const RTSPS_MODELS = /^(X1|X2|H2|H3|P2|P3)/i;
const PORT6000_MODELS = /^(A1|A2|P1)/i;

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

export function captureRtspFrame(ip, accessCode, { reportedUrl, timeoutMs = 15000, ffmpegBin = 'ffmpeg' } = {}) {
  const url = buildRtspUrl(ip, accessCode, reportedUrl);
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-rtsp_transport', 'tcp',
      '-use_wallclock_as_timestamps', '1',
      '-timeout', String(timeoutMs * 1000),
      '-i', url,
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
    const done = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(data);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(new Error(`RTSPS camera capture timed out after ${timeoutMs}ms. Verify "LAN Mode Liveview" is enabled on the printer and TCP 322 is reachable.`));
    }, timeoutMs);
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('error', err => done(new Error(`Could not start camera decoder: ${err.message}`)));
    child.on('close', code => {
      const buf = Buffer.concat(chunks);
      const start = buf.indexOf(JPEG_START);
      const end = start >= 0 ? buf.lastIndexOf(JPEG_END) : -1;
      if (code === 0 && start >= 0 && end > start) {
        return done(null, buf.subarray(start, end + 2));
      }
      const safeErr = stderr
        .replaceAll(encodeURIComponent(accessCode), '[redacted]')
        .replaceAll(accessCode, '[redacted]')
        .trim();
      const hint = reportedUrl === 'disable'
        ? ' Enable "LAN Mode Liveview" in the printer settings.'
        : ' Verify "LAN Mode Liveview" is enabled on the printer, the Access code is correct, and TCP 322 is reachable.';
      done(new Error(`RTSPS camera capture failed${safeErr ? `: ${safeErr}` : ''}.${hint}`));
    });
  });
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
