// The playback log: rates, costs and the model of a running player, kept on this device for the options page to export.
// It holds no page address, title or video URL. Each player writes chunks of its own, so tabs never share a key.
export const LOG_PREFIX = 'fcLog:';
export const LOG_COLUMNS = Object.freeze(['time', 'event', 'fps', 'target_fps', 'source_fps', 'source_size', 'frame_size', 'network_size',
  'quality', 'model', 'pair_ms', 'mid_ms', 'present_ms', 'factor', 'state', 'clamp', 'drops', 'display_hz', 'hold_rate',
  'gpu_busy', 'upscale', 'sharpness']);
const EVERY_MS = 5000;
const FLUSH_MS = 10000;
const CHUNK_ROWS = 120;
const MAX_CHUNKS = 100;
const KEEP_MS = 24 * 3600 * 1000;
const LOW_RATE = 0.9;
const LOW_SAMPLES = 2;
const SETTLE_MS = 3000;

const chunkTime = key => Number(key.slice(LOG_PREFIX.length).split(':')[0]);
export const logKeys = stored => Object.keys(stored).filter(key => key.startsWith(LOG_PREFIX)).sort((a, b) => chunkTime(a) - chunkTime(b));

export function expiredKeys(keys, now) {
  const kept = keys.filter(key => now - chunkTime(key) < KEEP_MS);
  return keys.filter(key => !kept.includes(key)).concat(kept.slice(0, Math.max(0, kept.length - MAX_CHUNKS)));
}

function localTime(ms) {
  const d = new Date(ms), two = v => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

export function logCsv(stored) {
  const rows = logKeys(stored).flatMap(key => Array.isArray(stored[key]) ? stored[key] : []).sort((a, b) => a.time - b.time);
  const cell = v => v == null ? '' : /[",\n]/.test(v) ? `"${String(v).replaceAll('"', '""')}"` : String(v);
  return [LOG_COLUMNS.join(','), ...rows.map(row => LOG_COLUMNS.map(key => cell(key === 'time' ? localTime(row.time) : row[key])).join(','))].join('\n') + '\n';
}

export class PlaybackLog {
  constructor({ storage = globalThis.chrome?.storage?.local, now = Date.now, session = Math.random().toString(36).slice(2, 8),
    allowed = !globalThis.chrome?.extension?.inIncognitoContext } = {}) {
    this.storage = allowed ? storage : null;
    this.now = now;
    this.session = session;
    this.reset();
  }

  reset() {
    this.rows = [];
    this.key = '';
    this.last = null;
    this.lastAt = -Infinity;
    this.flushedAt = 0;
    this.low = 0;
    this.startedAt = 0;
    this.dirty = false;
  }

  sample(entry) {
    if (!this.storage) return;
    const now = this.now();
    const events = [];
    if (!this.last) {
      events.push('start');
      this.startedAt = now;
    } else {
      if (entry.model !== this.last.model || entry.network_size !== this.last.network_size) events.push('model');
      if (entry.state !== this.last.state || entry.clamp !== this.last.clamp) events.push('rate');
      if (['quality', 'hold_rate', 'gpu_busy', 'upscale', 'sharpness', 'source_size'].some(key => entry[key] !== this.last[key])) events.push('settings');
    }
    const slow = now - this.startedAt >= SETTLE_MS && entry.fps != null && entry.display_hz > 0 && entry.target_fps > 0
      && entry.fps < LOW_RATE * Math.min(entry.target_fps, entry.display_hz);
    const wasLow = this.low >= LOW_SAMPLES;
    this.low = slow ? this.low + 1 : 0;
    if (this.low === LOW_SAMPLES) events.push('low');
    else if (wasLow && !slow) events.push('recovered');
    this.last = entry;
    if (events.length || now - this.lastAt >= EVERY_MS) this.add(now, events.join('+') || 'sample', entry);
    if (this.dirty && now - this.flushedAt >= FLUSH_MS) this.flush();
  }

  add(now, event, entry) {
    if (!this.key || this.rows.length >= CHUNK_ROWS) {
      this.flush();
      this.rows = [];
      this.key = `${LOG_PREFIX}${now}:${this.session}`;
      this.prune(now);
    }
    this.rows.push({ ...entry, time: now, event });
    this.lastAt = now;
    this.dirty = true;
  }

  stop() {
    if (this.last) {
      this.add(this.now(), 'stop', this.last);
      this.flush();
    }
    this.reset();
  }

  flush() {
    if (!this.dirty) return;
    this.dirty = false;
    this.flushedAt = this.now();
    this.write(() => this.storage.set({ [this.key]: this.rows.slice() }));
  }

  prune(now) {
    this.write(async () => {
      const old = expiredKeys(logKeys(await this.storage.get(null)), now);
      if (old.length) await this.storage.remove(old);
    });
  }

  async write(task) {
    try { await task(); } catch { this.storage = null; }
  }
}
