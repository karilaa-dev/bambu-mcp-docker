import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { UserError } from './errors.mjs';

const directory = process.env.BAMBU_MCP_CONFIG_DIR || join(homedir(), '.bambu-mcp');

// Keep the existing on-disk formats. Never turn malformed credentials into an
// empty configuration that a later edit could overwrite.
function read(file, fallback) {
  try {
    const value = JSON.parse(readFileSync(join(directory, file), 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new UserError(`Cannot read ${file}. Check its JSON and permissions.`);
  }
}

function save(file, value) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, file);
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export const loadCameras = () => Object.fromEntries(Object.entries(read('cameras.json', {}))
  .map(([serial, entry]) => [serial.toUpperCase(), entry]));
export function setCamera(serial, entry) {
  serial = serial.toUpperCase();
  const cameras = loadCameras();
  if (!cameras[serial]) {
    const saved = savedPrinters();
    const match = saved.find(p => p.serialNumber?.toUpperCase() === serial);
    // Editing a manual printer must not create a second, independently
    // managed route which would survive removal.
    if (match) {
      match.host = entry.ip || match.host;
      match.model = entry.model || match.model;
      match.accessCode = entry.accessCode;
      return savePrinters(saved);
    }
  }
  save('cameras.json', { ...cameras, [serial]: { ...cameras[serial], ...entry } });
}

function printerEntries() {
  const { printers } = read('printers.json', { printers: [] });
  if (!Array.isArray(printers)) throw new UserError('Expected a printers array in printers.json.');
  return printers;
}
const isLocal = p => !p.mode || ['lan', 'local'].includes(p.mode);
export const savedPrinters = () => printerEntries().filter(isLocal);
function savePrinters(printers) {
  save('printers.json', { printers: [...printerEntries().filter(p => !isLocal(p)), ...printers] });
}

export function removePrinter(serial) {
  const cameras = loadCameras();
  const printers = savedPrinters();
  const keep = printers.filter(p => p.serialNumber?.toUpperCase() !== serial);
  if (!Object.hasOwn(cameras, serial) && keep.length === printers.length) throw new UserError('No saved printer with this serial.');
  if (keep.length !== printers.length) savePrinters(keep);
  if (Object.hasOwn(cameras, serial)) {
    delete cameras[serial];
    save('cameras.json', cameras);
  }
}
