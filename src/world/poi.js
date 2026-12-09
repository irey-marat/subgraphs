// src/world/poi.js

import { POI_TYPE, POI_STATE, POI_ALERT_TTL } from '../core/constants.js';

export class POIManager {
  constructor(world) {
    this.world = world;
    this.pois = new Map();
    this.nextId = 1;
  }

  create({ type, sectorId, gx, gy, radius = 2, capacity = 1, ttl = null, data = {} }) {
    const id = 'poi_' + (this.nextId++);
    const poi = {
      id, type, sectorId, gx, gy,
      radius, capacity, ttl,
      data,
      state: POI_STATE.ACTIVE,
      createdAt: this.world.clock.now()
    };
    this.pois.set(id, poi);
    return poi;
  }

  createLoot({ sectorId, gx, gy, items }) {
    return this.create({
      type: POI_TYPE.LOOT, sectorId, gx, gy,
      radius: 1, capacity: 1, ttl: null,
      data: { items }
    });
  }

  createAlert({ sectorId, gx, gy }) {
    const now = this.world.clock.now();
    for (const poi of this.pois.values()) {
      if (poi.type !== POI_TYPE.ALERT) continue;
      if (poi.state !== POI_STATE.ACTIVE) continue;
      if (poi.sectorId !== sectorId) continue;
      const dist = Math.max(Math.abs(poi.gx - gx), Math.abs(poi.gy - gy));
      if (dist <= poi.radius) {
        poi.createdAt = now;
        return poi;
      }
    }
    return this.create({
      type: POI_TYPE.ALERT, sectorId, gx, gy,
      radius: 3, capacity: 3, ttl: POI_ALERT_TTL,
      data: {}
    });
  }

  getById(id) {
    return this.pois.get(id);
  }

  getForSector(sectorId) {
    const out = [];
    for (const poi of this.pois.values()) {
      if (poi.sectorId === sectorId) out.push(poi);
    }
    return out;
  }

  getActiveForSector(sectorId) {
    return this.getForSector(sectorId).filter((p) => p.state === POI_STATE.ACTIVE);
  }

  markDepleted(poi) {
    poi.state = POI_STATE.DEPLETED;
  }

  expire(poi) {
    poi.state = POI_STATE.EXPIRED;
  }

  update(now) {
    for (const poi of this.pois.values()) {
      if (poi.state !== POI_STATE.ACTIVE) continue;
      if (poi.ttl !== null && now - poi.createdAt > poi.ttl) {
        poi.state = POI_STATE.EXPIRED;
      }
    }
    for (const [id, poi] of this.pois) {
      if (poi.state !== POI_STATE.ACTIVE) this.pois.delete(id);
    }
  }

  serializeList(pois, now = this.world.clock.now()) {
    return Array.from(pois || [], (poi) => {
      const { createdAt, ...data } = poi;
      return { ...data, ageMs: Math.max(0, now - createdAt) };
    });
  }

  serialize(now = this.world.clock.now()) {
    return this.serializeList(this.pois.values(), now);
  }

  deserializeList(arr, now = this.world.clock.now()) {
    return (arr || []).flatMap((saved) => {
      if (!saved?.id) return [];
      const { ageMs, ...poi } = saved;
      let age;
      if (Number.isFinite(ageMs)) age = Math.max(0, ageMs);
      else if (Number.isFinite(poi.createdAt) && poi.createdAt <= now) age = Math.max(0, now - poi.createdAt);
      else age = poi.ttl === null || poi.ttl === undefined ? 0 : Math.max(0, poi.ttl) + 1;
      const numericId = Number(String(poi.id).replace(/^poi_/, ''));
      if (Number.isFinite(numericId)) this.nextId = Math.max(this.nextId, numericId + 1);
      return [{ ...poi, createdAt: now - age }];
    });
  }

  replaceSector(sectorId, arr, now = this.world.clock.now()) {
    // Sector snapshots are local. Replacing one must not erase POIs belonging
    // to every other sector in the persistent world.
    for (const [id, poi] of this.pois) {
      if (poi.sectorId === sectorId) this.pois.delete(id);
    }
    for (const poi of this.deserializeList(arr, now)) this.pois.set(poi.id, poi);
  }

  deserialize(arr, now = this.world.clock.now()) {
    this.pois.clear();
    for (const poi of this.deserializeList(arr, now)) this.pois.set(poi.id, poi);
  }
}