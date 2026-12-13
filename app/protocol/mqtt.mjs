import { randomInt } from 'node:crypto';
import { connect } from 'mqtt';
import { printerTLS } from './tls.mjs';
import { describeError, publicReport, UserError } from '../errors.mjs';

// Keep sequence numbers unique across printers and reconnects.
let sequence = randomInt(100_000, 1_000_000_000);
function nextSequence() {
  sequence = (sequence + 1) % 2_000_000_000;
  return String(sequence);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function mergeReport(previous, patch) {
  const result = { ...previous };
  for (const [key, value] of Object.entries(patch)) {
    if (['constructor', 'prototype', '__proto__'].includes(key)) continue;
    result[key] = isObject(value) && isObject(result[key]) ? mergeReport(result[key], value) : value;
  }
  return result;
}

function connectionError(err) {
  if (err?.code === 4 || err?.code === 5 || err?.code === 134 || err?.code === 135) {
    return new UserError('MQTT login rejected. Check the printer access code.');
  }
  return new UserError('MQTT connection failed. ' + describeError(err));
}

export class PrinterMqtt {
  connected = false;
  lastError;
  #pending = new Map();
  #opening;
  #retry;
  #failures = 0;
  #status;
  #updated = 0;
  #full = false;
  #closed = false;

  constructor(config, { persistent = true, timeoutMs = 10_000 } = {}) {
    this.config = config;
    this.persistent = persistent;
    this.timeoutMs = timeoutMs;
    this.reportTopic = `device/${config.deviceId}/report`;
    this.requestTopic = `device/${config.deviceId}/request`;
  }

  openSocket() {
    const { host, port, username, password, deviceId, ca } = this.config;
    return connect({
      host, port: port ?? 8883, username, password, protocol: 'mqtts',
      ...printerTLS(deviceId, ca),
      clean: true, keepalive: 30, connectTimeout: this.timeoutMs,
      // Only reconnect here. Never enqueue or replay a control command.
      reconnectPeriod: 0, queueQoSZero: false, resubscribe: false,
    });
  }

  connect() {
    if (this.#closed) return Promise.reject(new UserError('This printer connection has been closed.'));
    if (this.connected) return Promise.resolve();
    if (this.#opening) return this.#opening.promise;
    clearTimeout(this.#retry);
    const pending = this.#opening = Promise.withResolvers();
    pending.timer = setTimeout(() => this.#drop(new UserError('MQTT connection timed out.')), this.timeoutMs);
    try {
      const socket = this.client = this.openSocket();
      const fail = err => {
        if (this.client === socket) this.#drop(connectionError(err));
      };
      socket.on('error', fail);
      socket.once('close', () => fail(new Error()));
      socket.on('message', (topic, payload) => {
        if (this.client !== socket || topic !== this.reportTopic) return;
        try { this.#receive(JSON.parse(payload.toString())); }
        catch { /* Ignore malformed reports. Pending requests still have a deadline. */ }
      });
      socket.once('connect', () => {
        if (this.client !== socket) return;
        socket.subscribe(this.reportTopic, (err, grants) => {
          if (this.client !== socket) return;
          if (err || !grants?.length || grants.some(g => g.qos >= 128)) return fail(err ?? { code: 5 });
          this.connected = true;
          this.lastError = undefined;
          this.#failures = 0;
          clearTimeout(pending.timer);
          this.#opening = undefined;
          pending.resolve();
          if (this.persistent) this.requestStatus().catch(() => {});
        });
      });
    } catch (err) { this.#drop(connectionError(err)); }
    return pending.promise;
  }

  #drop(error) {
    const socket = this.client;
    this.client = undefined;
    this.connected = false;
    this.lastError = describeError(error);
    this.#status = undefined;
    this.#full = false;
    this.#updated = 0;
    if (this.#opening) {
      clearTimeout(this.#opening.timer);
      this.#opening.reject(error);
      this.#opening = undefined;
    }
    for (const pending of this.#pending.values()) pending.fail();
    socket?.end(true);
    if (!this.#closed && this.persistent) {
      const wait = Math.min(60_000, 2000 * 2 ** this.#failures++);
      this.#retry = setTimeout(() => this.connect().catch(() => {}), wait).unref();
    }
  }

  disconnect() {
    this.#closed = true;
    clearTimeout(this.#retry);
    this.#drop(new UserError('MQTT connection closed.'));
  }

  #receive(report) {
    if (!isObject(report)) return;
    const print = report.print;
    if (print?.command === 'push_status') {
      const full = Number(print.msg) === 0;
      this.#status = full ? print : mergeReport(this.#status, print);
      this.#updated = Date.now();
      // Older firmware can omit the full/delta flag altogether.
      if (full || print.msg == null) {
        this.#full = true;
        this.#pending.get('status')?.finish(this.cachedStatus());
      }
      return;
    }
    for (const [section, reply] of Object.entries(report)) {
      if (!isObject(reply) || !['string', 'number'].includes(typeof reply.sequence_id) || !/^\d+$/.test(reply.sequence_id)) continue;
      const waiting = this.#pending.get(String(reply.sequence_id));
      if (!waiting || waiting.section !== section || reply.command !== waiting.command) continue;
      if (/^(fail(?:ed|ure)?|error|reject(?:ed)?|denied)$/i.test(reply.result) || reply.result === false
        || Number(reply.err_code) || Number(reply.errno)) {
        const code = Number(reply.err_code) || Number(reply.errno) || Number(reply.reason);
        const hint = /auth|verification|sign|permission/i.test(String(reply.reason))
          ? ' Check printer authorization and Developer Mode.' : '';
        waiting.fail(new UserError(`Printer rejected ${section}.${reply.command}${code ? ' (' + code + ')' : ''}.${hint}`));
      } else {
        waiting.finish(publicReport(reply));
      }
    }
  }

  #send(section, command, params, status = false) {
    if (!this.connected) return Promise.reject(new UserError('LAN MQTT is offline.'));
    const id = nextSequence();
    const key = status ? 'status' : id;
    const payload = JSON.stringify({ [section]: { ...params, sequence_id: id, command } });
    const pending = Promise.withResolvers();
    const clear = () => {
      clearTimeout(timer);
      this.#pending.delete(key);
    };
    const finish = reply => { clear(); pending.resolve(reply); };
    const fail = err => {
      if (this.#pending.get(key) !== pending) return;
      clear();
      const hint = status || section === 'info' ? 'Check that the printer is online.'
        : 'Outcome unknown. Check printer status before repeating the command.';
      pending.reject(err ?? new UserError(`No confirmation for ${section}.${command} on LAN. ${hint}`));
    };
    const timer = setTimeout(fail, this.timeoutMs);
    this.#pending.set(key, Object.assign(pending, { section, command, finish, fail }));
    try {
      this.client.publish(this.requestTopic, payload, err => { if (err) fail(); });
    } catch { fail(); }
    return pending.promise;
  }

  command(section, command, params = {}) { return this.#send(section, command, params); }
  getVersion() { return this.command('info', 'get_version'); }
  requestStatus() {
    return this.#pending.get('status')?.promise ?? this.#send('pushing', 'pushall', {}, true);
  }
  cachedStatus() {
    if (!this.#status) return;
    return { ...this.#status, _cached_at: new Date(this.#updated).toISOString(), _age_seconds: Math.floor((Date.now() - this.#updated) / 1000) };
  }
  async status(fresh = false) {
    const snapshot = this.cachedStatus();
    if (!fresh && this.#full && snapshot && snapshot._age_seconds < 30) return snapshot;
    return this.requestStatus();
  }
}
