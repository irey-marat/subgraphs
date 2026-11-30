// src/core/db.js

const DB_NAME = 'subgraphs_db';
const DB_VERSION = 1;
const STORES = ['maps', 'transitions', 'sprites', 'sounds', 'saves', 'spawn_points', 'caches', 'global_layout'];

export class DBManager {
  constructor() {
    this.db = null;
  }

  async init() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        for (const name of STORES) {
          if (!db.objectStoreNames.contains(name)) {
            db.createObjectStore(name);
          }
        }
      };
      req.onsuccess = () => {
        this.db = req.result;
        resolve();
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
      if (store === 'saves') continue;
      await this.clear(store);
    }
  }

  async deleteAllSaves() {
    await this.clear('saves');
  }
}