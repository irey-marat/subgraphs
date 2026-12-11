import { AITask, TASK_STATE } from './task.js';

/** Owns a long-lived NPC goal and the executable task that advances it. */
export class PersistentGoal {
  constructor(initial = { type: 'patrol' }, now = () => performance.now()) {
    this.now = now;
    this.nextTaskSequence = 1;
    this.active = initial ? { ...initial, startedAt: initial.startedAt ?? this.now() } : null;
    this.task = this.active ? this.createTask(this.active, this.active.startedAt) : null;
    this.suspended = null;
  }

  goalContext(goal) {
    const context = { ...goal };
    delete context.startedAt;
    delete context.resumedAt;
    return context;
  }

  createTask(goal, now = this.now()) {
    return new AITask({
      id: `${goal.type}:${goal.sectorId ?? 'world'}:${now}:${this.nextTaskSequence++}`,
      type: goal.taskType || goal.type,
      goalType: goal.type,
      status: TASK_STATE.ACTIVE,
      stage: goal.stage || (goal.type === 'investigate' ? 'listen' : 'patrol'),
      context: this.goalContext(goal),
      createdAt: now,
      updatedAt: now
    });
  }

  set(goal, now = this.now()) {
    if (!goal || !goal.type) return false;
    if (this.task && !this.task.terminal) this.task.cancel('goal_replaced', now);
    if (this.suspended?.task && !this.suspended.task.terminal) this.suspended.task.cancel('goal_replaced', now);
    this.active = { ...goal, startedAt: now };
    this.task = this.createTask(this.active, now);
    this.suspended = null;
    return true;
  }

  setStage(stage, now = this.now()) {
    if (!this.active || !stage) return false;
    this.active.stage = stage;
    if (this.task) {
      this.task.setStage(stage, now);
      this.task.context = this.goalContext(this.active);
    }
    return true;
  }

  complete(reason = 'completed', now = this.now(), details = null) {
    if (!this.active) return false;
    if (this.task) this.task.complete(now, { reason, ...(details || {}) });
    this.active = null;
    return true;
  }

  fail(reason = 'failed', now = this.now(), details = null) {
    if (!this.active) return false;
    if (this.task) this.task.fail(reason, now, details);
    this.active = null;
    return true;
  }

  suspend(reason, now = this.now()) {
    if (!this.active) return false;
    if (this.task) this.task.suspend(reason, now);
    this.suspended = { goal: this.active, task: this.task, reason, suspendedAt: now };
    this.active = null;
    this.task = null;
    return true;
  }

  resume(now = this.now()) {
    if (!this.suspended) return false;
    this.active = { ...this.suspended.goal, resumedAt: now };
    this.task = this.suspended.task;
    if (!this.task || this.task.terminal) this.task = this.createTask(this.active, now);
    else if (this.task.status === TASK_STATE.SUSPENDED) this.task.resume(now);
    this.suspended = null;
    return true;
  }

  clear(reason = 'cleared', now = this.now()) {
    if (this.task && !this.task.terminal) this.task.cancel(reason, now);
    if (this.suspended?.task && !this.suspended.task.terminal) this.suspended.task.cancel(reason, now);
    this.active = null;
    this.task = null;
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
    return { active, task: this.task?.serialize(now) || null, suspended: suspended ? { ...suspended, task: this.suspended.task?.serialize(now) || null } : null, nextTaskSequence: this.nextTaskSequence };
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
    this.nextTaskSequence = Math.max(1, data.nextTaskSequence || 1);
    this.task = AITask.restore(data.task, now);
    this.suspended = data.suspended ? {
      ...data.suspended,
      suspendedAt: now - Math.max(0, data.suspended.suspendedAgeMs || 0),
      goal: restoreGoal(data.suspended.goal),
      task: AITask.restore(data.suspended.task, now)
    } : null;
    const taskIds = [this.task?.id, this.suspended?.task?.id].filter(Boolean);
    for (const id of taskIds) {
      const parts = id.split(':');
      const suffix = Number(parts[parts.length - 1]);
      if (Number.isFinite(suffix)) this.nextTaskSequence = Math.max(this.nextTaskSequence, suffix + 1);
    }
    if (this.active && (!this.task || this.task.terminal)) this.task = this.createTask(this.active, this.active.startedAt ?? now);
    else if (this.active && this.task) {
      if (this.task.status === TASK_STATE.SUSPENDED) this.task.resume(now);
      else if (this.task.status === TASK_STATE.PENDING) this.task.start(now);
      this.task.context = this.goalContext(this.active);
    }
    if (!this.active && !this.suspended) {
      this.active = { type: 'patrol', startedAt: now };
      this.task = this.createTask(this.active, now);
    }
  }
}
