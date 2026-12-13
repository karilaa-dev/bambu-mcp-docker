import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { Transfers } from '../app/transfers.mjs';

test('background progress, capacity, result retention and sanitized failures', async () => {
  const jobs = new Transfers({ maxActive: 1, maxCompleted: 1 });
  const pending = Promise.withResolvers();
  const { transfer_id } = jobs.run(true, 'upload_file', 'printer', report => {
    report('uploading', 24, 100);
    return pending.promise;
  });
  assert.equal(jobs.inspect(transfer_id).status, 'queued');
  assert.throws(() => jobs.run(true, 'upload_file', 'printer', () => {}), /Too many/);
  await tick();
  assert.equal(jobs.inspect(transfer_id).bytes, 24);
  assert.equal(jobs.inspect(transfer_id).phase, 'uploading');
  pending.resolve({ size: 100 });
  await tick();
  assert.deepEqual(jobs.inspect(transfer_id).result, { size: 100 });
  const failed = jobs.run(true, 'download_file', 'printer', () => { throw Error('private details'); });
  await tick();
  assert.equal(jobs.inspect(failed.transfer_id).status, 'failed');
  assert.doesNotMatch(JSON.stringify(jobs.inspect()), /private/);
  assert.throws(() => jobs.inspect(transfer_id), /not found/);
  assert.equal(jobs.inspect().transfers.length, 1);
  assert.equal(jobs.run(false, 'download_file', 'printer', () => 123), 123);
  const expired = new Transfers({ retentionMs: 0 });
  expired.run(true, 'download_file', 'printer', () => 'file');
  await tick();
  assert.deepEqual(expired.inspect(), { transfers: [] });
});
