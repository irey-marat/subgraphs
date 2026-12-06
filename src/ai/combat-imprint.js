const DEFAULT_TTL_MS = 15000;
const MAX_IMPRINTS = 2;


/** Small cooldown memory for recently dangerous locations; not a combat event log. */
export class CombatImprint {
  constructor({ ttlMs = DEFAULT_TTL_MS, maxEntries = MAX_IMPRINTS, now = () => performance.now() } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.entries = [];
  }

  record(data, now = this.now()) {
    if (!data || !Number.isFinite(data.gx) || !Number.isFinite(data.gy)) return null;
    const entry = { ...data, time: now, expiresAt: now + this.ttlMs };
    this.entries = this.entries.filter((old) => old.sectorId !== entry.sectorId || Math.max(Math.abs(old.gx - entry.gx), Math.abs(old.gy - entry.gy)) > 2);
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) this.entries.splice(0, this.entries.length - this.maxEntries);
    return entry;
  }

  recent(now = this.now()) {
    this.entries = this.entries.filter((entry) => entry.expiresAt > now);
    return this.entries;
  }

  shouldAvoid(gx, gy, now = this.now(), radius = 3, sectorId = undefined) {
    return this.recent(now).some((entry) => (sectorId === undefined || entry.sectorId === sectorId) &&
      Math.max(Math.abs(entry.gx - gx), Math.abs(entry.gy - gy)) <= radius);
  }

  serialize(now = this.now()) {
    return this.recent(now).map(({ time, expiresAt, ...entry }) => ({
      ...entry,
      ageMs: Math.max(0, now - time),
      remainingMs: Math.max(0, expiresAt - now)
    }));
  }

  restore(data, now = this.now()) {
    if (!Array.isArray(data)) return;
    this.entries = data.map((entry) => ({
      ...entry,
      time: now - Math.max(0, entry.ageMs || 0),
      expiresAt: now + Math.max(0, entry.remainingMs || 0)
    })).filter((entry) => entry.expiresAt > now).slice(-this.maxEntries);
  }
}
