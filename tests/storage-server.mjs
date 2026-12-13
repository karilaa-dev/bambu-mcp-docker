import assert from 'node:assert/strict';
import { target, tlsServer } from './tls-fixture.mjs';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';

export async function storage(t, listenPort) {
  const files = new Map();
  const commands = [];
  const options = { maxVersion: 'TLSv1.2', ticketKeys: randomBytes(48) };
  let ready;
  const dataPort = await tlsServer(t, data => {
    assert.equal(data.isSessionReused(), true, 'FTPS data must resume the TLS session');
    ready.resolve(data);
  }, options);
  const port = await tlsServer(t, socket => {
    let buffer = '', from;
    const reply = text => socket.write(text + '\r\n');
    socket.setEncoding('utf8');
    socket.on('data', async bytes => {
      buffer += bytes;
      while (buffer.includes('\r\n')) {
        const [line] = buffer.split('\r\n');
        buffer = buffer.slice(line.length + 2);
        const [command, ...args] = line.split(' ');
        const file = args.join(' ');
        commands.push(command);
        switch (command) {
          case 'OPTS': reply('500 Unsupported'); break;
          case 'USER': assert.equal(file, 'bblp'); reply('331 Password required'); break;
          case 'PASS': reply(file === target.accessCode ? '230 Welcome' : '530 Access denied'); break;
          case 'PBSZ': case 'PROT': case 'TYPE': reply('200 OK'); break;
          case 'PASV':
            ready = Promise.withResolvers();
            reply(`227 Passive Mode (0,0,0,0,${dataPort >> 8},${dataPort & 255})`);
            break;
          case 'LIST': {
            assert.equal(file, '/');
            reply('150 Directory');
            const stream = await ready.promise;
            const listing = [...files].map(([name, data]) => `-rw-r--r-- 1 0 0 ${data.length} May 30 12:45 ${name.slice(1)}\r\n`).join('');
            stream.end(listing);
            reply('226 Listed');
            break;
          }
          case 'STOR': {
            if (file === '/denied.gcode') {
              files.set(file, Buffer.from('another client'));
              reply('550 Upload denied');
              (await ready.promise).destroy();
              break;
            }
            reply('150 Transferring');
            const stream = await ready.promise;
            const chunks = [];
            stream.on('data', chunk => chunks.push(chunk));
            await once(stream, 'end');
            const content = Buffer.concat(chunks);
            files.set(file, file === '/truncated.gcode' ? content.subarray(1) : content);
            stream.end();
            reply('226 Saved');
            break;
          }
          case 'RETR': {
            reply('150 Sending');
            const stream = await ready.promise;
            const content = files.get(file);
            stream.end(file === '/short.gcode' ? content.subarray(1) : content);
            reply('226 Sent');
            break;
          }
          case 'SIZE': reply(files.has(file) ? '213 ' + files.get(file).length : '550 Missing'); break;
          case 'DELE': files.delete(file); reply('250 Deleted'); break;
          case 'RNFR': from = file; reply('350 Ready'); break;
          case 'RNTO':
            if (file === '/readonly.gcode') { reply('550 Cannot replace'); break; }
            files.set(file, files.get(from)); files.delete(from); reply('250 Renamed'); break;
          case 'MKD': reply('257 Created'); break;
          case 'RMD': reply('250 Removed'); break;
          case 'QUIT': socket.end('221 Goodbye\r\n'); break;
          default: assert.fail(`Unexpected FTPS command ${command}`);
        }
      }
    });
    reply('220 Test printer');
  }, options, listenPort);
  return { files, commands, printer: { ...target, port } };
}
