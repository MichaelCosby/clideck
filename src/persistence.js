const {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} = require('fs');
const { homedir } = require('os');
const { isAbsolute, join } = require('path');
const { ensurePrivateDataDir } = require('./private-data-dir');
const { SEQUENCE_OVERHANG, modePreamble, normalizeModes, scanModes } = require('./terminal-modes');

const DEFAULT_DATA_DIR = join(homedir(), '.clideck-next');
const BLOCK_BYTES = 64 * 1024;
const DEFAULT_HISTORY_LIMIT = 2 * 1024 * 1024;
const SAFE_SESSION_ID = /^[a-zA-Z0-9_-]+$/;
const MAX_SESSION_ASSETS = 20;
const MAX_TURN_MARKS = 256;
const WRITE_RETRY_MS = 10_000;

function validDimension(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function normalizeAssets(value) {
  const assets = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return assets;
  for (const [key, raw] of Object.entries(value).slice(0, MAX_SESSION_ASSETS)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const id = String(raw.id || key);
    const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const path = typeof raw.path === 'string' ? raw.path : '';
    const mime = typeof raw.mime === 'string' ? raw.mime.trim().toLowerCase() : '';
    if (!SAFE_SESSION_ID.test(id) || id !== key || !kind || kind.length > 160
      || !name || name.length > 255 || name.includes('\0')) continue;
    if (path && isAbsolute(path) && !path.includes('\0')) {
      assets[id] = {
        id,
        kind,
        name,
        path,
        ...(mime && { mime }),
        ...(raw.scope === 'user' && { scope: 'user' }),
      };
    } else if (raw.payload === true) {
      assets[id] = { id, kind, name, payload: true, ...(mime && { mime }) };
      if (typeof raw.sourcePath === 'string' && isAbsolute(raw.sourcePath)) assets[id].sourcePath = raw.sourcePath;
    }
    if (assets[id] && raw.agentInitiated === true) assets[id].agentInitiated = true;
  }
  return assets;
}

function cloneEntry(entry) {
  const clone = { ...entry };
  if (entry.assets) {
    clone.assets = Object.fromEntries(Object.entries(entry.assets).map(([id, asset]) => [
      id,
      { ...asset },
    ]));
  }
  return clone;
}

function normalizeEntry(value) {
  if (!value || typeof value !== 'object' || !SAFE_SESSION_ID.test(String(value.id || ''))) return null;
  if (!value.provider || !value.cwd) return null;
  const assets = normalizeAssets(value.assets);
  return {
    id: String(value.id),
    provider: String(value.provider),
    name: typeof value.name === 'string' ? value.name.trim() : '',
    cwd: String(value.cwd),
    cols: validDimension(value.cols, 120),
    rows: validDimension(value.rows, 40),
    muted: value.muted === true,
    readAloud: value.readAloud === true,
    ...(Object.keys(assets).length && { assets }),
    createdAt: value.createdAt || new Date().toISOString(),
    lastActive: value.lastActive || value.createdAt || new Date().toISOString(),
    ...(value.lastFinal && { lastFinal: String(value.lastFinal) }),
    ...(Number(value.lastAgentAt) > 0 && { lastAgentAt: Number(value.lastAgentAt) }),
    ...(value.resumeHandle && { resumeHandle: String(value.resumeHandle) }),
    ...(value.unused === true && { unused: true }),
    ...(typeof value.modelId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/.test(value.modelId) && { modelId: value.modelId }),
    ...(typeof value.requestedModel === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/.test(value.requestedModel) && { requestedModel: value.requestedModel }),
    ...(value.transcriptPath && { transcriptPath: String(value.transcriptPath) }),
    ...(value.commandId && { commandId: String(value.commandId) }),
    ...(value.commandLabel && { commandLabel: String(value.commandLabel) }),
    ...(Object.prototype.hasOwnProperty.call(value, 'projectId') && {
      projectId: value.projectId ? String(value.projectId) : null,
    }),
  };
}

function readRegistry(path) {
  const text = readFileSync(path, 'utf8');
  const values = JSON.parse(text);
  if (!Array.isArray(values)) throw new Error('Session registry must be an array.');
  const entries = values.map(normalizeEntry);
  if (entries.some((entry) => !entry) || new Set(entries.map((entry) => entry.id)).size !== entries.length) {
    throw new Error('Session registry contains invalid or duplicate sessions.');
  }
  return { text, entries };
}

// Writes buffers one after another, so a large history is never joined into one allocation first.
function writeChunks(path, chunks, options) {
  const fd = openSync(path, 'w', options?.mode ?? 0o666);
  try {
    for (const chunk of chunks) {
      for (let done = 0; done < chunk.length;) done += writeSync(fd, chunk, done, chunk.length - done);
    }
  } finally {
    closeSync(fd);
  }
}

// A failed write (a full disk) leaves no half-written temporary file behind.
function writeAtomic(path, data, options) {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    if (Array.isArray(data)) writeChunks(temporary, data, options);
    else writeFileSync(temporary, data, options);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function writeRegistry(path, text) {
  writeAtomic(path, text, { mode: 0o600 });
}

// The last `limit` bytes of a session's output, plus where each user prompt began (turn marks, as absolute
// byte offsets into everything ever appended) and the terminal modes in force where the kept bytes begin.
class ByteTail {
  constructor(limit, initial = Buffer.alloc(0), meta = null) {
    this.limit = limit;
    this.chunks = [];
    this.block = null;
    this.blockUsed = 0;
    this.length = 0;
    this.total = 0;
    this.marks = [];
    this.baseModes = {};
    this.append(initial);
    // Saved marks only describe this exact buffer; after a crash between the two writes, start without them.
    if (meta && meta.length === this.length && Number.isSafeInteger(meta.total) && meta.total >= this.length) {
      this.total = meta.total;
      this.baseModes = normalizeModes(meta.modes);
      this.marks = (Array.isArray(meta.marks) ? meta.marks : [])
        .filter((mark) => Number.isSafeInteger(mark) && mark >= this.start && mark <= this.total).slice(-MAX_TURN_MARKS);
    }
  }

  get start() {
    return this.total - this.length;
  }

  // Bytes are copied into 64 KB blocks of our own (not Node's shared 8 KB pool, where one small chunk would keep
  // a whole slab alive) and the kept chunks are views into them. Once full, trimming only moves views along: a
  // steady stream of output allocates one block per 64 KB and nothing per append.
  append(value) {
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value || ''));
    if (!buffer.length) return;
    this.total += buffer.length;
    if (buffer.length >= this.limit) {
      const dropped = [...this.chunks, buffer.subarray(0, buffer.length - this.limit)];
      const kept = Buffer.allocUnsafeSlow(this.limit);
      buffer.copy(kept, 0, buffer.length - this.limit);
      this.chunks = [kept];
      this.block = null;
      this.length = this.limit;
      this.dropped(dropped);
      return;
    }
    this.copyIn(buffer);
    this.length += buffer.length;
    const dropped = [];
    while (this.chunks.length > 1 && this.length - this.chunks[0].length >= this.limit) {
      const chunk = this.chunks.shift();
      this.length -= chunk.length;
      dropped.push(chunk);
    }
    if (this.length > this.limit) {
      const overflow = this.length - this.limit;
      dropped.push(this.chunks[0].subarray(0, overflow));
      this.chunks[0] = this.chunks[0].subarray(overflow);
      this.length = this.limit;
    }
    if (dropped.length) this.dropped(dropped);
  }

  copyIn(buffer) {
    let offset = 0;
    while (offset < buffer.length) {
      if (!this.block || this.blockUsed >= BLOCK_BYTES) {
        this.block = Buffer.allocUnsafeSlow(BLOCK_BYTES);
        this.blockUsed = 0;
      }
      const count = Math.min(buffer.length - offset, BLOCK_BYTES - this.blockUsed);
      buffer.copy(this.block, this.blockUsed, offset, offset + count);
      const last = this.chunks[this.chunks.length - 1];
      const continues = last && last.buffer === this.block.buffer
        && last.byteOffset + last.length === this.block.byteOffset + this.blockUsed;
      if (continues) this.chunks[this.chunks.length - 1] = this.block.subarray(last.byteOffset - this.block.byteOffset, this.blockUsed + count);
      else this.chunks.push(this.block.subarray(this.blockUsed, this.blockUsed + count));
      this.blockUsed += count;
      offset += count;
    }
  }

  // Carry the mode changes in trimmed bytes forward, so a replay of what is left can restore them.
  dropped(parts) {
    const removed = Buffer.concat(parts);
    const overhang = this.bytes(0, SEQUENCE_OVERHANG);
    this.baseModes = scanModes(this.baseModes, Buffer.concat([removed, overhang]).toString('latin1'), removed.length);
    const start = this.start;
    if (this.marks.length && this.marks[0] < start) this.marks = this.marks.filter((mark) => mark >= start);
  }

  mark(offset) {
    const last = this.marks.length ? this.marks[this.marks.length - 1] : this.start;
    const at = Math.min(this.total, Math.max(this.start, last, offset));
    if (this.marks.length && at === last) return;
    this.marks.push(at);
    if (this.marks.length > MAX_TURN_MARKS) this.marks.shift();
  }

  // Kept bytes [from, to). Only what the range covers is copied, and nothing when it sits inside one chunk.
  bytes(from, to) {
    from = Math.max(0, from);
    to = Math.min(this.length, to);
    if (to <= from) return Buffer.alloc(0);
    const parts = [];
    let position = 0;
    for (const chunk of this.chunks) {
      const end = position + chunk.length;
      if (end > from && position < to) parts.push(chunk.subarray(Math.max(0, from - position), Math.min(chunk.length, to - position)));
      position = end;
      if (position >= to) break;
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts, to - from);
  }

  buffer() {
    return this.bytes(0, this.length);
  }

  // Terminal modes in force `offset` bytes into the kept buffer.
  modesAt(offset) {
    if (offset <= 0) return this.baseModes;
    return scanModes(this.baseModes, this.bytes(0, offset + SEQUENCE_OVERHANG).toString('latin1'), offset);
  }

  // Terminal modes in force at the end of the output, scanning only what arrived since the last call. Replaying
  // a few already-counted bytes again is harmless (same changes, same order) and catches a sequence that was
  // incomplete last time.
  currentModes() {
    if (this.modesScanned === this.total && this.modes) return this.modes;
    const resume = this.modes && this.modesScanned >= this.start;
    const from = resume ? Math.max(0, this.modesScanned - this.start - SEQUENCE_OVERHANG) : 0;
    this.modes = scanModes(resume ? this.modes : this.baseModes, this.bytes(from, this.length).toString('latin1'));
    this.modesScanned = this.total;
    return this.modes;
  }

  toString(offset = 0) {
    const buffer = this.bytes(Math.max(0, Math.min(offset, this.length)), this.length);
    let start = 0;
    while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
    return buffer.subarray(start).toString('utf8');
  }

  meta() {
    return { length: this.length, total: this.total, marks: this.marks, modes: this.baseModes };
  }
}

class SessionPersistence {
  constructor(options = {}) {
    this.dataDir = options.dataDir || DEFAULT_DATA_DIR;
    this.historyDir = join(this.dataDir, 'history');
    this.registryPath = join(this.dataDir, 'sessions.json');
    this.backupPath = join(this.dataDir, 'sessions.backup.json');
    this.lastRegistry = '';
    this.historyLimit = Math.max(1, Number(options.historyLimit || DEFAULT_HISTORY_LIMIT));
    this.debounceMs = Math.max(0, Number(options.debounceMs ?? 250));
    this.now = options.now || (() => new Date().toISOString());
    // A write that fails (a full disk) is reported and retried; it never throws out of a timer or a session
    // event, where it would end the engine and every agent with it.
    this.onWriteError = options.onWriteError || (() => {});
    this.onWriteOk = options.onWriteOk || (() => {});
    this.retryMs = Math.max(1, Number(options.retryMs ?? WRITE_RETRY_MS));
    this.writeFailing = false;
    this.retryTimer = null;
    this.unsavedHistory = new Set();
    this.entries = new Map();
    this.history = new Map();
    this.historyTimers = new Map();
    this.registryTimer = null;
    this.closed = false;
    ensurePrivateDataDir(this.dataDir);
    mkdirSync(this.historyDir, { recursive: true });
    this.loadRegistry();
  }

  loadRegistry() {
    let registry;
    try {
      registry = readRegistry(this.registryPath);
    } catch {
      try {
        registry = readRegistry(this.backupPath);
      } catch {
        const hasSavedData = ['history', 'transcripts', 'assets'].some((name) => {
          try { return readdirSync(join(this.dataDir, name)).length > 0; } catch { return false; }
        });
        if (!existsSync(this.registryPath) && !existsSync(this.backupPath) && !hasSavedData) return;
        throw new Error(`Cannot read session registry or recovery copy in ${this.dataDir}. Saved data was left untouched; restore sessions.json from a backup before restarting.`);
      }
      if (existsSync(this.registryPath)) {
        renameSync(this.registryPath, `${this.registryPath}.corrupt-${Date.now()}`);
      }
      writeRegistry(this.registryPath, registry.text);
      console.warn('Recovered CliDeck sessions from sessions.backup.json.');
    }
    this.lastRegistry = registry.text;
    for (const entry of registry.entries) this.entries.set(entry.id, entry);
  }

  list() {
    return [...this.entries.values()].map(cloneEntry);
  }

  get(id) {
    const entry = this.entries.get(String(id));
    return entry ? cloneEntry(entry) : null;
  }

  has(id) {
    return this.entries.has(String(id));
  }

  historyPath(id) {
    if (!SAFE_SESSION_ID.test(String(id || ''))) return null;
    return join(this.historyDir, `${id}.raw`);
  }

  historyMetaPath(id) {
    const path = this.historyPath(id);
    return path && path.replace(/\.raw$/, '.marks.json');
  }

  removeHistoryFiles(id) {
    for (const path of [this.historyPath(id), this.historyMetaPath(id)]) if (path) rmSync(path, { force: true });
  }

  // `throwOnError`: a caller that must undo its change when the save fails (a restore) gets the error.
  saveRegistry({ throwOnError = false } = {}) {
    if (this.closed) return;
    clearTimeout(this.registryTimer);
    this.registryTimer = null;
    const text = `${JSON.stringify(this.list(), null, 2)}\n`;
    if (text === this.lastRegistry && existsSync(this.backupPath)) return;
    try {
      writeRegistry(this.backupPath, this.lastRegistry || text);
      writeRegistry(this.registryPath, text);
    } catch (error) {
      if (throwOnError) throw error;
      this.writeFailed(error);
      return;
    }
    this.lastRegistry = text;
    this.writeSucceeded();
  }

  writeFailed(error) {
    this.writeFailing = true;
    this.onWriteError(error);
    if (this.retryTimer || this.closed) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.flush();
    }, this.retryMs);
    this.retryTimer.unref?.();
  }

  writeSucceeded() {
    if (!this.writeFailing || this.unsavedHistory.size) return;
    if (this.lastRegistry !== `${JSON.stringify(this.list(), null, 2)}\n`) return;
    this.writeFailing = false;
    this.onWriteOk();
  }

  scheduleRegistry() {
    if (this.closed) return;
    clearTimeout(this.registryTimer);
    this.registryTimer = setTimeout(() => this.saveRegistry(), this.debounceMs);
    this.registryTimer.unref?.();
  }

  // Restore definitions only. Never register over a session: register clears its history.
  importMissing(values) {
    const entries = values.map(normalizeEntry);
    if (entries.some((entry) => !entry)) throw new Error('Invalid sessions in backup.');
    const added = entries.filter((entry) => !this.entries.has(entry.id));
    for (const entry of added) this.entries.set(entry.id, entry);
    try {
      this.saveRegistry({ throwOnError: true });
    } catch (error) {
      for (const entry of added) this.entries.delete(entry.id);
      throw error;
    }
    return added.map(cloneEntry);
  }

  register(session) {
    const timestamp = this.now();
    const entry = {
      id: session.id,
      provider: session.provider.id,
      name: session.name || '',
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      muted: session.muted === true,
      readAloud: session.readAloud === true,
      createdAt: timestamp,
      lastActive: timestamp,
      ...(session.unused === true && { unused: true }),
      // The model chosen at creation, for a session reopened before its first message.
      ...(session.launchOptions?.model && !session.resumeHandle && { requestedModel: session.launchOptions.model }),
      ...(session.commandId && {
        commandId: session.commandId,
        commandLabel: session.commandLabel || '',
      }),
      ...(Object.prototype.hasOwnProperty.call(session, 'projectId') && {
        projectId: session.projectId || null,
      }),
    };
    this.entries.set(entry.id, entry);
    this.history.set(entry.id, new ByteTail(this.historyLimit));
    this.removeHistoryFiles(entry.id);
    this.saveRegistry();
    return { ...entry };
  }

  update(id, fields, immediate = false) {
    if (this.closed) return;
    const entry = this.entries.get(String(id));
    if (!entry) return;
    Object.assign(entry, fields);
    if (immediate) this.saveRegistry();
    else this.scheduleRegistry();
  }

  setAssets(id, assets) {
    if (this.closed) return;
    const entry = this.entries.get(String(id));
    if (!entry) return;
    const normalized = normalizeAssets(assets);
    if (Object.keys(normalized).length) entry.assets = normalized;
    else delete entry.assets;
    this.saveRegistry();
  }

  touch(id, fields = {}) {
    this.update(id, { ...fields, lastActive: this.now() });
  }

  recordFinal(id, text, timestamp = Date.now()) {
    const value = String(text || '').trim();
    if (value) this.touch(id, {
      lastFinal: value,
      lastAgentAt: Number(timestamp) || Date.now(),
    });
  }

  recordResumeMetadata(id, metadata = {}) {
    const entry = this.entries.get(String(id));
    if (!entry) return;
    const resumeHandle = String(metadata.handle || '').trim();
    const transcriptPath = String(metadata.transcriptPath || '').trim();
    if (!resumeHandle && !transcriptPath) return;
    if ((!resumeHandle || entry.resumeHandle === resumeHandle)
      && (!transcriptPath || entry.transcriptPath === transcriptPath)) return;
    this.update(id, {
      ...(resumeHandle && { resumeHandle }),
      ...(transcriptPath && { transcriptPath }),
      lastActive: this.now(),
    }, true);
  }

  readHistory(id) {
    const key = String(id);
    if (this.history.has(key)) return this.history.get(key);
    const path = this.historyPath(key);
    let buffer = Buffer.alloc(0);
    let meta = null;
    try {
      if (path && existsSync(path)) buffer = readFileSync(path);
    } catch {}
    try {
      const metaPath = this.historyMetaPath(key);
      if (buffer.length && metaPath && existsSync(metaPath)) meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    } catch {}
    const tail = new ByteTail(this.historyLimit, buffer, meta);
    this.history.set(key, tail);
    return tail;
  }

  // Everything kept; once older output has been trimmed, led by the terminal modes the trimmed part set.
  historyTail(id) {
    const tail = this.readHistory(id);
    return `${tail.start > 0 ? modePreamble(tail.baseModes) : ''}${tail.toString()}`;
  }

  // The output from the `prompts`-th last user prompt on, so opening a session can show the end first.
  // partial: older output exists that this window leaves out.
  historyWindow(id, prompts) {
    const tail = this.readHistory(id);
    const count = Number(prompts);
    if (!Number.isInteger(count) || count < 1 || tail.marks.length < count) {
      return { data: this.historyTail(id), partial: false };
    }
    const offset = tail.marks[tail.marks.length - count] - tail.start;
    const modes = offset > 0 ? tail.modesAt(offset) : null;
    // A full-screen app (alternate screen) only patches what changed, so a replay from the middle paints
    // fragments on a blank screen; send everything instead.
    if (!modes || modes[1049]) return { data: this.historyTail(id), partial: false };
    return { data: `\x1b[0m${modePreamble(modes)}${tail.toString(offset)}`, partial: true };
  }

  currentModes(id) {
    return this.readHistory(id).currentModes();
  }

  // A user prompt began `back` bytes before the end of the output recorded so far.
  markTurn(id, back = 0) {
    if (this.closed || !this.entries.has(String(id))) return;
    const key = String(id);
    const tail = this.readHistory(key);
    tail.mark(tail.total - Math.max(0, Number(back) || 0));
    this.scheduleHistoryFlush(key);
  }

  appendHistory(id, data) {
    if (this.closed || !this.entries.has(String(id))) return;
    const key = String(id);
    this.readHistory(key).append(data);
    this.touch(key);
    this.scheduleHistoryFlush(key);
  }

  scheduleHistoryFlush(key) {
    clearTimeout(this.historyTimers.get(key));
    const timer = setTimeout(() => this.flushHistory(key), this.debounceMs);
    timer.unref?.();
    this.historyTimers.set(key, timer);
  }

  flushHistory(id) {
    if (this.closed) return;
    const key = String(id);
    clearTimeout(this.historyTimers.get(key));
    this.historyTimers.delete(key);
    const path = this.historyPath(key);
    const history = this.history.get(key);
    if (!path || !history) return;
    try {
      writeAtomic(path, history.chunks);
      writeAtomic(this.historyMetaPath(key), JSON.stringify(history.meta()));
    } catch (error) {
      this.unsavedHistory.add(key);
      this.writeFailed(error);
      return;
    }
    this.unsavedHistory.delete(key);
    this.writeSucceeded();
  }

  // The model a session was last using, for its next resume.
  recordModel(id, modelId) {
    const entry = this.entries.get(String(id));
    if (!entry || !modelId || entry.modelId === modelId) return;
    this.update(id, { modelId });
  }

  markClosed(session) {
    this.update(session.id, {
      cols: session.cols,
      rows: session.rows,
      ...(session.modelId && { modelId: session.modelId }),
      lastActive: this.now(),
    }, true);
    this.flushHistory(session.id);
    // A closed session's output is on disk; readHistory loads it again if anyone opens or appends to it. Keeping
    // up to 2 MiB per dormant session in memory for the engine's lifetime is not worth it.
    if (!this.unsavedHistory.has(String(session.id))) this.history.delete(String(session.id));
  }

  remove(id) {
    if (this.closed) return false;
    const key = String(id);
    if (!this.entries.delete(key)) return false;
    clearTimeout(this.historyTimers.get(key));
    this.historyTimers.delete(key);
    this.history.delete(key);
    this.unsavedHistory.delete(key);
    this.removeHistoryFiles(key);
    this.saveRegistry();
    return true;
  }

  flush() {
    if (this.closed) return;
    this.saveRegistry();
    for (const id of this.history.keys()) this.flushHistory(id);
  }

  close() {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    clearTimeout(this.registryTimer);
    clearTimeout(this.retryTimer);
    for (const timer of this.historyTimers.values()) clearTimeout(timer);
    this.historyTimers.clear();
  }
}

module.exports = {
  DEFAULT_DATA_DIR,
  DEFAULT_HISTORY_LIMIT,
  SessionPersistence,
};
