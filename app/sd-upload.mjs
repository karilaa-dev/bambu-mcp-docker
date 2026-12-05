// Opt-in staged upload of sliced print files to one printer's storage over LAN FTPS.
// MCP clients cannot hand the server a local file, so bytes arrive as bounded base64
// chunks, are checked against a declared size and SHA-256, validated as a sliced
// .gcode or .3mf, and only then written to the printer. Never overwrites, never prints.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { Client } from 'basic-ftp';

export const MAX_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 512 * 1024;
export const MAX_CHUNK_BASE64 = Math.ceil(MAX_CHUNK_BYTES / 3) * 4;
export const MAX_SESSIONS = 2;
export const SESSION_IDLE_MS = 15 * 60 * 1000;
const PRINTER_CA = '/opt/bambu/printer-ca.pem';
const FTPS_PORT = 990;

export class UploadError extends Error {}
const fail = message => { throw new UploadError(message); };

// Bambu firmware and start_print handle plain ASCII names most reliably.
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,95}$/;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,63}$/;

export function validateFileName(name) {
  if (typeof name !== 'string' || !FILE_NAME.test(name) || name !== name.trim()) {
    fail('file_name must be 1-96 ASCII letters, digits, spaces, dots, underscores, hyphens or parentheses, start with a letter or digit, and contain no slashes.');
  }
  const kind = /\.gcode$/i.test(name) ? 'gcode' : /\.3mf$/i.test(name) ? '3mf' : null;
  if (!kind) fail('file_name must end in .gcode or .3mf (for example part.gcode.3mf from "Export plate sliced file").');
  return kind;
}

// Returns "/" or "/a/b" with no trailing slash. Rejects traversal and odd characters.
export function normalizeDirectory(directory = '/') {
  if (typeof directory !== 'string' || directory.length > 200) fail('directory must be a short absolute path such as "/".');
  const segments = directory.split('/').filter(Boolean);
  if (segments.length > 3) fail('directory may be at most three levels deep.');
  for (const segment of segments) {
    if (!SEGMENT.test(segment) || /^\.+$/.test(segment)) {
      fail(`directory segment "${segment.slice(0, 64)}" is not allowed. Use existing folders with ASCII letters, digits, spaces, dots, underscores or hyphens; ".." is never allowed.`);
    }
  }
  return '/' + segments.join('/');
}

export const joinRemote = (directory, file) => (directory === '/' ? '' : directory) + '/' + file;

function decodeChunk(data) {
  if (typeof data !== 'string' || !data.length) fail('data_base64 must be a non-empty base64 string.');
  const compact = data.replace(/\s+/g, '');
  if (compact.length > MAX_CHUNK_BASE64) fail(`data_base64 decodes to more than ${MAX_CHUNK_BYTES} bytes. Send smaller chunks.`);
  if (compact.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    fail('data_base64 is not valid standard base64 (A-Z, a-z, 0-9, +, / with = padding; length a multiple of 4). Re-encode the chunk without URL-safe characters.');
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.toString('base64') !== compact) fail('data_base64 has non-canonical padding. Re-encode the chunk.');
  return bytes;
}

const sha256 = data => createHash('sha256').update(data).digest('hex');

// Minimal ZIP central-directory reader: names only, no decompression.
export function zipEntryNames(buf) {
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) fail('The .3mf is not a ZIP archive. Export it from the slicer with "Export plate sliced file".');
  const floor = Math.max(0, buf.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) fail('The .3mf ZIP is truncated (no end-of-central-directory record). Re-export and resend it.');
  const count = buf.readUInt16LE(eocd + 10);
  const size = buf.readUInt32LE(eocd + 12);
  const offset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || offset === 0xffffffff) fail('ZIP64 .3mf files are not supported.');
  if (offset + size > eocd) fail('The .3mf ZIP central directory is out of bounds. Re-export and resend it.');
  const names = [];
  for (let p = offset, i = 0; i < count; i++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== 0x02014b50) fail('The .3mf ZIP central directory is corrupt. Re-export and resend it.');
    const nameLength = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30);
    const comment = buf.readUInt16LE(p + 32);
    names.push(buf.toString('utf8', p + 46, p + 46 + nameLength));
    p += 46 + nameLength + extra + comment;
  }
  return names;
}

// Returns metadata useful for the later, separate start_print call.
export function validateSliced(kind, buf) {
  if (kind === '3mf') {
    const plates = zipEntryNames(buf)
      .map(name => /^Metadata\/plate_(\d+)\.gcode$/.exec(name)?.[1])
      .filter(Boolean).map(Number).sort((a, b) => a - b);
    if (!plates.length) {
      fail('This .3mf has no sliced plate G-code (Metadata/plate_N.gcode). It is a project file; slice it and use "Export plate sliced file" (.gcode.3mf).');
    }
    return { plates };
  }
  if (buf.includes(0)) fail('The .gcode contains NUL bytes, so it is binary or corrupt. Send plain-text sliced G-code.');
  const head = buf.toString('latin1', 0, Math.min(buf.length, 4 * 1024 * 1024));
  if (!/^[ \t]*G[0-3](?:[ \t;]|\r?$)/m.test(head)) fail('The .gcode contains no G0-G3 moves in its first 4 MiB, so it does not look like sliced G-code.');
  return { bambu_header: head.includes('; HEADER_BLOCK_START') };
}

export function ftpsAccessOptions({ ip, accessCode, serial }) {
  return {
    host: ip, port: FTPS_PORT, user: 'bblp', password: accessCode, secure: 'implicit',
    // Same trust model as local MQTT: Bambu's printer CA bundle and the serial as certificate name.
    secureOptions: { ca: readFileSync(PRINTER_CA), servername: serial, rejectUnauthorized: true },
  };
}

export async function openPrinterFtps(target) {
  const client = new Client(30000);
  client.ftp.verbose = false;
  try {
    await client.access(ftpsAccessOptions(target));
  } catch (err) {
    client.close();
    throw err;
  }
  return client;
}

function redact(text, secret) {
  return secret ? String(text).replaceAll(secret, '[redacted]') : String(text);
}

export function explainFtpError(err, { ip, serial, accessCode }, storageHint = '') {
  const code = err?.code;
  const message = redact(err?.message ?? err, accessCode).slice(0, 300);
  const hint = storageHint ? ` ${storageHint}` : '';
  if (code === 530 || /^530\b/.test(message)) {
    return 'Printer rejected the LAN login (FTP 530). Re-check BAMBU_LAN_ACCESS_CODE on the printer screen; it changes when LAN mode or the Access code is reset.';
  }
  if (code === 550 || /^550\b/.test(message)) {
    return `Printer storage refused the directory or file (FTP 550: ${message}). Check that the folder exists (use list_files) and that storage is inserted and readable.${hint}`;
  }
  if (code === 552 || code === 452 || /^(552|452)\b/.test(message)) {
    return `Printer storage is full (FTP ${code ?? message.slice(0, 3)}). Free space on the printer, then retry commit_sd_upload.`;
  }
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME|Hostname\/IP does not match/i.test(`${code} ${message}`)) {
    return `The printer FTPS certificate did not verify against the bundled Bambu printer CA for serial ${serial} (${code ?? message}). Check that BAMBU_PRINTER_SERIAL matches the printer at ${ip}.`;
  }
  if (['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET'].includes(code) || /Timeout/i.test(message)) {
    return `Could not reach printer FTPS at ${ip}:${FTPS_PORT} (${code ?? message}). Check the printer is on, BAMBU_LAN_IP is current, LAN access is enabled and Unraid can reach TCP ${FTPS_PORT}.${hint}`;
  }
  return `Printer FTPS failed: ${message}.${hint}`;
}

const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

async function exists(client, directory, file) {
  // Printer storage is usually FAT32/exFAT, where Part.gcode and part.gcode are the same file.
  const entries = await client.list(directory);
  return entries.some(entry => sameName(entry.name, file));
}

async function remoteSize(client, directory, file) {
  try {
    return await client.size(joinRemote(directory, file));
  } catch {
    const entry = (await client.list(directory)).find(item => item.name === file);
    return entry?.size;
  }
}

export function createUploadManager({ open = openPrinterFtps, now = Date.now, storageHint = () => '' } = {}) {
  const sessions = new Map();
  const printerLocks = new Map();

  function purge() {
    for (const [id, session] of sessions) {
      if (!session.busy && !session.reserved && now() - session.touched > SESSION_IDLE_MS) sessions.delete(id);
    }
  }

  function get(id) {
    purge();
    const session = sessions.get(id);
    if (!session) fail('Unknown or expired upload_id. Uploads expire after 15 idle minutes; call begin_sd_upload again.');
    if (session.reserved) fail('This upload is still being started. Wait for begin_sd_upload to finish.');
    if (session.busy) fail('This upload is already being committed. Wait for that call to finish.');
    session.touched = now();
    return session;
  }

  // Bambu printers accept few concurrent FTPS sessions; serialize per printer.
  async function withPrinter(target, fn) {
    const previous = printerLocks.get(target.ip) ?? Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    const chained = previous.then(() => current);
    printerLocks.set(target.ip, chained);
    await previous;
    let client;
    try {
      try {
        client = await open(target);
        return await fn(client);
      } catch (err) {
        if (err instanceof UploadError) throw err;
        throw new UploadError(explainFtpError(err, target, storageHint(target)));
      }
    } finally {
      client?.close();
      release();
      if (printerLocks.get(target.ip) === chained) printerLocks.delete(target.ip);
    }
  }

  async function removeQuietly(target, remote) {
    let fresh;
    try {
      fresh = await open(target);
      await fresh.remove(remote, true);
    } catch {
      console.error(`Could not remove partial upload ${remote}; delete it from the printer.`);
    } finally {
      fresh?.close();
    }
  }

  async function begin({ target, printer, file_name, size_bytes, sha256: digest, directory }) {
    purge();
    const kind = validateFileName(file_name);
    const dir = normalizeDirectory(directory);
    if (!Number.isSafeInteger(size_bytes) || size_bytes < 1 || size_bytes > MAX_FILE_BYTES) {
      fail(`size_bytes must be between 1 and ${MAX_FILE_BYTES}.`);
    }
    if (!/^[0-9a-f]{64}$/i.test(digest ?? '')) fail('sha256 must be the 64-character hex SHA-256 of the whole file.');
    if (sessions.size >= MAX_SESSIONS) fail(`At most ${MAX_SESSIONS} uploads can be staged at once. Commit or cancel_sd_upload an existing upload first.`);
    for (const other of sessions.values()) {
      if (other.target.serial === target.serial && sameName(other.directory, dir) && sameName(other.file, file_name)) {
        fail(`An upload of ${joinRemote(dir, file_name)} is already staged (upload_id ${other.id}). Continue or cancel it.`);
      }
    }
    // Reserve the slot and name before awaiting the printer so concurrent begins cannot exceed the limits.
    const id = randomUUID();
    const session = {
      id, target, printer, kind, directory: dir, file: file_name, size: size_bytes,
      sha256: digest.toLowerCase(), chunks: [], received: 0, hash: createHash('sha256'), touched: now(), busy: false, reserved: true,
    };
    sessions.set(id, session);
    try {
      // Fail fast on credentials, TLS, missing folders and name collisions before any bytes are sent.
      await withPrinter(target, async client => {
        if (await exists(client, dir, file_name)) {
          fail(`${joinRemote(dir, file_name)} already exists on the printer (names are compared ignoring case). Uploads never overwrite; choose a different file_name.`);
        }
      });
    } catch (err) {
      sessions.delete(id);
      throw err;
    }
    session.reserved = false;
    session.touched = now();
    return {
      upload_id: id, printer, destination: joinRemote(dir, file_name), size_bytes, next_offset: 0,
      max_chunk_bytes: MAX_CHUNK_BYTES,
      next_step: 'Send the file in order with append_sd_upload (standard base64, offset = bytes already received), then call commit_sd_upload.',
    };
  }

  function append({ upload_id, offset, data_base64, chunk_sha256 }) {
    const session = get(upload_id);
    const bytes = decodeChunk(data_base64);
    if (chunk_sha256 && sha256(bytes) !== chunk_sha256.toLowerCase()) {
      fail(`Chunk at offset ${offset} does not match chunk_sha256; it was corrupted in transfer. Resend it at offset ${session.received}.`);
    }
    if (offset !== session.received) {
      // An exact retry of the previous chunk is acknowledged without being appended twice.
      const last = session.chunks.at(-1);
      if (last && offset === session.received - last.length && last.equals(bytes)) {
        return { upload_id, received_bytes: session.received, remaining_bytes: session.size - session.received, complete: session.received === session.size, duplicate: true };
      }
      fail(`Expected offset ${session.received}, got ${offset}. Resume from offset ${session.received}.`);
    }
    if (session.received + bytes.length > session.size) {
      fail(`Chunk would exceed the declared size_bytes (${session.size}). Check the chunk boundaries or begin a new upload with the correct size.`);
    }
    session.chunks.push(bytes);
    session.hash.update(bytes);
    session.received += bytes.length;
    return { upload_id, received_bytes: session.received, remaining_bytes: session.size - session.received, complete: session.received === session.size };
  }

  async function commit({ upload_id }) {
    const session = get(upload_id);
    if (session.received !== session.size) {
      fail(`Only ${session.received} of ${session.size} bytes received. Continue append_sd_upload at offset ${session.received}.`);
    }
    if (!session.digest) session.digest = session.hash.digest('hex');
    if (session.digest !== session.sha256) {
      sessions.delete(upload_id);
      fail(`SHA-256 mismatch: received ${session.digest}, declared ${session.sha256}. The staged data was discarded; begin_sd_upload again.`);
    }
    const data = Buffer.concat(session.chunks);
    let details;
    try {
      details = validateSliced(session.kind, data);
    } catch (err) {
      sessions.delete(upload_id);
      throw err;
    }
    const { target, directory, file } = session;
    const remote = joinRemote(directory, file);
    session.busy = true;
    try {
      await withPrinter(target, async client => {
        if (await exists(client, directory, file)) {
          sessions.delete(upload_id);
          fail(`${remote} appeared on the printer after begin_sd_upload. Uploads never overwrite; begin again with a different file_name.`);
        }
        try {
          await client.uploadFrom(Readable.from([data]), remote);
          const size = await remoteSize(client, directory, file);
          if (size !== data.length) fail(`Printer reports ${size ?? 'no'} bytes for ${remote} after upload, expected ${data.length}.`);
        } catch (err) {
          // The name was free before STOR, so any partial file is ours to remove. Use a fresh
          // connection: after a timeout or socket error the original control channel is unusable.
          client.close();
          await removeQuietly(target, remote);
          throw err;
        }
      });
    } finally {
      session.busy = false;
      session.touched = now();
    }
    sessions.delete(upload_id);
    return {
      uploaded: true, printer: session.printer, path: directory, file, size_bytes: data.length, sha256: session.digest, ...details,
      next_step: 'Nothing was started. To print, call start_print separately with this path and file'
        + (session.kind === '3mf' ? ', one of these plates, and an ams_mapping.' : '.'),
    };
  }

  function cancel({ upload_id }) {
    const session = get(upload_id);
    sessions.delete(session.id);
    return { upload_id, cancelled: true, discarded_bytes: session.received };
  }

  return { begin, append, commit, cancel, sessions };
}
