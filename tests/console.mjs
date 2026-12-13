import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, statSync } from 'node:fs';

async function terminal(command, prompts, env = {}) {
  const child = spawn('script', ['-qefc', command, '/dev/null'], {
    timeout: 8000,
    env: { ...process.env, ...env },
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
  await terminal('bambu remove fixture', [], { BAMBU_MCP_CONFIG_DIR: config });
  assert.deepEqual(JSON.parse(readFileSync(path)), {});
});
