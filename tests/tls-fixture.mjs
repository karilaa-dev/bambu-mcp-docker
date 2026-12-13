import { readFileSync } from 'node:fs';
import { createServer } from 'node:tls';
import { once } from 'node:events';

export const cert = readFileSync('/fixtures/cert.pem');
export const leaf = readFileSync('/fixtures/leaf.pem');
const chain = Buffer.concat([leaf, readFileSync('/fixtures/issuer.pem')]);
export const key = readFileSync('/fixtures/key.pem');
export const target = { ip: '127.0.0.1', accessCode: 'test1234', serial: 'FIXTURE', ca: cert };

export async function tlsServer(t, handle, options, listenPort = 0) {
  const server = createServer({ cert: chain, key, ...options }, socket => {
    socket.on('error', () => {});
    handle(socket);
  });
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(listenPort, target.ip);
  await once(server, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return server.address().port;
}
