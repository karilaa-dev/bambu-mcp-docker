import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { link, mkdtemp, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { posix as path } from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { withFtpClient } from './protocol/ftps.mjs';
import { printFileName, remotePath, sharedPath } from './paths.mjs';
import { UserError } from './errors.mjs';

const tempLimit = 512 * 1024 * 1024;
const alreadyExists = () => new UserError('Destination already exists. Choose another filename or explicitly set overwrite to true.');

function uploadPath(remote, sourceName) {
  const file = printFileName(remote, true);
  if (sourceName && path.extname(printFileName(sourceName, true)).toLowerCase() !== path.extname(file).toLowerCase()) {
    throw new UserError('Keep the original file extension. Changing an extension does not slice or convert the file.');
  }
  return file;
}

function page(directory, entries, { offset = 0, limit = 100, search = '' }) {
  const matches = entries.filter(e => e.name.toLowerCase().includes(search.toLowerCase()));
  matches.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory')
    || a.name.localeCompare(b.name, 'en', { numeric: true }));
  const selected = matches.slice(offset, offset + limit);
  return {
    directory, total: matches.length, offset, next_offset: offset + limit < matches.length ? offset + limit : null,
    entries: selected.map(entry => ({ ...entry, path: path.join(directory, entry.name) })),
  };
}

async function entries(client, directory) {
  const listing = await client.list(directory);
  return listing.filter(f => f.name && !['.', '..'].includes(f.name) && !/[\/\\\x00-\x1f]/.test(f.name)).map(f => ({
    name: f.name, type: f.isDirectory ? 'directory' : f.isSymbolicLink ? 'link' : 'file',
    size: f.size, modified: f.modifiedAt?.toISOString() ?? f.rawModifiedAt,
  }));
}

export async function listFiles(target, options) {
  const directory = remotePath(options.path || '/', true);
  return withFtpClient(target, async client => page(directory, await entries(client, directory), options));
}

export async function listLocalFiles(options) {
  const directory = await sharedPath(options.path || '/files', { directory: true });
  const files = await readdir(directory, { withFileTypes: true });
  const result = page(directory, files.filter(f => f.isDirectory() || f.isFile())
    .map(f => ({ name: f.name, type: f.isDirectory() ? 'directory' : 'file' })), options);
  await Promise.all(result.entries.map(async entry => {
    const info = await stat(entry.path);
    entry.size = info.size;
    entry.modified = info.mtime.toISOString();
  }));
  return result;
}

async function findEntry(client, file) {
  const name = path.basename(file);
  const list = await entries(client, path.dirname(file));
  return list.find(f => f.name === name) ?? list.find(f => f.name.toLowerCase() === name.toLowerCase());
}

export async function remoteSize(client, file) {
  try { return await client.size(file); }
  catch (err) {
    if (![500, 501, 502, 504, 550].includes(err.code)) throw err;
    const match = await findEntry(client, file);
    if (match?.type === 'file' && Number.isSafeInteger(match.size)) return match.size;
    throw new UserError('File not found on the printer. Use list_files to check the exact folder and filename.');
  }
}

function meter(maximum, hash, report) {
  let bytes = 0;
  return new Transform({
    transform(chunk, encoding, next) {
      bytes += chunk.length;
      if (bytes > maximum) return next(new UserError('Transfer exceeded the expected size.'));
      hash?.update(chunk);
      report?.(bytes);
      next(null, chunk);
    },
  });
}

async function remoteDigest(client, file, report, total) {
  const hash = createHash('sha256');
  let size = 0;
  await client.downloadTo(new Writable({
    write(chunk, encoding, next) {
      hash.update(chunk);
      size += chunk.length;
      report?.('verifying', size, total);
      next();
    },
  }), file);
  return { size, sha256: hash.digest('hex') };
}

export async function fileInfo(target, input, checksum) {
  const file = remotePath(input);
  return withFtpClient(target, async client => {
    const match = await findEntry(client, file);
    if (!match) throw new UserError('File not found on the printer.');
    const result = { ...match, path: file };
    if (checksum && match.type === 'file') {
      const digest = await remoteDigest(client, file);
      if (digest.size !== match.size) throw new UserError('File changed or download was incomplete.');
      result.sha256 = digest.sha256;
    }
    return result;
  });
}

// Local uploads use a file descriptor opened without following a final
// symlink. Never let a read or a partially completed upload trigger a print.
export async function upload(target, local, remote, { overwrite = false, verify = false } = {}, report) {
  const file = uploadPath(remote, path.basename(local));
  return withFtpClient(target, async client => {
    const existing = await findEntry(client, file);
    if (existing && (!overwrite || existing.type !== 'file')) throw alreadyExists();
    // Firmware without RNFR/RNTO still supports new files. For replacements,
    // keep the old file intact until the entire staged upload is verified.
    const dest = existing ? path.join(path.dirname(file), `bambu-${randomUUID()}.part`) : file;
    const handle = await open(local, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || !info.size) throw new UserError('Select a non-empty regular file.');
      const hash = createHash('sha256');
      let size = 0;
      report?.('uploading', 0, info.size);
      const source = Readable.from((async function* () {
        for await (const chunk of handle.createReadStream({ autoClose: false })) {
          hash.update(chunk);
          size += chunk.length;
          report?.('uploading', size, info.size);
          yield chunk;
        }
      })());
      try {
        await client.uploadFrom(source, dest);
        const sha256 = hash.digest('hex');
        if (size !== info.size || await remoteSize(client, dest) !== info.size || (await handle.stat()).mtimeMs !== info.mtimeMs) {
          throw new UserError('Upload size mismatch or source changed during transfer. The uploaded file must not be printed.');
        }
        if (verify && (await remoteDigest(client, dest, report, info.size)).sha256 !== sha256) throw new UserError('Printer file checksum mismatch.');
        if (existing) await client.rename(dest, file);
        return { remote_path: file, size: info.size, sha256, verified: verify ? 'sha256' : 'size' };
      } catch (err) {
        // A rejected STOR might refer to a file created by another client.
        if (size > 0 && !client.closed) await client.remove(dest).catch(() => {});
        throw err;
      } finally { source.destroy(); }
    } finally { await handle.close(); }
  });
}

async function receive(client, remote, local, maxBytes = Infinity, report) {
  const size = await remoteSize(client, remote);
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) throw new UserError('Remote file is too large for this operation.');
  const hash = createHash('sha256');
  report?.('downloading', 0, size);
  const counter = meter(size, hash, bytes => report?.('downloading', bytes, size));
  const output = createWriteStream(local, { flags: 'wx', mode: 0o600 });
  const writing = pipeline(counter, output);
  try {
    await Promise.all([writing, client.downloadTo(counter, remote)]);
  } finally {
    counter.destroy();
    await writing.catch(() => {});
  }
  if (output.bytesWritten !== size || await remoteSize(client, remote) !== size) {
    throw new UserError('Incomplete download or remote file changed during transfer.');
  }
  return { size, sha256: hash.digest('hex') };
}

export async function download(target, options, report) {
  const remote = remotePath(options.remote_path);
  const local = await sharedPath(options.local_path, { destination: true });
  const staging = path.join(path.dirname(local), `.bambu-${randomUUID()}.part`);
  try {
    const result = await withFtpClient(target, client => receive(client, remote, staging, Infinity, report));
    if (options.overwrite) await rename(staging, local);
    else await link(staging, local); // Atomic no-clobber, including competing downloads.
    return { ...result, local_path: local, remote_path: remote };
  } finally { await rm(staging, { force: true }); }
}

async function temporaryFile(operation, suffix = '') {
  const directory = await mkdtemp(path.join(tmpdir(), 'bambu-'));
  try { return await operation(path.join(directory, 'data' + suffix)); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

export function withRemoteFile(target, remote, operation, limit = tempLimit) {
  const file = remotePath(remote);
  return withFtpClient(target, client => inspectRemoteFile(client, file, operation, limit));
}

export function inspectRemoteFile(client, remote, operation, limit = tempLimit) {
  return temporaryFile(async local => {
    const info = await receive(client, remote, local, limit);
    return operation(local, info);
  });
}

export async function uploadAttachment(target, options, report) {
  const { file, remote_path } = options;
  const source = URL.parse(file.download_url);
  const allowed = source && (source.hostname.endsWith('.oaiusercontent.com') || source.hostname === 'files.openai.com');
  if (!allowed || source.protocol !== 'https:' || source.port || source.username || source.password) {
    throw new UserError('Expected a temporary HTTPS download URL for a ChatGPT attachment.');
  }
  if (!remote_path && !file.file_name) throw new UserError('Specify remote_path including the filename.');
  const name = file.file_name && path.basename(file.file_name);
  const remote = uploadPath(remote_path || name, name);
  return temporaryFile(async local => {
    report?.('fetching_attachment', 0);
    const response = await fetch(source, { redirect: 'error', signal: AbortSignal.timeout(120_000) })
      .catch(() => { throw new UserError('Cannot fetch the ChatGPT attachment. Reattach it or use /files.'); });
    const length = response.headers.get('content-length');
    if (!response.ok || !response.body || Number(length) > tempLimit || /text\/html/i.test(response.headers.get('content-type'))) {
      await response.body?.cancel();
      throw new UserError('Cannot download the attachment. Reattach it or use a shared file under /files.');
    }
    const expected = response.headers.has('content-encoding') ? undefined : Number(length) || undefined;
    const output = createWriteStream(local, { flags: 'wx', mode: 0o600 });
    await pipeline(Readable.fromWeb(response.body), meter(tempLimit, null, bytes => report?.('fetching_attachment', bytes, expected)), output);
    if (expected && output.bytesWritten !== expected) throw new UserError('Incomplete ChatGPT attachment. Reattach the file.');
    report?.('waiting_for_printer', 0, output.bytesWritten);
    return upload(target, local, remote, options, report);
  }, path.extname(remote));
}

export async function editStorage(target, operation, input, destination) {
  const file = remotePath(input, operation === 'create_directory' || operation === 'remove_directory');
  if (file === '/') throw new UserError('Select a directory below the storage root.');
  return withFtpClient(target, async client => {
    switch (operation) {
      case 'delete_file': await client.remove(file); break;
      case 'create_directory': await client.send(`MKD ${file}`); break;
      case 'remove_directory': await client.send(`RMD ${file}`); break; // Empty only, never recursive.
      case 'rename_file': {
        const next = remotePath(destination);
        if (await findEntry(client, next)) throw alreadyExists();
        await client.rename(file, next);
        return { operation, path: file, destination: next };
      }
      default: throw new UserError('Unknown file operation.');
    }
    return { operation, path: file };
  });
}
