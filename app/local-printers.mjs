import { isIPv4 } from 'node:net';
import { loadCameras } from './dist/camera-store.js';

export function validLanPrinter(serial, entry) {
  return /^[A-Za-z0-9-]+$/.test(serial) && isIPv4(entry?.ip) && /^[A-Za-z0-9]{8}$/.test(entry?.accessCode ?? '');
}

export function localPrinters() {
  return Object.entries(loadCameras() ?? {}).filter(([serial, entry]) => validLanPrinter(serial, entry));
}
