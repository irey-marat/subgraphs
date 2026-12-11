const DEFAULT_MAX_ENTRIES = 12;
const DEFAULT_TTL = 8000;


/** Bounded short-term event memory for an NPC. Times use the injected clock. */
export class WorkingJournal {
  constructor({ maxEntries = DEFAULT_MAX_ENTRIES, ttlByType = {}, now = () => performance.now() } = {}) {
    this.now = now;
    this.maxEntries = maxEntries;
    this.ttlByType = ttlByType;
    this.entries = [];
    this.lastPrune = 0;
    this.nextSequence = 1;
  }


  add(type, data = {}, customTtl, now = this.now()) {
    const ttl = customTtl ?? this.ttlByType[type] ?? DEFAULT_TTL;
    const fingerprint = this.fingerprint(type, data);
    const existing = this.entries.find((entry) => entry.fingerprint === fingerprint);
    if (existing) {
      const index = this.entries.indexOf(existing);
      if (index >= 0) this.entries.splice(index, 1);
      existing.time = now;
      existing.ttl = ttl;
      existing.count = (existing.count || 1) + 1;
      existing.data = data;
      existing.sequence = this.nextSequence++;
      this.entries.push(existing);
      return existing;
    }

    const entry = { type, time: now, data, ttl, fingerprint, sequence: this.nextSequence++, count: 1 };
    this.entries.push(entry);
    this.prune(now);
    if (this.entries.length > this.maxEntries) {
      // Preserve high-impact events first; within equal priority, retain recency.
      this.entries.sort((a, b) => this.priority(b.type) - this.priority(a.type) || b.time - a.time);
      this.entries.length = this.maxEntries;
      this.entries.sort((a, b) => a.sequence - b.sequence);
    }
    return entry;
  }

  fingerprint(type, data) {
    // Some events (notably ally_action) wrap their payload in `data`. Include
    // the action subtype and stable nested coordinates so unrelated actions do
    // not collapse into one counter that can grow indefinitely.
    const keys = ['type', 'gx', 'gy', 'tx', 'ty', 'fromGx', 'fromGy', 'targetId', 'intent', 'to', 'reason', 'taskId', 'stage', 'result', 'toGx', 'toGy'];
    const stable = {};
    for (const key of keys) {
      if (data?.[key] !== undefined) stable[key] = data[key];
      else if (data?.data?.[key] !== undefined) stable[key] = data.data[key];
    }
    return `${type}:${JSON.stringify(stable)}`;
  }

  findRecent(type, predicate = null, ageMs = Infinity, now = this.now()) {
    return this.recent(type, ageMs, now)
      .filter((entry) => !predicate || predicate(entry))
      .sort((a, b) => b.time - a.time || b.sequence - a.sequence)[0] || null;
  }

  recordTaskAttempt(taskId, stage, result, data = {}, now = this.now(), ttl = 12000) {
    return this.add('task_attempt', { taskId, stage, result, ...data }, ttl, now);
  }

  recentTaskAttempts(taskId, ageMs = 12000, now = this.now()) {
    return this.recent('task_attempt', ageMs, now).filter((entry) => entry.data?.taskId === taskId);
  }

  hasRecentTaskFailure(taskId, stage = null, ageMs = 8000, now = this.now()) {
    const latest = this.findRecent('task_attempt', (entry) =>
      entry.data?.taskId === taskId && (!stage || entry.data?.stage === stage), ageMs, now
    );
    return latest?.data?.result === 'failed';
  }

  priority(type) {
    if (type === 'damage_taken' || type === 'cover_failed' || type === 'target_acquired') return 4;
    if (type === 'target_lost' || type === 'path_abandoned' || type === 'decision_blocked') return 3;
    if (type === 'ally_action' || type === 'path_planned' || type === 'intent_changed') return 2;
    return 1;
  }

  prune(now = this.now()) {
    this.entries = this.entries.filter((entry) => now - entry.time < entry.ttl);
    this.lastPrune = now;
    return this.entries;
  }

  recent(type, ageMs, now = this.now()) {
    return this.prune(now).filter((entry) => (!type || entry.type === type) && now - entry.time < ageMs);
  }

  serialize(now = this.now(), limit = 8) {
    const newest = this.entries
      .slice()
      .sort((a, b) => b.time - a.time || b.sequence - a.sequence)
      .slice(0, limit)
      .sort((a, b) => a.time - b.time || a.sequence - b.sequence);
    return newest.map(({ time, ...entry }) => ({ ...entry, ageMs: Math.max(0, now - time) }));
  }

  restore(data, now = this.now()) {
    if (!Array.isArray(data)) return;
    this.entries = data.map((entry) => {
      const restored = { ...entry, time: entry.ageMs !== undefined ? now - Math.max(0, entry.ageMs) : entry.time };
      delete restored.ageMs;
      if (!restored.fingerprint) restored.fingerprint = this.fingerprint(restored.type, restored.data || {});
      if (!restored.sequence) restored.sequence = this.nextSequence++;
      if (!restored.count) restored.count = 1;
      return restored;
    }).filter((entry) => entry.time !== undefined);
    this.nextSequence = Math.max(this.nextSequence, ...this.entries.map((entry) => entry.sequence + 1), 1);
  }
}
