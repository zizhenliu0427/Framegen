const DUPLICATE_MEAN = 1.5 / 765;
const DUPLICATE_MAX = 24 / 765;
const MAX_PERIOD = 30;
const MIN_SAMPLES = 10;

function detectPattern(history) {
  const end = history.length;
  if (end < MIN_SAMPLES || !history.slice(-MAX_PERIOD).includes(false)) return null;
  for (let period = 2; period <= Math.min(MAX_PERIOD, Math.floor(end / 3)); period++) {
    const start = end - Math.max(MIN_SAMPLES, 3 * period);
    let i = end - 1;
    while (i >= start + period && history[i] === history[i - period]) i--;
    if (i >= start + period) continue;

    const cycle = history.slice(-period);
    const pictures = cycle.filter(duplicate => !duplicate).length;
    if (!pictures || pictures === period) continue;
    const errors = [];
    let picture = 0, minimum = Infinity, maximum = -Infinity;
    for (const [tick, duplicate] of cycle.entries()) {
      if (duplicate) {
        errors.push(null);
        continue;
      }
      const error = tick * pictures - picture * period;
      errors.push(error);
      minimum = Math.min(minimum, error);
      maximum = Math.max(maximum, error);
      picture++;
    }
    if (maximum - minimum >= pictures) continue;
    return errors.map(error => error === null ? null : (error - minimum) / pictures);
  }
  return null;
}

export class DuplicateCadence {
  constructor() {
    this.lastPts = null;
    this.keptPts = null;
    this.lastPresented = null;
    this.index = 0;
    this.tickMs = 0;
    this.history = [];
    this.pattern = null;
    this.phase = 0;
    this.offsetMs = 0;
    this.missing = 0;
    this.omitted = 0;
    this.lastKeptHold = false;
  }

  resetPattern() {
    this.history.length = 0;
    this.pattern = null;
    this.offsetMs = 0;
  }

  advance(pts, presented, mode) {
    const gap = Number.isFinite(presented) && this.lastPresented !== null
      ? Math.max(1, presented - this.lastPresented) : 1;
    const interval = this.lastPts === null ? 0 : (pts - this.lastPts) / gap;
    this.offsetMs = 0;
    if (interval <= 0 || gap !== 1 || Math.abs(interval - this.tickMs) > this.tickMs * 0.12) {
      this.resetPattern();
      this.tickMs = Math.max(0, interval);
    } else {
      this.tickMs += 0.1 * (interval - this.tickMs);
    }
    this.index = Number.isFinite(presented) ? presented : this.index + gap;
    const phase = mode === 'first' ? 1 : mode === 'second' ? 0 : null;
    const fixed = interval >= 1000 / 63 && interval <= 1000 / 57 && phase !== null;
    const lost = gap - 1;
    if (fixed) {
      this.missing += Math.floor((lost + Number(this.index % 2 !== phase)) / 2);
    } else {
      this.missing += lost;
    }
    this.lastPts = pts;
    this.lastPresented = Number.isFinite(presented) ? presented : null;
    const omit = fixed && this.index % 2 !== phase;
    if (omit) this.omitted++;
    return omit;
  }

  omitDuplicate(pair) {
    if (!this.tickMs || pair.kind === 'cut' || !Number.isFinite(pair.mean) || !Number.isFinite(pair.max)) {
      this.resetPattern();
      return false;
    }
    const duplicate = pair.mean < DUPLICATE_MEAN && pair.max < DUPLICATE_MAX;
    this.history.push(duplicate);
    if (this.history.length > MAX_PERIOD * 3) this.history.shift();
    if (this.pattern && (this.pattern[this.phase] === null) !== duplicate) this.pattern = null;
    if (!this.pattern && duplicate) {
      this.pattern = detectPattern(this.history);
      if (this.pattern) this.phase = this.pattern.length - 1;
    }
    if (!this.pattern) return false;
    const offset = this.pattern[this.phase];
    this.phase = (this.phase + 1) % this.pattern.length;
    if (duplicate) this.omitted++;
    else this.offsetMs = offset * this.tickMs;
    return duplicate;
  }
}
