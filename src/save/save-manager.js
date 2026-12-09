// src/save/save-manager.js

const AUTO_KEY = 'auto_save';
const AUTO_BACKUP_KEY = 'auto_save_backup';
const MANUAL_KEY_PREFIX = 'manual_save_';
const MANUAL_MAX = 3;
const SAVE_VERSION = 2;

const MIGRATORS = {
  1: (data) => {
    if (!data.currentSectorState) {
      data.currentSectorState = {
        sectorId: data.currentSectorId,
        bots: [],
        pois: []
      };
    }
    if (!data.allPois) {
      data.allPois = data.pois || [];
    }
    if (!data.nextEntityId) {
      data.nextEntityId = 1;
    }
    for (const s of data.sectorStates || []) {
      for (const b of s.bots || []) {
        if (!b.brainState && b.state) {
          b.brainState = { state: b.state, interest: b.interest || 0 };
        }
        if (!b.activeWeaponSlot) b.activeWeaponSlot = 'primary';
      }
    }
    data.version = 2;
    return data;
  }
};

export class SaveManager {
  constructor(db, world) {
    this.db = db;
    this.world = world;
    this.pendingSaves = new Set();
    this.saveQueue = Promise.resolve();
  }

  enqueueSave(task) {
    const operation = this.saveQueue.then(task);
    // Keep the queue usable after a failed operation while preserving its result
    // for the caller and the pending-operation barrier.
    this.saveQueue = operation.catch(() => undefined);
    this.pendingSaves.add(operation);
    operation.then(
      () => this.pendingSaves.delete(operation),
      () => this.pendingSaves.delete(operation)
    );
    return operation;
  }

  migrate(data) {
    if (!data) return data;
    let version = data.version || 1;
    while (version < SAVE_VERSION) {
      const migrator = MIGRATORS[version];
      if (!migrator) {
        console.warn('[SaveManager] No migrator for version', version);
        break;
      }
      try {
        data = migrator(data);
      } catch (err) {
        console.error('[SaveManager] Migrator error for version', version, err);
        return null;
      }
      version = data.version || (version + 1);
    }
    return data;
  }

  saveAuto() {
    return this.enqueueSave(() => this._saveAuto());
  }

  async _saveAuto() {
    if (this.world.disposing || this.world.disposed) return false;
    if (this.world.whenSectorStable) await this.world.whenSectorStable();
    if (this.world.disposing || this.world.disposed) return false;
    const data = this.world.serialize();
    data.version = SAVE_VERSION;
    await this.db.writeAutoSave(data);
    return true;
  }

  saveManual(slot) {
    return this.enqueueSave(() => this._saveManual(slot));
  }

  async _saveManual(slot) {
    if (this.world.disposing || this.world.disposed) return false;
    if (slot < 1 || slot > MANUAL_MAX) return false;
    if (this.world.whenSectorStable) await this.world.whenSectorStable();
    if (this.world.disposing || this.world.disposed) return false;
    const key = MANUAL_KEY_PREFIX + slot;
    const data = this.world.serialize();
    data.version = SAVE_VERSION;
    await this.db.writeManualSave(key, data);
    return true;
  }

  async whenSavesIdle() {
    while (this.pendingSaves.size) await Promise.allSettled(Array.from(this.pendingSaves));
  }

  async load(key) {
    await this.whenSavesIdle();
    if (this.world.disposing || this.world.disposed || this.world.game?.state === 'STOPPING') return false;
    const raw = await this.db.get('saves', key);
    if (this.world.disposing || this.world.disposed || this.world.game?.state === 'STOPPING') return false;
    if (!raw) return false;
    const activeContent = await this.db.get('content_meta', 'active');
    if (this.world.disposing || this.world.disposed || this.world.game?.state === 'STOPPING') return false;
    if (activeContent?.contentId && raw.contentId !== activeContent.contentId) {
      console.warn('[SaveManager] Save belongs to a different content package:', key);
      return false;
    }

    const version = raw.version || 1;
    if (version > SAVE_VERSION) {
      console.error('[SaveManager] Save version', version, 'is newer than current', SAVE_VERSION);
      return false;
    }

    const data = this.migrate(raw);
    if (!data) {
      console.error('[SaveManager] Migration failed for', key);
      return false;
    }

    try {
      await this.world.deserialize(data);
      return true;
    } catch (err) {
      console.error('[SaveManager] Deserialize failed:', err);
      return false;
    }
  }

  async loadAuto() { return this.load(AUTO_KEY); }
  async loadAutoBackup() { return this.load(AUTO_BACKUP_KEY); }
  async loadManual(slot) { return this.load(MANUAL_KEY_PREFIX + slot); }

  async listSaves() {
    await this.whenSavesIdle();
    const out = { auto: null, autoBackup: null, manual: [] };
    out.auto = await this.db.get('saves', AUTO_KEY);
    out.autoBackup = await this.db.get('saves', AUTO_BACKUP_KEY);
    for (let i = 1; i <= MANUAL_MAX; i++) {
      const d = await this.db.get('saves', MANUAL_KEY_PREFIX + i);
      out.manual.push({ slot: i, data: d || null });
    }
    return out;
  }

  async deleteSave(key) {
    return this.enqueueSave(() => this.db.delete('saves', key));
  }

  async deleteAllSaves() {
    return this.enqueueSave(() => this.db.deleteAllSaves());
  }

}