import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes, createHash } from 'node:crypto';
import { readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { download, editStorage, fileInfo, listFiles, upload, uploadAttachment } from '../app/files.mjs';
import { withFtpClient } from '../app/protocol/ftps.mjs';
import { sharedPath } from '../app/paths.mjs';
import { storage } from './storage-server.mjs';

test('real implicit FTPS uses printer TLS identity, passive session reuse, Unicode and verified binary transfers', async t => {
  const { files, printer, commands } = await storage(t);
  const bytes = randomBytes(3_000_000);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const file = '/Проба 2.3mf';
  const local = '/files/input.3mf';
  await writeFile(local, bytes);
  const result = await upload(printer, local, file, { verify: true });
  assert.equal(result.sha256, sha256);
  assert.ok(files.get(file).equals(bytes));
  const listed = await listFiles(printer, { path: '/' });
  assert.equal(listed.entries[0].path, file);
  assert.equal((await fileInfo(printer, file, true)).sha256, sha256);
  const request = { local_path: 'output.3mf', remote_path: file };
  assert.equal((await download(printer, request)).sha256, sha256);
  assert.ok((await readFile('/files/output.3mf')).equals(bytes));
  await assert.rejects(download(printer, request), { code: 'EEXIST' });
  await assert.rejects(upload(printer, local, file), /already exists/);
  await upload(printer, local, file, { overwrite: true });
  await editStorage(printer, 'rename_file', file, '/print.3mf');
  assert.ok(files.get('/print.3mf').equals(bytes));
  await editStorage(printer, 'delete_file', '/print.3mf');
  assert.equal(files.size, 0);
  assert.ok(commands.includes('PASV'));
  await assert.rejects(listFiles({ ...printer, serial: 'UNTRUSTED' }, {}), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  await assert.rejects(listFiles({ ...printer, accessCode: 'wrong123' }, {}), { code: 530 });
});

test('failed transfers clean up partial files, preserve existing downloads, and block symlinks', async t => {
  const { files, printer } = await storage(t);
  await writeFile('/files/new.gcode', 'G1 Z1\n');
  await assert.rejects(upload(printer, '/files/new.gcode', '/truncated.gcode'), /size mismatch/);
  assert.equal(files.size, 0);
  files.set('/short.gcode', Buffer.from('G1 Z9\n'));
  await assert.rejects(download(printer, { local_path: 'new.gcode', remote_path: '/short.gcode', overwrite: true }), /Incomplete/);
  assert.equal(await readFile('/files/new.gcode', 'utf8'), 'G1 Z1\n');
  assert.ok(!(await readdir('/files')).some(name => name.endsWith('.part')));
  await symlink('/fixtures/cert.pem', '/files/link.gcode');
  await symlink('/fixtures', '/files/escape');
  for (const bad of ['/config/oauth.json', '../fixtures/cert.pem', 'link.gcode', 'escape/key.pem']) {
    await assert.rejects(sharedPath(bad));
    await assert.rejects(download(printer, { local_path: bad, remote_path: '/short.gcode', overwrite: true }));
  }
});

test('a refused write or rename preserves the existing file and cleans up staging', async t => {
  const { printer, files, commands } = await storage(t);
  const local = '/files/source.gcode';
  await writeFile(local, 'G1 X1\n');
  await assert.rejects(upload(printer, local, '/converted.3mf'), /original file extension/);
  assert.equal(commands.length, 0);
  await assert.rejects(upload(printer, local, '/denied.gcode'), { code: 550 });
  assert.ok(!commands.includes('DELE'));
  assert.equal(files.get('/denied.gcode')?.toString(), 'another client');
  files.set('/readonly.gcode', Buffer.from('original'));
  await assert.rejects(upload(printer, local, '/readonly.gcode', { overwrite: true }), { code: 550 });
  assert.equal(files.get('/readonly.gcode').toString(), 'original');
  assert.equal(files.size, 2);
});

test('ChatGPT attachment uploads are bounded and reject non-file origins before fetching', async t => {
  const { printer, files } = await storage(t);
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    count++;
    assert.equal(url.hostname, 'files.oaiusercontent.com');
    assert.equal(init.redirect, 'error');
    return new Response('G1 X10\n');
  });
  const file = { download_url: 'https://files.oaiusercontent.com/fixture', file_name: 'one.gcode', file_id: 'file-1' };
  await uploadAttachment(printer, { file });
  assert.equal(files.get('/one.gcode').toString(), 'G1 X10\n');
  await assert.rejects(uploadAttachment(printer, { file: { ...file, file_name: 'model.stl' }, remote_path: '/renamed.gcode' }), /original file extension/);
  for (const url of ['http://files.oaiusercontent.com/x', 'https://127.0.0.1/private', 'https://files.oaiusercontent.com.invalid/file', 'file:///config/oauth.json']) {
    await assert.rejects(uploadAttachment(printer, { file: { ...file, download_url: url } }), /temporary HTTPS/);
  }
  assert.equal(count, 1);
});

test('a failed queued operation releases the FTPS slot for the next request', async t => {
  const { printer } = await storage(t);
  const events = [];
  const first = withFtpClient(printer, async () => {
    events.push(1);
    await new Promise(resolve => setTimeout(resolve, 50));
    events.push(2);
    throw new Error('deliberate failure');
  });
  const second = withFtpClient(printer, () => events.push(3));
  await assert.rejects(first, /deliberate/);
  await second;
  assert.deepEqual(events, [1, 2, 3]);
});
