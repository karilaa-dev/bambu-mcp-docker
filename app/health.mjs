try {
  const response = await fetch('http://127.0.0.1:8080/health?details=true', {
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error('Tunnel health listener returned HTTP ' + response.status);
  const { ready, components } = await response.json();
  const poll = components?.['control-plane'];
  if (process.argv[2] === 'diagnose') {
    console.log(JSON.stringify({ ready, polling: poll, mcp: components?.mcp }, null, 2));
  }
  if (ready !== true || poll?.status !== 'ok' || !poll.details?.last_success) {
    throw new Error('Waiting for tunnel readiness and successful control-plane polling.');
  }
  if (components?.mcp?.details?.child_state !== 'running') {
    throw new Error('Waiting for the stdio MCP child.');
  }
} catch (err) {
  console.error('Tunnel unavailable:', err.message, '(see bambu check and container logs)');
  process.exitCode = 1;
}
