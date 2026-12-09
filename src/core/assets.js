// src/core/assets.js

import { getCharacterSpriteKey } from '../data/ammunition.js';
import { WEAPONS } from '../data/weapons.js';
import { TERRAIN_SPRITE_KEY, GLOBAL_MAP_SPRITE_KEY } from './constants.js';

export class AssetManager {
  constructor(db) {
    this.db = db;
    this.images = new Map();
    this.failed = new Set();
    this.objectUrls = new Set();
    this.disposed = false;
    this.contentGeneration = 0;
  }

  async loadSprite(name) {
    if (this.disposed || !name || typeof name !== 'string') return null;
    name = name.trim();
    if (this.images.has(name)) return this.images.get(name);
    if (this.failed.has(name)) return null;
    const generation = this.contentGeneration;
    try {
      const blob = await this.db.get('sprites', name);
      if (this.disposed || generation !== this.contentGeneration) return null;
      if (!blob) { this.failed.add(name); return null; }
      const url = URL.createObjectURL(blob);
      this.objectUrls.add(url);
      const img = new Image();
      img.src = url;
      await new Promise((resolve, reject) => {
        img.onload = () => {
          if (this.disposed || generation !== this.contentGeneration) { URL.revokeObjectURL(url); this.objectUrls.delete(url); resolve(); return; }
          this.images.set(name, img); resolve();
        };
        img.onerror = () => { URL.revokeObjectURL(url); this.failed.add(name); reject(); };
      });
      return generation === this.contentGeneration ? this.images.get(name) : null;
    } catch {
      if (generation === this.contentGeneration && !this.disposed) this.failed.add(name);
      return null;
    }
  }

  getImage(name) {
    return name ? this.images.get(name.trim()) : null;
  }

  getCharSprite(weaponId) {
    const key = getCharacterSpriteKey(weaponId, WEAPONS);
    return this.images.get(key);
  }

  async preloadLevel(sector) {
    const keys = new Set();
    keys.add(TERRAIN_SPRITE_KEY);
    for (const spriteKey of Object.values(sector.obstacles || {})) {
      keys.add(String(spriteKey).trim());
    }
    for (let i = 1; i <= 7; i++) keys.add('charwt_' + i);
    await Promise.all(Array.from(keys).map((k) => this.loadSprite(k)));
  }

  async loadGlobalMap() {
    return this.loadSprite(GLOBAL_MAP_SPRITE_KEY);
  }

  // Drop all resources tied to the previously installed content while keeping
  // the application-scoped manager reusable for the next session.
  invalidateContent() {
    this.contentGeneration++;
    for (const url of this.objectUrls) URL.revokeObjectURL(url);
    this.objectUrls.clear();
    this.images.clear();
    this.failed.clear();
  }

  // AssetManager belongs to the application shell, not an individual game session.
  // Call only when the whole application is being torn down.
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.invalidateContent();
  }
}