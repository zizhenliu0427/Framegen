const DUPLICATE_MEAN = 1.5 / 765;
const DUPLICATE_MAX = 24 / 765;
const MAX_PERIOD = 30;
const MIN_SAMPLES = 10;
// In a dark dashcam recording whose 30 pictures a second were doubled to 60, new pictures differed by 0.3 to 2.5 and
// their repeats by under 0.2, so both passed the fixed limits. A repeat must also be small next to recent pictures.
const EXACT_MEAN = 0.1 / 765;
const REPEAT_RATIO = 0.25;
const LEVEL_DECAY = 0.97;
const LEVEL_WINDOW = 12;
const MAX_MISSES = 2;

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

// A known pattern is found again from two cycles, so a source that slips by one frame does not wait for a new detection.
function findPhase(pattern, history) {
  const period = pattern.length, samples = Math.max(4, 2 * period);
  if (history.length < samples) return -1;
  for (let phase = 0; phase < period; phase++) {
    let k = 0;
    while (k < samples && history[history.length - 1 - k] === (pattern[(phase + 2 * period - k % period) % period] === null)) k++;
    if (k === samples) return phase;
  }
  return -1;
}

export class DuplicateCadence {
  constructor() {
    this.lastPts = null;
    this.keptPts = null;
    this.tickMs = 0;
    this.history = [];
    this.pattern = null;
    this.phase = 0;
    this.offsetMs = 0;
    this.missing = 0;
    this.omitted = 0;
    this.lastKeptHold = false;
    this.level = 0;
    this.means = [];
    this.repeated = false;
    this.misses = 0;
    this.missedPicture = null;
    this.lastPattern = null;
  }

  resetPattern() {
    this.history.length = 0;
    this.pattern = null;
    this.offsetMs = 0;
    this.misses = 0;
    this.missedPicture = null;
  }

  advance(pts, skipped = 0) {
    const gap = skipped + 1;
    const interval = this.lastPts === null ? 0 : (pts - this.lastPts) / gap;
    this.offsetMs = 0;
    this.missedPicture = null;
    if (gap === 2 && this.pattern && Math.abs(interval - this.tickMs) <= this.tickMs * 0.12) {
      const offset = this.pattern[this.phase];
      this.phase = (this.phase + 1) % this.pattern.length;
      this.history.push(offset === null);
      this.missedPicture = offset;
      if (offset !== null) this.missing++;
      this.lastPts = pts;
      return;
    }
    if (interval <= 0 || gap !== 1 || Math.abs(interval - this.tickMs) > this.tickMs * 0.12) {
      this.resetPattern();
      this.tickMs = Math.max(0, interval);
    } else {
      this.tickMs += 0.1 * (interval - this.tickMs);
    }
    this.missing += gap - 1;
    this.lastPts = pts;
  }

  isRepeat({ mean, max }) {
    this.means.push(mean);
    if (this.means.length > LEVEL_WINDOW) this.means.shift();
    // the second largest: one flash does not turn the pictures after it into repeats
    const second = this.means.length > 1 ? [...this.means].sort((a, b) => b - a)[1] : mean;
    this.level = Math.max(second, this.level * LEVEL_DECAY);
    this.repeated = mean < EXACT_MEAN || mean < this.level * REPEAT_RATIO;
    return this.repeated && mean < DUPLICATE_MEAN && max < DUPLICATE_MAX;
  }

  omitDuplicate(pair) {
    if (!this.tickMs || pair.kind === 'cut' || !Number.isFinite(pair.mean) || !Number.isFinite(pair.max)) {
      this.resetPattern();
      this.level = 0;
      this.means.length = 0;
      this.repeated = false;
      return false;
    }
    const duplicate = this.isRepeat(pair);
    if (this.pattern) {
      const offset = this.pattern[this.phase];
      if (offset === null && !duplicate && this.missedPicture !== null) {
        // the picture itself was missed and this is its repeat: it stands in at the picture's time
        this.history[this.history.length - 1] = false;
        this.history.push(true);
        this.missing--;
        this.offsetMs = (1 + this.missedPicture) * this.tickMs;
        this.phase = (this.phase + 1) % this.pattern.length;
        return false;
      }
      this.misses = (offset === null) === duplicate ? Math.max(0, this.misses - 0.1) : this.misses + 1;
      if (this.misses >= MAX_MISSES) {
        this.pattern = null;
        this.misses = 0;
      }
    }
    this.history.push(duplicate);
    while (this.history.length > MAX_PERIOD * 3) this.history.shift();
    if (!this.pattern && duplicate) {
      const phase = this.lastPattern ? findPhase(this.lastPattern, this.history) : -1;
      if (phase >= 0) {
        this.pattern = this.lastPattern;
        this.phase = phase;
      } else {
        this.pattern = detectPattern(this.history);
        if (this.pattern) this.phase = this.pattern.length - 1;
      }
      this.misses = 0;
      if (this.pattern) this.lastPattern = this.pattern;
    }
    if (!this.pattern) return false;
    const offset = this.pattern[this.phase];
    this.phase = (this.phase + 1) % this.pattern.length;
    if (offset === null && duplicate) {
      this.omitted++;
      return true;
    }
    this.offsetMs = (offset ?? 0) * this.tickMs;
    return false;
  }
}
