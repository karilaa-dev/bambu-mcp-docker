import { rtspStream } from './rtsp.mjs';
export { streamPath } from './rtsp.mjs';
import { connect } from 'node:tls';
import { printerTLS } from './tls.mjs';
import { UserError } from '../errors.mjs';

const maxFrameBytes = 8 * 1024 * 1024;
const soi = Buffer.from([0xff, 0xd8]);
const eoi = Buffer.from([0xff, 0xd9]);

// A1/P1 use a 16-byte little-endian header before each JPEG. FFmpeg
// outputs concatenated JPEGs without the printer's headers. Neither a TCP
// packet nor a stdout chunk is necessarily a complete frame.
export function frameParser(framed, emit) {
  // Keep a bounded growing scratch buffer. A fragmented multi-megabyte
  // frame must not cause a full buffer copy for every TLS record.
  const maximum = maxFrameBytes + (framed ? 16 : 0);
  let buffer = Buffer.allocUnsafe(65536), length = 0, scan = 0;
  return chunk => {
    let offset = 0;
    while (offset < chunk.length) {
      if (length === buffer.length) {
        if (length === maximum) throw new UserError('Camera frame exceeds the size limit.');
        const grown = Buffer.allocUnsafe(Math.min(maximum, length * 2));
        buffer.copy(grown);
        buffer = grown;
      }
      const copied = chunk.copy(buffer, length, offset);
      offset += copied;
      length += copied;
      const data = buffer.subarray(0, length);
      let consumed = 0;
      while (consumed < length) {
        let start, end;
        if (framed) {
          if (length - consumed < 16) break;
          const size = data.readUInt32LE(consumed);
          if (size < 4 || size > maxFrameBytes) throw new UserError('Invalid camera frame size.');
          start = consumed + 16;
          end = start + size;
          if (end > length) break;
        } else {
          start = data.indexOf(soi, consumed);
          if (start < 0) {
            consumed = length - (data.at(-1) === 255 ? 1 : 0);
            break;
          }
          const marker = data.indexOf(eoi, Math.max(scan, start + 2));
          if (marker < 0) {
            consumed = start;
            scan = length - 1 - start;
            break;
          }
          end = marker + 2;
          scan = 0;
        }
        if (!data.subarray(start, start + 2).equals(soi) || !data.subarray(end - 2, end).equals(eoi)) {
          throw new UserError('Invalid camera JPEG.');
        }
        emit(Buffer.from(data.subarray(start, end)));
        consumed = end;
      }
      if (consumed) {
        buffer.copyWithin(0, consumed, length);
        length -= consumed;
      }
    }
  };
}

function jpegStream(target, emit) {
  const { ip, serial, accessCode, ca, port = 6000 } = target;
  const socket = connect({ host: ip, port, ...printerTLS(serial, ca) });
  const done = Promise.withResolvers();
  const parse = frameParser(true, emit);
  let failure;
  socket.once('secureConnect', () => {
    const packet = Buffer.alloc(80);
    packet.writeUInt32LE(64, 0);
    packet.writeUInt32LE(0x3000, 4);
    packet.write('bblp', 16, 'ascii');
    packet.write(accessCode, 48, 'ascii');
    socket.write(packet);
  });
  socket.on('data', chunk => {
    try { parse(chunk); } catch (err) { socket.destroy(err); }
  });
  socket.on('error', err => { failure = err; });
  socket.on('close', () => done.resolve(failure));
  return { closed: done.promise, stop: () => socket.destroy() };
}

export function cameraProtocols({ model, reportedUrl }) {
  const name = String(model ?? '').toUpperCase().replace(/^BAMBU LAB/, '').replace(/[\s_]/g, '');
  if (/^rtsps?:\/\//i.test(reportedUrl) || /^(X[12]|H[23]|P[23]|BL-P00[12]|C13|O1|N6|N7)/.test(name)) return ['rtsps'];
  if (/^(A[12]|P1|C1[12]|N1$|N2S)/.test(name)) return ['jpeg'];
  return ['jpeg', 'rtsps'];
}

export function openCamera(target, protocol, emit) {
  return protocol === 'jpeg' ? jpegStream(target, emit) : rtspStream(target, frameParser(false, emit));
}
