import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, statSync } from 'node:fs';

async function terminal(command, prompts, env = {}) {
  const child = spawn('script', ['-qefc', command, '/dev/null'], {
    timeout: 8000,
    env: { ...process.env, NODE_OPTIONS: '--import=/tests/login-fixture.mjs', ...env },
  });
  let transcript = '';
  let pending = '';
  child.stdout.on('data', data => {
    transcript += data;
    pending += data;
    if (prompts.length && pending.includes(prompts[0][0])) {
      child.stdin.write(prompts.shift()[1] + '\n');
      pending = '';
    }
  });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, transcript);
  assert.equal(prompts.length, 0);
  return transcript;
}

test('console file-key setup and both upstream login challenge paths', async () => {
  const key = 'offline-console-key';
  const output = await terminal('bambu tunnel-key', [['runtime key:', key + 'x\x7f']]);
  assert.ok(!output.includes(key));
  assert.ok(output.includes('*'.repeat(key.length)));
  assert.equal(readFileSync('/config/runtime-key', 'utf8').trim(), key);
  assert.equal(statSync('/config/runtime-key').mode & 0o777, 0o600);
  const prompts = [['Region [US]/China:', ''], ['account email:', 'user@example.invalid']];
  for (const method of ['1', '2']) {
    const challenge = method === '1'
      ? [['Enter the emailed code:', '234567']]
      : [['Password (hidden):', 'dummy-password'], ['6-digit 2FA code:', '123456']];
    const output = await terminal('bambu login', [...prompts, ['Choose [1]:', method], ...challenge]);
    assert.ok(!output.includes('dummy-password'));
    assert.ok(!output.includes('234567'));
    assert.ok(!output.includes('123456'));
    assert.ok(output.includes(method === '1' ? '******' : '*'.repeat('dummy-password'.length)));
    const path = '/config/bambu/cloud.json';
    const credentials = JSON.parse(readFileSync(path));
    assert.equal(credentials.username, method === '1' ? 'u_12345' : 'u_fixture');
    assert.equal(credentials.password, undefined);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
});

test('blocked profile lookups allow local account ID entry after email login', async () => {
  const transcript = await terminal('bambu login', [
    ['Region [US]/China:', ''], ['account email:', 'user@example.invalid'], ['Choose [1]:', '1'],
    ['Enter the emailed code:', '234567'], ['blank to cancel):', '98765'],
  ], { TEST_PROFILE_DENIED: '1', TEST_DISCOVERY_DENIED: '1' });
  assert.equal(JSON.parse(readFileSync('/config/bambu/cloud.json')).username, 'u_98765');
  assert.match(transcript, /HTTP 403.*BAMBU_PRINTER_SERIAL/);
  assert.ok(!transcript.includes('<html>'));
  assert.ok(!transcript.includes('234567'));
  assert.ok(!transcript.includes('opaque-test-token'));
});

test('console LAN setup masks the Access code with stars and saves the model per printer', async () => {
  const config = '/tmp/console-lan';
  const output = await terminal("bambu lan FIXTURE 192.0.2.1 'H2D Pro'", [['Access code:', 'lan12345']], {
    BAMBU_MCP_CONFIG_DIR: config,
  });
  assert.ok(!output.includes('lan12345'));
  assert.ok(output.includes('********'));
  const path = config + '/cameras.json';
  assert.deepEqual(JSON.parse(readFileSync(path)).FIXTURE, { ip: '192.0.2.1', model: 'H2D Pro', accessCode: 'lan12345' });
  assert.equal(statSync(path).mode & 0o777, 0o600);
});
