import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { checkServerIdentity, connect } from 'node:tls';

let printerCA;
const intermediates = new Map();
function trustRoots() {
  if (!printerCA) {
    const bundled = readFileSync(new URL('../../printer-ca.pem', import.meta.url));
    printerCA = process.env.BAMBU_PRINTER_CA ? [bundled, readFileSync(process.env.BAMBU_PRINTER_CA)] : bundled;
  }
  return printerCA;
}
export function printerTLS(serial, ca) {
  const roots = ca ?? trustRoots();
  const known = intermediates.get(serial);
  return {
    ca: known?.roots === roots ? [roots, known.pem].flat() : roots,
    servername: serial,
    rejectUnauthorized: true,
    checkServerIdentity(_host, certificate) {
      const error = checkServerIdentity(serial, certificate);
      if (error) return error;
      // The X2D supplies its device intermediate over MQTT and FTPS, but
      // sends only the leaf on RTSPS. Retain the issuer only from a chain
      // Node has already validated against our roots and this serial.
      const issuer = certificate.issuerCertificate;
      if (issuer?.raw && issuer !== certificate && issuer !== issuer.issuerCertificate) {
        const cert = new X509Certificate(issuer.raw);
        if (cert.ca) {
          if (intermediates.size >= 128) intermediates.delete(intermediates.keys().next().value);
          intermediates.set(serial, { roots, pem: cert.toString() });
        }
      }
    },
  };
}

// Camera-only configurations may have no broker connection to provide the
// issuer. A TLS handshake is sufficient, without sending login credentials.
export async function loadPrinterIssuer({ ip, serial, ca }) {
  const roots = ca ?? trustRoots();
  for (const port of [8883, 990]) {
    if (intermediates.get(serial)?.roots === roots) return true;
    await new Promise(resolve => {
      const socket = connect({ host: ip, port, ...printerTLS(serial, ca) });
      socket.setTimeout(2000, () => socket.destroy());
      socket.once('secureConnect', () => socket.destroy());
      socket.once('error', () => socket.destroy());
      socket.once('close', resolve);
    });
  }
  return intermediates.get(serial)?.roots === roots;
}
