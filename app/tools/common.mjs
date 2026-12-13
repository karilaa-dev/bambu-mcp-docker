import { z } from 'zod';
import { describeError } from '../errors.mjs';

export const id = z.string().min(1).max(96);
export const printer = id.optional().describe('Printer ID or serial. Omit when there is only one printer.');
export const filePath = z.string().min(1).max(1024);
export const plate = z.int().min(1).max(9999);
export const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
export const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const destructive = { ...write, destructiveHint: true };

export const text = value => ({ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) });
export const image = (bytes, mimeType = 'image/jpeg') => ({ type: 'image', mimeType, data: bytes.toString('base64') });
export const result = value => value?.content ? value : { content: [text(value)] };
export const failure = err => ({ isError: true, content: [text(describeError(err))] });

export async function runMany(items, handler) {
  if (items.length === 1) return handler(items[0]);
  const outputs = await Promise.allSettled(items.map(item => Promise.resolve().then(() => handler(item))));
  return {
    isError: outputs.some(r => r.status === 'rejected'),
    content: outputs.map((r, i) => text({
      printer: items[i].id,
      ...(r.status === 'fulfilled' ? { result: r.value } : { error: describeError(r.reason) }),
    })),
  };
}
