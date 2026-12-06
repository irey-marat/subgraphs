// Delayed gameplay work is scheduled against SimulationClock, never wall time.
export class TaskQueue {
  constructor(clock = null) {
    this.clock = clock;
    this.tasks = [];
    this.nextId = 1;
  }

  schedule(delayMs, fn) {
    const id = this.nextId++;
    const now = this.clock ? this.clock.now() : performance.now();
    this.tasks.push({ id, time: now + Math.max(0, Number(delayMs) || 0), fn });
    return id;
  }

  cancel(id) {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((task) => task.id !== id);
    return this.tasks.length !== before;
  }

  update(now = this.clock ? this.clock.now() : performance.now()) {
    if (this.tasks.length === 0) return;
    const ready = [];
    const pending = [];
    for (const task of this.tasks) {
      if (task.time <= now) ready.push(task);
      else pending.push(task);
    }
    this.tasks = pending;
    for (const task of ready) {
      try {
        task.fn();
      } catch (err) {
        console.error('[TaskQueue] task error:', err);
      }
    }
  }

  clear() {
    this.tasks = [];
  }
}
