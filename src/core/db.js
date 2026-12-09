// src/core/db.js

const DB_NAME = 'subgraphs_db';
const DB_VERSION = 2;
const STORES = ['maps', 'transitions', 'sprites', 'sounds', 'saves', 'spawn_points', 'content_meta'];
const WORLD_STATE_STORES = []; // Dynamic world-state stores are added here when persistence is separated from saves.
const SETTINGS_KEY = 'subgraphs_settings';

export class DBManager {
  constructor() {
    this.db = null;
  }

  async init({ onBlocked = null } = {}) {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        for (const name of STORES) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
        }
        // These legacy stores were never consumed by the active world model.
        for (const name of ['caches', 'global_layout']) {
          if (db.objectStoreNames.contains(name)) db.deleteObjectStore(name);
        }
      };
      req.onsuccess = () => {
        this.db = req.result;
        this.db.onversionchange = () => {
          this.db?.close();
          this.db = null;
        };
        resolve();
      };
      req.onblocked = () => {
        if (typeof onBlocked === 'function') onBlocked();
      };
      req.onerror = () => reject(req.error);
    });
  }

  async get(store, key) {
    return new Promise((resolve, reject) => {
      if (!this.db) { reject(new Error('DB not initialized')); return; }
      if (!this.db.objectStoreNames.contains(store)) { resolve(undefined); return; }
      const tx = this.db.transaction(store, 'readonly');
      const req = tx.objectStore(store).get(key);
      let result;
      req.onsuccess = () => { result = req.result; };
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || req.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB read transaction aborted'));
    });
  }

  async put(store, key, value) {
    return new Promise((resolve, reject) => {
      if (!this.db) { reject(new Error('DB not initialized')); return; }
      const tx = this.db.transaction(store, 'readwrite');
      const req = tx.objectStore(store).put(value, key);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || req.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB write transaction aborted'));
    });
  }

  async getAll(store) {
    return new Promise((resolve, reject) => {
      if (!this.db) { reject(new Error('DB not initialized')); return; }
      if (!this.db.objectStoreNames.contains(store)) { resolve([]); return; }
      const tx = this.db.transaction(store, 'readonly');
      const req = tx.objectStore(store).getAll();
      let result = [];
      req.onsuccess = () => { result = req.result || []; };
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || req.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB read transaction aborted'));
    });
  }

  async getAllKeys(store) {
    return new Promise((resolve, reject) => {
      if (!this.db) { reject(new Error('DB not initialized')); return; }
      if (!this.db.objectStoreNames.contains(store)) { resolve([]); return; }
      const tx = this.db.transaction(store, 'readonly');
      const req = tx.objectStore(store).getAllKeys();
      let result = [];
      req.onsuccess = () => { result = req.result || []; };
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || req.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB read transaction aborted'));
    });
  }

  async clear(store) {
    return new Promise((resolve, reject) => {
      if (!this.db) { reject(new Error('DB not initialized')); return; }
      if (!this.db.objectStoreNames.contains(store)) { resolve(); return; }
      const tx = this.db.transaction(store, 'readwrite');
      const req = tx.objectStore(store).clear();
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || req.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB clear transaction aborted'));
    });
  }

  async delete(store, key) {
    return new Promise((resolve, reject) => {
      if (!this.db) { reject(new Error('DB not initialized')); return; }
      const tx = this.db.transaction(store, 'readwrite');
      const req = tx.objectStore(store).delete(key);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || req.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB delete transaction aborted'));
    });
  }

  async clearAll() {
    for (const store of STORES) {
      if (store === 'saves' || store === 'content_meta') continue;
      await this.clear(store);
    }
  }

  // Replace every content store in one IndexedDB transaction. A failed write
  // aborts the transaction and leaves the previously installed content intact.
  async replaceContent({ maps, transitions, sprites, sounds, spawnPoints, contentId, datasetId = 'legacy-import', schemaVersion = 1 }) {
    if (!this.db) throw new Error('DB not initialized');
    const stores = ['maps', 'transitions', 'sprites', 'sounds', 'spawn_points', 'content_meta'];
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(stores, 'readwrite');
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('Content replacement failed'));
      tx.onabort = () => reject(tx.error || new Error('Content replacement transaction aborted'));
      try {
        for (const name of stores) tx.objectStore(name).clear();
        const putAll = (store, records) => {
          const target = tx.objectStore(store);
          for (const [key, value] of records) target.put(value, key);
        };
        putAll('maps', maps);
        putAll('transitions', transitions);
        putAll('sprites', sprites);
        putAll('sounds', sounds);
        putAll('spawn_points', spawnPoints);
        tx.objectStore('content_meta').put({ contentId, datasetId, schemaVersion, installedAt: Date.now() }, 'active');
      } catch (err) {
        try { tx.abort(); } catch {}
        reject(err);
      }
    });
  }

  async deleteAllSaves() {
    await this.clear('saves');
  }

  // Current persistent world mutations are embedded in save snapshots. Keep this
  // boundary explicit so future World State stores can be cleared without touching Content.
  async resetWorld() {
    if (!this.db) throw new Error('DB not initialized');
    const stores = [...new Set([...WORLD_STATE_STORES, 'saves'])];
    if (!stores.length) return;
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(stores, 'readwrite');
      for (const name of stores) tx.objectStore(name).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('World reset failed'));
      tx.onabort = () => reject(tx.error || new Error('World reset transaction aborted'));
    });
  }

  // Read the active content identity and rotate the autosave in the same
  // transaction, so concurrent sessions cannot interleave the backup/write steps.
  async writeAutoSave(snapshot) {
    if (!this.db) throw new Error('DB not initialized');
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(['saves', 'content_meta'], 'readwrite');
      const saves = tx.objectStore('saves');
      const meta = tx.objectStore('content_meta');
      let previous;
      let activeContent;
      let savesReady = false;
      let metaReady = false;
      let failed = false;
      const fail = (error) => {
        if (failed) return;
        failed = true;
        reject(error || new Error('Autosave transaction failed'));
      };
      const commit = () => {
        if (!savesReady || !metaReady || failed) return;
        try {
          if (previous) saves.put(previous, 'auto_save_backup');
          const record = { ...snapshot, savedAt: Date.now() };
          if (activeContent?.contentId) record.contentId = activeContent.contentId;
          else delete record.contentId;
          saves.put(record, 'auto_save');
        } catch (error) {
          try { tx.abort(); } catch {}
          fail(error);
        }
      };
      const previousRequest = saves.get('auto_save');
      previousRequest.onsuccess = () => { previous = previousRequest.result; savesReady = true; commit(); };
      previousRequest.onerror = () => fail(previousRequest.error);
      const contentRequest = meta.get('active');
      contentRequest.onsuccess = () => { activeContent = contentRequest.result; metaReady = true; commit(); };
      contentRequest.onerror = () => fail(contentRequest.error);
      tx.oncomplete = () => { if (!failed) resolve(true); };
      tx.onerror = () => fail(tx.error);
      tx.onabort = () => fail(tx.error || new Error('Autosave transaction aborted'));
    });
  }

  async writeManualSave(key, snapshot) {
    if (!this.db) throw new Error('DB not initialized');
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(['saves', 'content_meta'], 'readwrite');
      const saves = tx.objectStore('saves');
      const meta = tx.objectStore('content_meta');
      const request = meta.get('active');
      request.onsuccess = () => {
        try {
          const record = { ...snapshot, savedAt: Date.now() };
          if (request.result?.contentId) record.contentId = request.result.contentId;
          else delete record.contentId;
          saves.put(record, key);
        } catch (error) {
          try { tx.abort(); } catch {}
          reject(error);
        }
      };
      request.onerror = () => reject(request.error || new Error('Manual save metadata read failed'));
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('Manual save failed'));
      tx.onabort = () => reject(tx.error || new Error('Manual save transaction aborted'));
    });
  }

  async deleteDatabase({ onBlocked = null } = {}) {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const request = indexedDB.deleteDatabase(DB_NAME);
      request.onblocked = () => {
        // Do not reject: the request remains pending and may succeed once other tabs close.
        if (typeof onBlocked === 'function') onBlocked();
      };
      request.onsuccess = () => {
        if (settled) return;
        settled = true;
        resolve(true);
      };
      request.onerror = () => {
        if (settled) return;
        settled = true;
        reject(request.error || new Error('IndexedDB database deletion failed'));
      };
    });
  }

  static get settingsKey() { return SETTINGS_KEY; }
}