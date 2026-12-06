/** Minimal persistent task state. Intent is a short-lived execution choice. */
export class PersistentGoal {
  constructor(initial = { type: 'patrol' }, now = () => performance.now()) {
    this.now = now;
    this.active = initial ? { ...initial, startedAt: initial.startedAt ?? this.now() } : null;
    this.suspended = null;
  }

  set(goal, now = this.now()) {
    if (!goal || !goal.type) return false;
    this.active = { ...goal, startedAt: now };
    this.suspended = null;
    return true;
  }

  suspend(reason, now = this.now()) {
    if (!this.active) return false;
    this.suspended = { goal: this.active, reason, suspendedAt: now };
    this.active = null;
    return true;
  }

  resume(now = this.now()) {
    if (!this.suspended) return false;
    this.active = { ...this.suspended.goal, resumedAt: now };
    this.suspended = null;
    return true;
  }

  clear() {
    this.active = null;
    this.suspended = null;
  }

  serialize(now = this.now()) {
    const serializeGoal = (goal) => {
      if (!goal) return null;
      const result = { ...goal };
      result.startedAgeMs = Math.max(0, now - (goal.startedAt ?? now));
      delete result.startedAt;
      if (goal.resumedAt !== undefined) {
        result.resumedAgeMs = Math.max(0, now - goal.resumedAt);
        delete result.resumedAt;
      }
      return result;
    };
    const active = serializeGoal(this.active);
    const suspended = this.suspended ? { ...this.suspended, suspendedAgeMs: Math.max(0, now - this.suspended.suspendedAt), goal: serializeGoal(this.suspended.goal) } : null;
    return { active, suspended };
  }

  restore(data, now = this.now()) {
    if (!data) return;
    const restoreGoal = (goal) => {
      if (!goal) return null;
      const restored = { ...goal, startedAt: now - Math.max(0, goal.startedAgeMs || 0) };
      if (goal.resumedAgeMs !== undefined) restored.resumedAt = now - Math.max(0, goal.resumedAgeMs);
      delete restored.startedAgeMs;
      delete restored.resumedAgeMs;
      return restored;
    };
    this.active = restoreGoal(data.active);
    this.suspended = data.suspended ? { ...data.suspended, suspendedAt: now - Math.max(0, data.suspended.suspendedAgeMs || 0), goal: restoreGoal(data.suspended.goal) } : null;
    if (!this.active && !this.suspended) this.active = { type: 'patrol', startedAt: now };
  }
}
