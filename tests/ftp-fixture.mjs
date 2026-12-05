// Fake printer FTPS server backed by a temporary directory. No sockets are opened.
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { mock } from 'node:test';

const root = process.env.TEST_FTP_ROOT;
const ftpError = (code, message) => Object.assign(new Error(`${code} ${message}`), { code });

class Client {
  constructor() { this.ftp = {}; }
  async access(options) {
    assert.equal(options.host, '192.0.2.1');
    assert.equal(options.port, 990);
    assert.equal(options.user, 'bblp');
    assert.equal(options.secure, 'implicit');
    assert.equal(options.secureOptions.rejectUnauthorized, true);
    assert.equal(options.secureOptions.servername, 'FIXTURE');
    assert.match(String(options.secureOptions.ca), /BEGIN CERTIFICATE/);
    if (options.password !== 'test1234') throw ftpError(530, 'Login incorrect.');
  }
  async list(dir) {
    if (!existsSync(root + dir)) throw ftpError(550, 'Failed to open directory.');
    return readdirSync(root + dir).map(name => ({ name, size: statSync(`${root}${dir}/${name}`).size }));
  }
  async downloadTo(local, remote) { copyFileSync(root + remote, local); }
  async uploadFrom(local, remote) { copyFileSync(local, root + remote); }
  async remove(remote) { rmSync(root + remote, { force: true }); }
  close() {}
}

mock.module('/opt/bambu/node_modules/basic-ftp/dist/index.js', { namedExports: { Client } });
