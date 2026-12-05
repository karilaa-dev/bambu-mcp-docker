try {
  const response = await fetch('http://127.0.0.1:8000/health', { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (process.argv[2] !== 'health') console.log((await response.text()).trim());
} catch (err) {
  console.error('MCP health check failed:', err.cause?.code ?? err.message);
  process.exitCode = 1;
}
