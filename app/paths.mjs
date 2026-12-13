import { lstat, realpath } from 'node:fs/promises';
import { posix as path } from 'node:path';
import { UserError } from './errors.mjs';

function checkPath(value) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f\\]/.test(value) || value.split('/').includes('..')) {
    throw new UserError('Invalid path. Use forward slashes and no parent directory or control characters.');
  }
}

export function remotePath(input, directory = false) {
  checkPath(input);
  const normalized = path.resolve('/', input);
  if (!directory && (normalized === '/' || input.endsWith('/') || path.basename(input) === '.')) {
    throw new UserError('Specify a file path on the printer.');
  }
  return normalized;
}

export function printFileName(input, upload = false) {
  const file = remotePath(input);
  if (!/\.(?:3mf|gcode)$/i.test(file) && !(upload && /\.stl$/i.test(file))) {
    throw new UserError(upload ? 'Choose a .3mf, .gcode or .stl file.' : 'Choose a sliced .3mf or .gcode file.');
  }
  return file;
}

export async function sharedPath(input, { directory = false, destination = false } = {}) {
  checkPath(input);
  const file = path.resolve('/files', input);
  const inside = name => name === '/files' || name.startsWith('/files/');
  if (!inside(file) || (!directory && (file === '/files' || input.endsWith('/')))) {
    throw new UserError('local_path must be under /files.');
  }
  const parent = await realpath(directory ? file : path.dirname(file));
  if (!inside(parent)) throw new UserError('local_path must be under /files.');
  if (directory) return parent;
  const result = path.join(parent, path.basename(file));
  const info = await lstat(result).catch(err => {
    if (!destination || err.code !== 'ENOENT') throw err;
  });
  if (info && !info.isFile()) throw new UserError('local_path must name a regular file under /files.');
  return result;
}
