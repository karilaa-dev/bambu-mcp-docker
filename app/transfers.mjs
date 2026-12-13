import { randomUUID } from 'node:crypto';
import { describeError, UserError } from './errors.mjs';

// A long printer transfer may exceed the lifetime of an HTTP tool call.
// Keep progress in the shared process without storing credentials, signed
// download URLs, or file contents in the results.
export class Transfers {
  #jobs = new Map();

  constructor({ maxActive = 8, maxCompleted = 100, retentionMs = 3600_000 } = {}) {
    this.maxActive = maxActive;
    this.maxCompleted = maxCompleted;
    this.retentionMs = retentionMs;
  }

  #prune() {
    const now = Date.now();
    const finished = [...this.#jobs.values()].reverse().filter(job => job.finished_at)
      .sort((a, b) => b.finished_at.localeCompare(a.finished_at));
    for (const [index, job] of finished.entries()) {
      if (index >= this.maxCompleted || now - Date.parse(job.finished_at) >= this.retentionMs) {
        this.#jobs.delete(job.transfer_id);
      }
    }
  }

  run(background, operation, printer, execute) {
    if (!background) return execute();
    this.#prune();
    if ([...this.#jobs.values()].filter(j => !j.finished_at).length >= this.maxActive) {
      throw new UserError('Too many background transfers. Check get_transfer and wait for one to finish.');
    }
    const job = {
      transfer_id: randomUUID(), printer, operation, started_at: new Date().toISOString(), status: 'queued',
    };
    this.#jobs.set(job.transfer_id, job);
    const progress = (phase, bytes, total_bytes) => {
      Object.assign(job, { status: 'running', phase, bytes, total_bytes });
    };
    const finish = result => Object.assign(job, result, { finished_at: new Date().toISOString() });
    Promise.resolve().then(() => execute(progress)).then(
      result => finish({ status: 'completed', result }),
      error => finish({ status: 'failed', error: describeError(error) }),
    );
    return { ...job };
  }

  inspect(id) {
    this.#prune();
    if (!id) return { transfers: [...this.#jobs.values()].reverse().slice(0, 20).map(job => ({ ...job })) };
    const job = this.#jobs.get(id);
    if (!job) throw new UserError('Transfer not found. Background results expire after an hour or server restart.');
    return { ...job };
  }
}
