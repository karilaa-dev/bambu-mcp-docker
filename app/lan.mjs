import { validLanPrinter } from './local-printers.mjs';
import { readFileSync } from 'node:fs';
import { setCamera } from './dist/camera-store.js';

const [serial, ip, model] = process.argv.slice(2);
const accessCode = readFileSync(0, 'utf8');
if (!serial || !validLanPrinter(serial, { ip, accessCode })) {
  console.error('Expected a printer serial, IPv4 address, and eight-character WLAN code.');
  process.exit(1);
}
setCamera(serial, { ip, accessCode, ...(model?.trim() && { model: model.trim() }) });
console.error('Saved LAN settings. Restart the container and refresh the plugin tools.');
