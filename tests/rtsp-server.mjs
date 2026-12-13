import assert from 'node:assert/strict';
import { target, tlsServer } from './tls-fixture.mjs';

// A single 32x32 green H.264 keyframe generated for this test. Repeat it
// over interleaved RTP/TCP so the packaged FFmpeg must actually decode it.
const nals = ['6742c00adc96c0440000030004000003002a3c489e', '68ce0f2c80', '65888404bc4628000a8bc7000127b8e0002667275d78']
  .map(hex => Buffer.from(hex, 'hex'));
const sdp = [
  'v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=Printer', 'c=IN IP4 127.0.0.1', 't=0 0',
  'a=control:*', 'm=video 0 RTP/AVP 96', 'a=rtpmap:96 H264/90000',
  `a=fmtp:96 packetization-mode=1;sprop-parameter-sets=${nals[0].toString('base64')},${nals[1].toString('base64')}`,
  'a=control:track1', '',
].join('\r\n');

export async function rtspCamera(t, listenPort, options = {}) {
  let opens = 0, plays = 0, closes = 0, teardowns = 0;
  const { stream = 2, ...tlsOptions } = options;
  const port = await tlsServer(t, socket => {
    opens++;
    let sequence = 0, timestamp = 0, timer;
    function sendVideo() {
      for (const nal of nals) {
        const header = Buffer.alloc(16);
        header[0] = 36; // interleaved channel 0
        header.writeUInt16BE(nal.length + 12, 2);
        header[4] = 128;
        header[5] = 96 | (nal === nals[2] ? 128 : 0);
        header.writeUInt16BE(sequence++ & 65535, 6);
        header.writeUInt32BE(timestamp, 8);
        header.writeUInt32BE(17, 12);
        socket.write(Buffer.concat([header, nal]));
      }
      timestamp += 18000;
    }
    socket.on('close', () => { clearInterval(timer); closes++; });
    let input = Buffer.alloc(0);
    socket.on('data', bytes => {
      input = Buffer.concat([input, bytes]);
      while (input.length) {
        if (input[0] === 36) {
          if (input.length < 4 || input.length < input.readUInt16BE(2) + 4) return;
          input = input.subarray(input.readUInt16BE(2) + 4);
          continue;
        }
        const end = input.indexOf('\r\n\r\n');
        if (end < 0) return;
        const request = input.subarray(0, end).toString();
        input = input.subarray(end + 4);
        const method = request.split(' ')[0];
        assert.ok(request.startsWith(method + ' rtsps://' + target.ip + ':' + port + '/'), 'X2D requires the secure printer URL');
        const cseq = request.match(/CSeq: (\d+)/i)?.[1];
        const reply = (fields, body = '', status = '200 OK') => {
          socket.write([`RTSP/1.0 ${status}`, `CSeq: ${cseq}`, ...fields, `Content-Length: ${body.length}`, '', body].join('\r\n'));
        };
        if (!request.includes('Authorization: Basic ' + Buffer.from('bblp:' + target.accessCode).toString('base64'))) {
          reply(['WWW-Authenticate: Basic realm="printer"'], '', '401 Unauthorized');
        } else if (method === 'OPTIONS') {
          reply(['Public: OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN']);
        } else if (method === 'DESCRIBE') {
          assert.ok(request.includes('/streaming/live/' + stream));
          reply(['Content-Type: application/sdp'], sdp);
        } else if (method === 'SETUP') {
          reply(['Transport: RTP/AVP/TCP;unicast;interleaved=0-1', 'Session: 555']);
        } else {
          reply(['Session: 555']);
          if (method === 'TEARDOWN') teardowns++;
          if (method === 'PLAY') {
            plays++;
            timer = setInterval(sendVideo, 60);
          }
        }
      }
    });
  }, tlsOptions, listenPort);
  return { port, counts: () => ({ opens, plays, closes, teardowns }) };
}
