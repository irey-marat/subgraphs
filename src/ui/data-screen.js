// src/ui/data-screen.js

import { DBManager } from '../core/db.js';
import { t } from '../core/strings.js';

export class DataScreen {
  constructor(db, { onBack = null, onDataChanged = null, onPurge = null } = {}) {
    this.db = db;
    this.onBack = onBack;
    this.onDataChanged = onDataChanged;
    this.onPurge = onPurge;
    this.container = null;
    this.visible = false;
    this.stats = null;
    this.destroyed = false;
    this.fileInput = null;
    this.busy = false;
    this.pendingOperations = new Set();
    this.renderGeneration = 0;
  }

  mount(parent = document.body) {
    if (this.container || this.destroyed) return;
    this.container = document.createElement('div');
    this.container.id = 'data-screen';
    this.container.style.cssText = `
      position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);
      background:rgba(0,0,0,0.96);border:2px solid #555;border-radius:8px;
      padding:20px;z-index:1500;display:none;color:#eee;font-family:monospace;
      font-size:13px;max-width:520px;width:calc(100% - 40px);max-height:85vh;overflow:auto;
    `;
    parent.appendChild(this.container);
  }

  async toggle() {
    if (this.destroyed || !this.container) return;
    if (this.visible) this.hide();
    else await this.show();
  }

  async show() {
    if (this.destroyed || !this.container || this.visible) return;
    this.visible = true;
    this.container.style.display = 'block';
    await this.render();
  }

  hide() {
    if (!this.container) return;
    this.visible = false;
    this.container.style.display = 'none';
  }

  async collectStats() {
    const [maps, transitions, sprites, sounds, spawnPoints, saves] = await Promise.all([
      this.db.getAllKeys('maps'), this.db.getAllKeys('transitions'),
      this.db.getAllKeys('sprites'), this.db.getAllKeys('sounds'),
      this.db.getAllKeys('spawn_points'), this.db.getAllKeys('saves')
    ]);
    return {
      maps: maps.length, transitions: transitions.length, sprites: sprites.length,
      sounds: sounds.length, spawnPoints: spawnPoints.length, saves: saves.length
    };
  }

  async render() {
    if (this.destroyed || !this.container) return;
    const generation = ++this.renderGeneration;
    const stats = await this.collectStats();
    if (this.destroyed || !this.container || generation !== this.renderGeneration) return;
    this.stats = stats;
    const s = stats;
    const hasData = s.maps > 0 && s.sprites > 0;

    this.container.innerHTML = `
      <h3 style="margin-top:0;">${t('data.title')}</h3>
      <div style="margin-bottom:12px;padding:8px;background:#1a1a1a;border-radius:4px;">
        <div>${t('data.maps')}: ${s.maps}</div>
        <div>${t('data.transitions')}: ${s.transitions}</div>
        <div>${t('data.sprites')}: ${s.sprites}</div>
        <div>${t('data.sounds')}: ${s.sounds}</div>
        <div>${t('data.spawnPoints')}: ${s.spawnPoints}</div>
        <div>${t('save.title')}: ${s.saves}</div>
      </div>
      ${!hasData ? `<div style="color:#ff9800;margin-bottom:12px;">${t('data.noData')}</div>` : ''}
      <div id="data-status" role="status" style="min-height:18px;margin-bottom:8px;color:#bbb;"></div>
      <div style="display:flex;flex-direction:column;gap:8px;">
        <button id="data-import" style="padding:8px;background:#1565c0;color:#fff;border:none;cursor:pointer;">${t('data.import')}</button>
        <button id="data-reset-world" style="padding:8px;background:#8a5a00;color:#fff;border:none;cursor:pointer;">${t('data.resetWorld')}</button>
        <button id="data-purge" style="padding:8px;background:#b71c1c;color:#fff;border:none;cursor:pointer;">${t('data.purge')}</button>
        <button id="data-back" style="padding:8px;background:#555;color:#fff;border:none;cursor:pointer;">${t('settings.back')}</button>
      </div>
      <div style="margin-top:10px;color:#888;font-size:11px;line-height:1.4;">
        ${t('data.resetWorldHint')}<br>${t('data.purgeHint')}
      </div>
    `;

    this.container.querySelector('#data-back').onclick = () => {
      this.hide();
      this.onBack?.();
    };
    this.container.querySelector('#data-import').onclick = () => this.openImportDialog();
    this.container.querySelector('#data-reset-world').onclick = () => this.trackOperation(this.handleResetWorld());
    this.container.querySelector('#data-purge').onclick = () => this.trackOperation(this.handlePurge());
    this.setBusy(this.busy);
  }

  setStatus(message) {
    const status = this.container?.querySelector('#data-status');
    if (status) status.textContent = message || '';
  }

  setBusy(busy) {
    this.busy = !!busy;
    for (const selector of ['#data-import', '#data-reset-world', '#data-purge', '#data-back']) {
      const button = this.container?.querySelector(selector);
      if (button) button.disabled = this.busy;
    }
  }

  openImportDialog() {
    if (this.destroyed || this.busy) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.zip';
    input.style.display = 'none';
    document.body.appendChild(input);
    this.fileInput = input;
    input.onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file || this.destroyed) { input.remove(); return; }
      try {
        await this.trackOperation(this.importZip(file));
      } catch (err) {
        console.error('[DataScreen] Import failed:', err);
        this.setStatus(`Ошибка импорта: ${err.message || err}`);
        alert(`Не удалось импортировать архив: ${err.message || err}`);
      } finally {
        input.remove();
        if (this.fileInput === input) this.fileInput = null;
      }
    };
    input.click();
  }

  trackOperation(promise) {
    this.pendingOperations.add(promise);
    promise.then(() => this.pendingOperations.delete(promise), () => this.pendingOperations.delete(promise));
    return promise;
  }

  async whenIdle() {
    while (this.pendingOperations.size) {
      await Promise.allSettled(Array.from(this.pendingOperations));
    }
  }

  async importZip(file) {
    if (this.destroyed || this.busy) return false;
    this.setBusy(true);
    try {
      const hasData = this.stats && this.stats.maps > 0;
      if (hasData && !confirm(t('data.importConfirm'))) return false;
      if (!window.JSZip) {
        const script = document.createElement('script');
        script.src = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
        await new Promise((resolve, reject) => {
          script.onload = resolve;
          script.onerror = () => { script.remove(); reject(new Error('Failed to load ZIP library')); };
          document.head.appendChild(script);
        });
      }
      const zip = await window.JSZip.loadAsync(file);
      const files = Object.values(zip.files).filter((entry) => !entry.dir);
      const findJson = (suffix) => files.find((entry) => entry.name.endsWith(suffix));
      const readJson = async (suffix, fallback) => {
        const entry = findJson(suffix);
        return entry ? JSON.parse(await entry.async('string')) : fallback;
      };

      // Parse and validate the complete archive before touching IndexedDB.
      const manifest = await readJson('manifest.json', null);
      let datasetId = 'legacy-import';
      let schemaVersion = 1;
      if (manifest !== null) {
        if (!manifest || typeof manifest.datasetId !== 'string' || !manifest.datasetId.trim() ||
            !Number.isInteger(manifest.schemaVersion) || manifest.schemaVersion !== 1 ||
            !Array.isArray(manifest.files) || !manifest.files.every((item) => typeof item === 'string')) {
          throw new Error('Некорректный manifest.json или неподдерживаемая версия формата');
        }
        const archiveNames = new Set(files.map((entry) => entry.name));
        const missing = manifest.files.filter((name) => !archiveNames.has(name));
        if (missing.length) throw new Error(`В архиве отсутствуют файлы из manifest.json: ${missing.slice(0, 3).join(', ')}`);
        datasetId = manifest.datasetId.trim();
        schemaVersion = manifest.schemaVersion;
      }

      const mapsJson = await readJson('sector_maps.json', null);
      if (!mapsJson) throw new Error('В архиве отсутствует sector_maps.json');
      const mapObject = mapsJson.sector_maps || mapsJson;
      if (!mapObject || typeof mapObject !== 'object' || Array.isArray(mapObject) || !Object.keys(mapObject).length) {
        throw new Error('sector_maps.json не содержит корректных карт');
      }
      const maps = Object.entries(mapObject).map(([id, value]) => {
        const key = Number(id);
        if (!Number.isFinite(key) || !value || typeof value !== 'object') throw new Error(`Некорректная карта: ${id}`);
        return [key, value];
      });

      const transitionsJson = await readJson('transitions.json', { transitions: [] });
      const transitionList = transitionsJson.transitions || transitionsJson;
      if (!Array.isArray(transitionList)) throw new Error('Некорректный transitions.json');
      const transitions = transitionList.map((tr) => {
        if (!tr?.from || !tr?.to || !Number.isFinite(Number(tr.from.sectorId)) || !Number.isFinite(Number(tr.from.gx)) || !Number.isFinite(Number(tr.from.gy))) {
          throw new Error('Некорректная запись перехода между секторами');
        }
        return [`${tr.from.sectorId}|${tr.from.gx}|${tr.from.gy}`, tr];
      });

      const spawnJson = await readJson('spawn_points.json', {});
      const spawnList = spawnJson.spawn_points || spawnJson;
      const spawnPoints = [];
      if (Array.isArray(spawnList)) {
        for (const point of spawnList) {
          if (!point || point.sectorId === undefined) throw new Error('Некорректная точка появления');
          spawnPoints.push([point.sectorId, { points: [point] }]);
        }
      } else if (spawnList && typeof spawnList === 'object') {
        for (const [id, value] of Object.entries(spawnList)) {
          const key = Number(id);
          if (!Number.isFinite(key) || !value || typeof value !== 'object') throw new Error(`Некорректные точки появления: ${id}`);
          spawnPoints.push([key, value]);
        }
      } else throw new Error('Некорректный spawn_points.json');

      const sprites = [];
      const sounds = [];
      const seenSprites = new Set();
      const seenSounds = new Set();
      const assetHashes = [];
      for (const entry of files) {
        const isSprite = entry.name.includes('/sprites/');
        const isSound = entry.name.includes('/sounds/');
        if (!isSprite && !isSound) continue;
        const name = entry.name.split('/').pop().replace(/\.[^.]+$/, '');
        if (!name) throw new Error(`Некорректное имя ресурса: ${entry.name}`);
        const target = isSprite ? sprites : sounds;
        const seen = isSprite ? seenSprites : seenSounds;
        if (seen.has(name)) throw new Error(`Повторяющийся ресурс: ${name}`);
        seen.add(name);
        const blob = await entry.async('blob');
        if (!blob || !blob.size) throw new Error(`Пустой файл ресурса: ${entry.name}`);
        target.push([name, blob]);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let assetHash;
        if (globalThis.crypto?.subtle) {
          const digest = await crypto.subtle.digest('SHA-256', bytes);
          assetHash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
        } else {
          let hash = 2166136261;
          for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619);
          assetHash = (hash >>> 0).toString(16);
        }
        assetHashes.push(`${isSprite ? 's' : 'a'}:${name}:${assetHash}`);
      }
      if (!sprites.length) throw new Error('В архиве отсутствуют спрайты');

      const fingerprintSource = JSON.stringify({
        maps, transitions, spawnPoints, assets: assetHashes.sort()
      });
      let contentId;
      if (globalThis.crypto?.subtle) {
        const bytes = new TextEncoder().encode(fingerprintSource);
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        contentId = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
      } else {
        let hash = 2166136261;
        for (let i = 0; i < fingerprintSource.length; i++) hash = Math.imul(hash ^ fingerprintSource.charCodeAt(i), 16777619);
        contentId = `fnv-${(hash >>> 0).toString(16)}`;
      }

      contentId = `${datasetId}:${contentId}`;
      await this.db.replaceContent({ maps, transitions, sprites, sounds, spawnPoints, contentId, datasetId, schemaVersion });
      this.onDataChanged?.({ contentChanged: true, contentId, datasetId });
      await this.render();
      this.setStatus(t('data.imported'));
      alert(t('data.imported'));
      return true;
    } finally {
      this.setBusy(false);
    }
  }

  async handleResetWorld() {
    if (this.destroyed || this.busy) return false;
    if (!confirm(t('data.resetWorldConfirm'))) return false;
    this.setBusy(true);
    try {
      await this.db.resetWorld();
      await this.render();
      this.setStatus(t('data.resetWorldDone'));
      this.onDataChanged?.(); // The application shell refreshes save availability.
      return true;
    } catch (err) {
      this.setStatus(`Не удалось сбросить прохождение: ${err.message || err}`);
      alert(`Не удалось сбросить прохождение: ${err.message || err}`);
      return false;
    } finally {
      this.setBusy(false);
    }
  }

  async handlePurge() {
    if (this.destroyed || this.busy) return false;
    if (!confirm(t('data.purgeConfirm'))) return false;
    this.setBusy(true);
    this.setStatus(t('data.purgeStarting'));
    try {
      await this.db.deleteDatabase({ onBlocked: () => this.setStatus(t('data.purgeBlocked')) });
      localStorage.removeItem(DBManager.settingsKey);
      this.setStatus(t('data.purgeDone'));
      this.onPurge?.();
      return true;
    } catch (err) {
      // If deletion failed before the database was removed, reopen the connection
      // so the app shell remains usable and the user can retry.
      try { await this.db.init(); } catch {}
      this.setStatus(`Не удалось полностью удалить данные: ${err.message || err}`);
      alert(`Не удалось полностью удалить данные: ${err.message || err}`);
      return false;
    } finally {
      this.setBusy(false);
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.renderGeneration++;
    this.fileInput?.remove();
    this.fileInput = null;
    this.container?.remove();
    this.container = null;
  }
}
