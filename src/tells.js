const fs = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');

const MAX_WAIT_MS = 4 * 60 * 60 * 1000;
const RETRY_MS = 5000;
// How long the sending command waits for a delivery in progress before it reports the message as queued.
const REPLY_WAIT_MS = 20_000;
const MAX_TEXT = 100_000;
const MAX_PER_TARGET = 50;
const MAX_RECEIPTS = 20;
const MAX_BYTES = 16 * 1024 * 1024;

const isText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0');

// One-way messages between sessions (clideck tell). Each is on disk before anything is typed, and a target's
// messages go in the order they were sent. A delivery cut short is never repeated: it is reported as uncertain.
class Tells {
  constructor({ dataDir, deliver, onDelivered = () => {}, onFailed = () => {}, now = Date.now, maxWaitMs = MAX_WAIT_MS, retryMs = RETRY_MS, replyWaitMs = REPLY_WAIT_MS }) {
    this.path = join(dataDir, 'tells.json');
    Object.assign(this, { deliver, onDelivered, onFailed, now, maxWaitMs, retryMs, replyWaitMs });
    this.rows = []; this.receipts = []; this.pumps = new Map();
    this.started = false; this.timer = null; this.error = ''; this.controller = new AbortController();
    try {
      if (fs.statSync(this.path).size > MAX_BYTES) throw Error('file too large');
      const saved = JSON.parse(fs.readFileSync(this.path, 'utf8'));
      const valid = saved.version === 1 && Array.isArray(saved.rows) && Array.isArray(saved.receipts)
        && saved.rows.every((row) => isText(row?.id, 100) && isText(row.sessionId, 200) && isText(row.fromId, 200)
          && isText(row.message, MAX_TEXT * 2) && typeof row.to === 'string' && typeof row.preview === 'string'
          && Number.isSafeInteger(row.queuedAt) && ['pending', 'delivering'].includes(row.pending?.phase))
        && saved.receipts.every((row) => isText(row?.fromId, 200) && isText(row.text, 2000));
      if (!valid) throw Error('invalid format');
      // The command that sent it is gone, so its sender hears about it as for any queued message.
      this.rows = saved.rows.map((row) => ({ ...row, queued: true }));
      this.receipts = saved.receipts;
    } catch (error) {
      if (error.code !== 'ENOENT') this.error = 'Cannot read tells.json, so messages cannot be queued; the file was left unchanged. Nothing was sent.';
    }
  }

  save() {
    if (this.error) throw Error(this.error);
    const temp = `${this.path}.${process.pid}.tmp`;
    try {
      const data = JSON.stringify({ version: 1, rows: this.rows, receipts: this.receipts });
      if (Buffer.byteLength(data) > MAX_BYTES) throw Error('storage limit');
      const fd = fs.openSync(temp, 'w', 0o600);
      try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temp, this.path);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch {}
      throw Error(`Cannot save the message queue (${error.message}).`);
    }
  }

  trySave() {
    try { this.save(); } catch (error) { console.error(`clideck tell: ${error.message}`); }
  }

  // Resolves to { state: 'delivered' | 'queued' | 'failed', message }.
  async submit({ sessionId, fromId, to, message, preview }) {
    if (!isText(message, MAX_TEXT * 2)) throw Error('The message is empty or too long. Nothing was sent.');
    if (this.rows.filter((row) => row.sessionId === sessionId).length >= MAX_PER_TARGET) {
      throw Error(`${MAX_PER_TARGET} messages are already waiting for this session. Nothing was sent.`);
    }
    const row = { id: randomUUID(), sessionId, fromId, to, message, preview, queuedAt: this.now(), steer: true, yieldToPlugin: true, pending: { phase: 'pending' } };
    this.rows.push(row);
    try { this.save(); } catch (error) {
      this.rows = this.rows.filter((other) => other !== row);
      throw Error(`${error.message} Nothing was sent.`);
    }
    let timer;
    await Promise.race([this.pump(sessionId), new Promise((resolve) => { timer = setTimeout(resolve, this.replyWaitMs); })]);
    clearTimeout(timer);
    if (row.outcome) return row.outcome;
    row.queued = true;
    return { state: 'queued', message: row.reason || 'Earlier messages to this session are still being delivered.' };
  }

  pump(sessionId) {
    if (!this.pumps.has(sessionId)) {
      this.pumps.set(sessionId, this.drain(sessionId).finally(() => { this.pumps.delete(sessionId); this.schedule(); }));
    }
    return this.pumps.get(sessionId);
  }

  async drain(sessionId) {
    while (this.started) {
      const row = this.rows.find((other) => other.sessionId === sessionId);
      if (!row || !await this.attempt(row)) return;
    }
  }

  // True when the message is finished with, one way or the other.
  async attempt(row) {
    if (row.pending.phase === 'delivering') {
      return this.finish(row, 'failed', 'CliDeck stopped while typing it in, so it may or may not have arrived. Check the session before sending it again.');
    }
    if (this.now() - row.queuedAt >= this.maxWaitMs) {
      return this.finish(row, 'failed', `It was not delivered in ${Math.round(this.maxWaitMs / 3_600_000)} hours. Last reason: ${row.reason || 'the session was not free.'}`);
    }
    const checkpoint = (patch) => {
      if (!this.rows.includes(row) || !this.started) throw Error('The message was withdrawn.');
      const before = row.pending;
      row.pending = { ...before, ...patch };
      try { this.save(); } catch (error) { row.pending = before; throw error; }
    };
    let result;
    try {
      result = await this.deliver(row, { commit: () => checkpoint({ phase: 'delivering' }), checkpoint, signal: this.controller.signal, message: row.message });
    } catch (error) { result = { state: 'waiting', message: error.message }; }
    if (!this.rows.includes(row)) return true;
    if (result.state === 'sent') return this.finish(row, 'delivered', result.message);
    if (row.pending.phase === 'delivering') return this.finish(row, 'failed', 'Typing it in was interrupted, so it may or may not have arrived. Check the session before sending it again.');
    if (result.state === 'error') return this.finish(row, 'failed', result.message);
    row.reason = result.message;
    return false;
  }

  finish(row, state, message) {
    row.outcome = { state, message };
    this.rows = this.rows.filter((other) => other !== row);
    const waitedMs = this.now() - row.queuedAt;
    // A sender whose command is still waiting reads the outcome there.
    if (row.queued && state === 'failed') this.onFailed(row, message);
    if (row.queued && state === 'delivered') {
      const text = `Your queued message to ${row.to} was delivered after ${waitedMs < 90_000 ? `${Math.round(waitedMs / 1000)} seconds` : `${Math.round(waitedMs / 60_000)} minutes`}: ${JSON.stringify(row.preview)}`;
      const others = this.receipts.filter((receipt) => receipt.fromId !== row.fromId);
      const own = this.receipts.filter((receipt) => receipt.fromId === row.fromId);
      this.receipts = [...others, ...[...own, { fromId: row.fromId, text: text.slice(0, 2000) }].slice(-MAX_RECEIPTS)];
    }
    this.trySave();
    this.onDelivered(row, state, waitedMs);
    return true;
  }

  // Delivery notes for a sender, handed over once with its next turn.
  takeReceipts(sessionId) {
    const own = this.receipts.filter((receipt) => receipt.fromId === sessionId);
    if (!own.length) return [];
    this.receipts = this.receipts.filter((receipt) => receipt.fromId !== sessionId);
    this.trySave();
    return own.map((receipt) => receipt.text);
  }

  sessionReady(sessionId) {
    if (this.started && this.rows.some((row) => row.sessionId === sessionId)) this.pump(sessionId);
  }

  removeSession(sessionId) {
    const waiting = this.rows.filter((row) => row.sessionId === sessionId);
    if (!waiting.length && !this.receipts.some((receipt) => receipt.fromId === sessionId)) return;
    this.receipts = this.receipts.filter((receipt) => receipt.fromId !== sessionId);
    for (const row of waiting) this.finish(row, 'failed', 'The session was deleted.');
    this.trySave();
  }

  start() { this.started = true; this.schedule(0); }

  schedule(delay = this.retryMs) {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.started || !this.rows.length) return;
    this.timer = setTimeout(() => { for (const id of new Set(this.rows.map((row) => row.sessionId))) this.pump(id); }, delay);
    this.timer.unref?.();
  }

  close() {
    this.started = false;
    clearTimeout(this.timer);
    this.controller.abort();
    return this.pumps.size ? Promise.all(this.pumps.values()) : undefined;
  }
}

module.exports = { MAX_TELL_TEXT: MAX_TEXT, Tells };
