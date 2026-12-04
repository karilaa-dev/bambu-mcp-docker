import { StringDecoder } from 'node:string_decoder';

const prompt = process.argv[2] ?? '';
if (!process.stdin.isTTY || !process.stderr.isTTY) {
  process.stderr.write('Run this command from an interactive console (docker exec -it).\n');
  process.exit(1);
}

const decoder = new StringDecoder('utf8');
const chars = [];
let done = false;

function cleanup() {
  if (done) return;
  done = true;
  process.stdin.off('data', onData);
  process.off('SIGINT', onAbort);
  process.off('SIGTERM', onAbort);
  process.off('SIGHUP', onAbort);
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  process.stdin.pause();
}

function onAbort() {
  cleanup();
  process.stderr.write('\n');
  process.exit(130);
}

function finish(code = 0) {
  cleanup();
  process.stderr.write('\n');
  if (code === 0) process.stdout.write(chars.join(''));
  process.exit(code);
}

function onData(chunk) {
  const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\x1b') {
      i++;
      if (text[i] === '[') {
        i++;
        while (i < text.length && (text.charCodeAt(i) < 0x40 || text.charCodeAt(i) > 0x7e)) i++;
        if (i < text.length) i++;
      } else if (text[i] === 'O') {
        i += 2;
      }
      continue;
    }
    if (ch === '\r' || ch === '\n') return finish(0);
    if (ch === '\x03') return onAbort();
    if (ch === '\x04') return finish(chars.length ? 0 : 1);
    if (ch === '\x7f' || ch === '\x08') {
      if (chars.length) {
        chars.pop();
        process.stderr.write('\b \b');
      }
      i++;
      continue;
    }
    if (ch === '\x15') {
      if (chars.length) {
        process.stderr.write('\b \b'.repeat(chars.length));
        chars.length = 0;
      }
      i++;
      continue;
    }
    const cp = text.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    if (cp >= 0x20) {
      chars.push(text.slice(i, i + step));
      process.stderr.write('*');
    }
    i += step;
  }
}

process.on('SIGINT', onAbort);
process.on('SIGTERM', onAbort);
process.on('SIGHUP', onAbort);
process.stderr.write(`${prompt}: `);
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', onData);
