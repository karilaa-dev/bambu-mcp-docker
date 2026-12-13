import { isIPv4 } from 'node:net';
import { loadCameras } from './settings.mjs';

export function validLanPrinter(serial, entry) {
  return typeof serial === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(serial) && isIPv4(entry?.ip)
    && typeof entry?.accessCode === 'string' && /^[A-Za-z0-9]{8}$/.test(entry.accessCode);
}

export function envLanPrinter(env = process.env) {
  const ip = env.BAMBU_LAN_IP?.trim() || '';
  const accessCode = env.BAMBU_LAN_ACCESS_CODE?.trim() || '';
  const lanSerial = env.BAMBU_LAN_SERIAL?.trim() || '';
  const lanModel = env.BAMBU_LAN_MODEL?.trim() || '';
  if (!ip && !accessCode && !lanSerial && !lanModel) return null;
  const printerSerial = env.BAMBU_PRINTER_SERIAL?.trim() || '';
  const serial = (lanSerial || printerSerial).toUpperCase();
  const model = lanModel || (serial && serial === printerSerial.toUpperCase() ? env.BAMBU_PRINTER_MODEL?.trim() || '' : '');
  return { serial, ip, accessCode, ...(model && { model }) };
}

export function validateEnvLan(env = process.env) {
  const entry = envLanPrinter(env);
  if (!entry) return null;
  if (!entry.serial) return 'Set BAMBU_LAN_SERIAL or BAMBU_PRINTER_SERIAL when configuring LAN environment variables.';
  if (!/^[A-Za-z0-9-]{1,64}$/.test(entry.serial)) return 'LAN printer serial must contain only letters, digits, or hyphens.';
  if (!isIPv4(entry.ip)) return 'Set BAMBU_LAN_IP to a valid IPv4 address (for example 192.168.1.50).';
  if (!/^[A-Za-z0-9]{8}$/.test(entry.accessCode)) return 'Set BAMBU_LAN_ACCESS_CODE to the 8-character Access code from the printer.';
  return null;
}

export function localPrinters(env = process.env) {
  const entries = new Map(
    Object.entries(loadCameras() ?? {}).filter(([serial, entry]) => validLanPrinter(serial, entry)),
  );
  const fromEnv = envLanPrinter(env);
  if (fromEnv && validLanPrinter(fromEnv.serial, fromEnv)) {
    const { serial, ...entry } = fromEnv;
    entries.set(serial, { ...entries.get(serial), ...entry });
  }
  return [...entries];
}
