import { Client, enterPassiveModeIPv6 } from 'basic-ftp';
import { connectForPassiveTransfer, parsePasvResponse } from 'basic-ftp/dist/transfer.js';
import { printerTLS } from './tls.mjs';
import { UserError } from '../errors.mjs';

// Some printer firmware advertises 0.0.0.0 or an unreachable internal
// address. Use only the port from PASV, always connecting to the same
// verified peer. basic-ftp resumes the control channel TLS session here.
async function passive(ftp) {
  let response;
  try { response = await ftp.request('PASV'); }
  catch (err) {
    if ([500, 502, 504].includes(err.code)) return enterPassiveModeIPv6(ftp);
    throw err;
  }
  const { port } = parsePasvResponse(response.message);
  if (!port || !ftp.socket.remoteAddress) throw new UserError('Printer did not supply a passive data port.');
  await connectForPassiveTransfer(ftp.socket.remoteAddress, port, ftp);
  return response;
}

class PrinterFtp extends Client {
  async useDefaultSettings() {
    await this.send('PBSZ 0');
    await this.send('PROT P');
    await this.send('TYPE I');
    // Several printers treat -a as a literal path and return an empty list.
    this.availableListCommands = ['LIST'];
    this.prepareTransfer = passive;
  }
}

// Embedded FTP servers may accept a second login but then fail one or
// both data transfers. Keep the queue independent for each physical device.
const queues = new Map();
export async function withFtpClient(target, operation) {
  const { ip, accessCode, serial, port = 990, ca } = target;
  const previous = queues.get(serial);
  const slot = Promise.withResolvers();
  queues.set(serial, slot.promise);
  await previous;
  const client = new PrinterFtp(12_000, { maxListingBytes: 8 * 1024 * 1024 });
  try {
    await client.access({
      host: ip, port, user: 'bblp', password: accessCode, secure: 'implicit',
      secureOptions: printerTLS(serial, ca),
    });
    // SD writes can take much longer to flush than the TLS handshake.
    client.ftp.timeout = 60_000;
    return await operation(client);
  } finally {
    client.close();
    if (queues.get(serial) === slot.promise) queues.delete(serial);
    slot.resolve();
  }
}
