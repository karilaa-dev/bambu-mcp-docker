// One stderr line per tools/call so container logs show which tool ran and how it ended.
// The tunnel client logs only that a command was forwarded. Arguments are never logged.
export function logToolCalls(transport, log = line => console.error(line)) {
  const pending = new Map();
  const receive = transport.onmessage;
  transport.onmessage = (message, extra) => {
    if (message?.method === 'tools/call' && message.id !== undefined) {
      pending.set(message.id, { name: String(message.params?.name ?? '?').slice(0, 64), started: Date.now() });
    }
    return receive?.call(transport, message, extra);
  };
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    const call = message && message.id !== undefined ? pending.get(message.id) : undefined;
    if (call) {
      pending.delete(message.id);
      let outcome = 'ok';
      if (message.error) outcome = `jsonrpc error ${message.error.code}: ${String(message.error.message).slice(0, 160)}`;
      else if (message.result?.isError) outcome = `tool error: ${String(message.result.content?.[0]?.text ?? '').slice(0, 160)}`;
      log(`tools/call ${call.name} -> ${outcome} (${Date.now() - call.started} ms)`);
    }
    return send(message, options);
  };
}
