const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled']);

export const TASK_STATE = Object.freeze({
  PENDING: 'pending',
  ACTIVE: 'active',
  SUSPENDED: 'suspended',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled'
});

/** A small, serializable unit of NPC work owned by a PersistentGoal. */
export class AITask {
  constructor({
    id = null,
    type = 'generic',
    goalType = type,
    status = TASK_STATE.PENDING,
    stage = null,
    context = {},
    attempts = 0,
    createdAt = 0,
    updatedAt = createdAt,
    lastResult = null,
    suspensionReason = null
  } = {}) {
    this.id = id || `${type}:${createdAt}`;
    this.type = type;
    this.goalType = goalType;
    this.status = status;
    this.stage = stage;
    this.context = { ...context };
    this.attempts = Math.max(0, attempts | 0);
    this.createdAt = createdAt;
    this.updatedAt = updatedAt;
    this.lastResult = lastResult;
    this.suspensionReason = suspensionReason;
  }

  get terminal() { return TERMINAL_STATES.has(this.status); }

  start(now = this.updatedAt) {
    if (this.terminal) return false;
    this.status = TASK_STATE.ACTIVE;
    this.updatedAt = now;
    this.suspensionReason = null;
    return true;
  }

  setStage(stage, now = this.updatedAt) {
    if (this.terminal || !stage) return false;
    if (this.stage === stage) return false;
    this.stage = stage;
    this.status = TASK_STATE.ACTIVE;
    this.updatedAt = now;
    this.suspensionReason = null;
    return true;
  }

  recordAttempt(result, now = this.updatedAt, details = null) {
    if (this.terminal) return false;
    this.attempts++;
    this.lastResult = { result, at: now, details: details ? { ...details } : null };
    this.updatedAt = now;
    return true;
  }

  suspend(reason = 'interrupted', now = this.updatedAt) {
    if (this.terminal || this.status === TASK_STATE.SUSPENDED) return false;
    this.status = TASK_STATE.SUSPENDED;
    this.suspensionReason = reason;
    this.updatedAt = now;
    return true;
  }

  resume(now = this.updatedAt) {
    if (this.terminal || this.status !== TASK_STATE.SUSPENDED) return false;
    this.status = TASK_STATE.ACTIVE;
    this.suspensionReason = null;
    this.updatedAt = now;
    return true;
  }

  complete(now = this.updatedAt, details = null) {
    return this.finish(TASK_STATE.COMPLETED, 'completed', now, details);
  }

  fail(reason = 'failed', now = this.updatedAt, details = null) {
    return this.finish(TASK_STATE.FAILED, reason, now, details);
  }

  cancel(reason = 'cancelled', now = this.updatedAt, details = null) {
    return this.finish(TASK_STATE.CANCELLED, reason, now, details);
  }

  finish(status, result, now, details) {
    if (this.terminal) return false;
    this.status = status;
    this.updatedAt = now;
    this.lastResult = { result, at: now, details: details ? { ...details } : null };
    this.suspensionReason = null;
    return true;
  }

  serialize(now = this.updatedAt) {
    return {
      id: this.id,
      type: this.type,
      goalType: this.goalType,
      status: this.status,
      stage: this.stage,
      context: { ...this.context },
      attempts: this.attempts,
      createdAgeMs: Math.max(0, now - this.createdAt),
      updatedAgeMs: Math.max(0, now - this.updatedAt),
      lastResult: this.lastResult ? {
        ...this.lastResult,
        ageMs: Math.max(0, now - this.lastResult.at),
        at: undefined
      } : null,
      suspensionReason: this.suspensionReason
    };
  }

  static restore(data, now = 0) {
    if (!data) return null;
    const lastResult = data.lastResult ? {
      ...data.lastResult,
      at: now - Math.max(0, data.lastResult.ageMs || 0)
    } : null;
    if (lastResult) delete lastResult.ageMs;
    return new AITask({
      ...data,
      createdAt: now - Math.max(0, data.createdAgeMs || 0),
      updatedAt: now - Math.max(0, data.updatedAgeMs || 0),
      lastResult
    });
  }
}
