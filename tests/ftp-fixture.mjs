// In-memory protocol boundary for HTTP tests. ftps.mjs tests the actual TLS sessions.
import assert from 'node:assert/strict';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Client } from 'basic-ftp';

const root = process.env.TEST_FTP_ROOT;
const ftpError = code => Object.assign(new Error('FTPS fixture failure.'), { code });
Object.assign(Client.prototype, {
  async access(options) {
    assert.equal(options.host, '192.0.2.1');
    assert.equal(options.port, 990);
    assert.equal(options.user, 'bblp');
    assert.equal(options.secure, 'implicit');
    assert.equal(options.secureOptions.rejectUnauthorized, true);
    assert.equal(options.secureOptions.servername, 'FIXTURE');
    assert.match(String(options.secureOptions.ca), /BEGIN CERTIFICATE/);
    if (options.password !== 'test1234') throw ftpError(530);
  },
  async list(dir) {
    if (!existsSync(root + dir)) throw ftpError(550);
    return readdirSync(root + dir).map(name => {
      const stat = statSync(`${root}${dir}/${name}`);
      return { name, size: stat.size, isDirectory: stat.isDirectory(), modifiedAt: stat.mtime };
    });
  },
  async size(file) {
    if (!existsSync(root + file) || statSync(root + file).isDirectory()) throw ftpError(550);
    return statSync(root + file).size;
  },
  async downloadTo(local, remote) { await pipeline(createReadStream(root + remote), local); },
  async uploadFrom(local, remote) { await pipeline(local, createWriteStream(root + remote)); },
  async remove(remote) { unlinkSync(root + remote); },
  async rename(src, dest) { renameSync(root + src, root + dest); },
  async send(line) {
    if (line.startsWith('MKD ')) mkdirSync(root + line.slice(4));
    else if (line.startsWith('RMD ')) rmdirSync(root + line.slice(4));
    else throw ftpError(502);
  },
});
