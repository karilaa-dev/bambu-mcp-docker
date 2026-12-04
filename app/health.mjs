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
  if (ready !== true) throw new Error('Waiting for tunnel startup. See bambu diagnose for details.');
  if (components?.mcp?.details?.child_state !== 'running') throw new Error('Waiting for the stdio MCP child.');
  if (poll?.state === 'polling' && !poll.details?.last_success && poll.details?.consecutive_failures === 0) {
    throw new Error('The first control-plane poll is in progress. Run bambu diagnose again after it completes.');
  }
  if (poll?.status !== 'ok' || !poll.details?.last_success) {
    throw new Error('Waiting for successful control-plane polling. See bambu diagnose and container logs.');
  }
} catch (err) {
  if (err.cause?.code === 'ECONNREFUSED') {
    console.error('The tunnel health listener is not running yet. Run bambu check. If setup just finished, restart bambu-mcp from the Unraid Docker tab. If this persists, check the container logs.');
  } else {
    console.error(err.message);
  }
  process.exitCode = 1;
}
