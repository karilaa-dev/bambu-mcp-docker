import { setTimeout as delay } from 'node:timers/promises';
import { cameraProtocols, openCamera, streamPath } from './protocol/camera.mjs';
import { loadPrinterIssuer } from './protocol/tls.mjs';
import { describeError, UserError } from './errors.mjs';

class Liveview {
  ended = false;
  #source;
  #latest;
  #waiting;
  #idle;

  constructor(target, options, previous) {
    this.target = target;
    this.options = options;
    this.done = this.#run(previous);
  }

  matches(target) {
    return !this.ended && this.target.ip === target.ip && this.target.accessCode === target.accessCode
      && streamPath(this.target.reportedUrl) === streamPath(target.reportedUrl);
  }

  #armIdle() {
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => this.stop(), this.options.idleMs);
  }

  frame(fresh) {
    clearTimeout(this.#idle);
    if (!fresh && this.#latest && Date.now() - this.#latest.at < this.options.maxAgeMs) {
      // Another caller may already be waiting for a newer frame.
      if (!this.#waiting) this.#armIdle();
      return Promise.resolve(this.#latest);
    }
    // One shared waiter even if many stateless MCP requests arrive at once.
    this.#waiting ??= Promise.withResolvers();
    return this.#waiting.promise;
  }

  stop(reason = new UserError('Camera stream closed. Request a new frame.')) {
    if (!this.ended) {
      this.ended = true;
      clearTimeout(this.#idle);
      this.#latest = undefined;
      this.#waiting?.reject(reason);
      this.#waiting = undefined;
      this.#source?.stop();
    }
    return this.done;
  }

  async #run(previous) {
    // Include the old socket's close event (or child process exit) and the
    // cooldown before opening a slot, even across access-code changes.
    await previous;
    const { open, timeoutMs, cooldownMs } = this.options;
    const protocols = cameraProtocols(this.target);
    let failures = 0, protocol = 0, receivedFrame = false, checkedIssuer = false;
    while (!this.ended) {
      let timeout, failure;
      const watchdog = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => {
          failure = new UserError('Camera frame timed out.');
          this.#latest = undefined;
          this.#source.stop();
        }, timeoutMs);
      };
      try {
        this.#source = open(this.target, protocols[protocol], jpeg => {
          if (this.ended || failure) return;
          // Once we know the protocol, reconnect with that same one.
          // Each recovery gets a new retry budget after a good frame.
          failures = 0;
          checkedIssuer = false;
          receivedFrame = true;
          watchdog();
          this.#latest = { jpeg, at: Date.now() };
          if (this.#waiting) {
            this.#waiting.resolve(this.#latest);
            this.#waiting = undefined;
            this.#armIdle();
          }
        });
        watchdog();
        const reason = await this.#source.closed;
        failure ??= reason;
      } catch (err) { failure = err; }
      clearTimeout(timeout);
      this.#source = undefined;
      this.#latest = undefined;
      // A missing certificate chain is independent of protocol detection.
      // Give a verified issuer one chance even if the first JPEG probe failed.
      const missingIssuer = ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'].includes(failure?.code);
      if (!this.ended && this.#waiting && missingIssuer && !checkedIssuer) {
        checkedIssuer = true;
        if (await loadPrinterIssuer(this.target).catch(() => false)) {
          await delay(cooldownMs);
          continue;
        }
      }
      if (!this.ended && (!this.#waiting || missingIssuer || ++failures >= 2)) {
        const detail = failure ? describeError(failure) : 'Camera disconnected.';
        this.stop(new UserError(`${detail} Check LAN Liveview, the access code and other active camera clients.`));
      } else if (!this.ended && !receivedFrame) {
        protocol = (protocol + 1) % protocols.length;
      }
      await delay(cooldownMs);
    }
  }
}

export class CameraPool {
  #sessions = new Map();
  #addresses = new Map();
  #closed = false;

  constructor({ open = openCamera, idleMs = 30_000, timeoutMs = 12_000, maxAgeMs = 1000, cooldownMs = 1000 } = {}) {
    this.options = { open, idleMs, timeoutMs, maxAgeMs, cooldownMs };
  }

  capture(target, fresh = false) {
    if (this.#closed) throw new UserError('Camera service is shutting down.');
    const { serial, ip } = target;
    const current = this.#sessions.get(serial);
    if (current?.matches(target)) return current.frame(fresh);
    // A printer can change addresses while its old socket is still closing.
    // Keep that IP reserved through teardown and the cooldown as well.
    const owner = this.#addresses.get(ip);
    if (owner && owner.target.serial !== serial) {
      throw new UserError('Camera address is already in use by another printer.');
    }
    const liveview = new Liveview(target, this.options, current?.stop());
    this.#sessions.set(serial, liveview);
    this.#addresses.set(ip, liveview);
    liveview.done.then(() => {
      if (this.#sessions.get(serial) === liveview) this.#sessions.delete(serial);
      if (this.#addresses.get(ip) === liveview) this.#addresses.delete(ip);
    });
    return liveview.frame(fresh);
  }

  release(serial) { return this.#sessions.get(serial)?.stop(); }

  async close() {
    this.#closed = true;
    await Promise.all([...this.#sessions.values()].map(session => session.stop()));
  }
}
