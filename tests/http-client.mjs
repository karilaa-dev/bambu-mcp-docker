import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '/opt/bambu/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StreamableHTTPClientTransport } from '/opt/bambu/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js';

const endpoint = new URL('http://127.0.0.1:8000/mcp');

export async function connectClient(accessToken) {
  const client = new Client({ name: 'http-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: accessToken ? { headers: { Authorization: 'Bearer ' + accessToken } } : {},
  }));
  return client;
}

export async function withListeningServer(env, run) {
  const [command, ...args] = env.NODE_OPTIONS
    ? ['node', '--experimental-test-module-mocks', '/opt/bambu/server.mjs']
    : ['bambu', 'serve'];
  const server = spawn(command, args, {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = once(server, 'exit');
  let log = '';
  server.stderr.on('data', chunk => { log += chunk; });
  try {
    const deadline = Date.now() + 10000;
    while (!(await fetch(new URL('/health', endpoint)).catch(() => null))?.ok) {
      if (server.exitCode !== null || Date.now() >= deadline) throw new Error('HTTP server failed to start: ' + log);
      await delay(50);
    }
    await run();
  } finally {
    server.kill();
    await exited;
  }
}

export async function withHttpServer(env, run) {
  await withListeningServer({ BAMBU_ALLOW_UNAUTHENTICATED: 'true', ...env }, async () => {
    const client = await connectClient();
    try {
      await run(client);
    } finally {
      await client.close();
    }
  });
}
