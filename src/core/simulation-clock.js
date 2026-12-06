// A monotonic clock for gameplay time. It advances only while the simulation runs.
export class SimulationClock {
  constructor({ maxDeltaMs = 100 } = {}) {
    this.time = 0;
    this.lastRealTime = null;
    this.running = false;
    this.maxDeltaMs = Number.isFinite(maxDeltaMs) ? Math.max(0, maxDeltaMs) : 100;
  }

  now() {
    return this.time;
  }

  advance(realNow) {
    if (!this.running) return 0;
    if (!Number.isFinite(realNow)) return 0;
    if (this.lastRealTime === null) {
      this.lastRealTime = realNow;
      return 0;
    }
    const previousRealTime = this.lastRealTime;
    const elapsed = Math.max(0, realNow - previousRealTime);
    this.lastRealTime = Math.max(previousRealTime, realNow);
    const delta = Math.min(elapsed, this.maxDeltaMs);
    this.time += delta;
    return delta;
  }

  pause(_realNow = null) {
    if (!this.running) return false;
    // Do not count the unfinished interval since the last simulation tick.
    this.running = false;
    this.lastRealTime = null;
    return true;
  }

  resume(realNow) {
    if (this.running) return false;
    this.running = true;
    this.lastRealTime = Number.isFinite(realNow) ? realNow : null;
    return true;
  }

  reset(time = 0) {
    this.time = Math.max(0, Number(time) || 0);
    this.lastRealTime = null;
    this.running = false;
  }
}
