import { isIPv4 } from 'node:net';
import { readFileSync } from 'node:fs';
import { setCamera } from './dist/camera-store.js';

const [serial, ip] = process.argv.slice(2);
const accessCode = readFileSync(0, 'utf8');
if (!/^[A-Za-z0-9-]+$/.test(serial) || !isIPv4(ip) || !/^[A-Za-z0-9]{8}$/.test(accessCode)) {
  console.error('Expected a printer serial, IPv4 address, and eight-character WLAN code.');
  process.exit(1);
}
setCamera(serial, { ip, accessCode });
console.error('Saved LAN settings. Restart the container and refresh the plugin tools.');
