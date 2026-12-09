// src/ui/menu.js

import { t } from '../core/strings.js';

export class Menu {
  constructor(world, saveManager) {
    this.world = world;
    this.saveManager = saveManager;
    this.container = null;
    this.visible = false;
    this.savesVisible = false;
    this.destroyed = false;
    this.renderGeneration = 0;
  }

  mount() {
    this.container = document.createElement('div');
    this.container.id = 'menu-screen';
    this.container.style.cssText = `
      position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);
      background:rgba(0,0,0,0.95);border:2px solid #555;border-radius:8px;
      padding:24px;z-index:1002;display:none;color:#eee;font-family:monospace;
      min-width:360px;
    `;
    (this.world.game?.dom?.overlayLayer || document.body).appendChild(this.container);
  }

  toggle() {
    if (this.visible) {
      this.hide({ resume: true });
    } else {
      this.show();
    }
  }

  show({ pause = true } = {}) {
    if (this.destroyed || !this.container) return false;
    if (this.visible) return false;
    this.visible = true;
    this.savesVisible = false;
    this.container.style.display = 'block';
    if (pause) this.world.game?.pause('menu');
    this.render();
    return true;
  }

  hide({ resume = false } = {}) {
    if (this.destroyed || !this.container) return;
    this.visible = false;
    this.savesVisible = false;
    this.container.style.display = 'none';
    if (resume) this.world.game?.resume();
  }

  async render() {
    if (this.destroyed || !this.container) return;
    const generation = ++this.renderGeneration;
    const saves = await this.saveManager.listSaves();
    if (this.destroyed || generation !== this.renderGeneration || !this.container) return;

    const saveRow = (label, data, key) => {
      const when = data ? new Date(data.savedAt).toLocaleString() : '—';
      return `
        <div style="display:flex;gap:4px;align-items:center;margin-bottom:4px;">
          <span style="flex:1;">${label}</span>
          <span style="font-size:10px;color:#888;min-width:120px;text-align:right;">${when}</span>
          ${data ? `<button data-load="${key}" style="padding:2px 6px;background:#2e7d32;color:#fff;border:none;cursor:pointer;">${t('menu.load')}</button>` : ''}
          ${data ? `<button data-del="${key}" style="padding:2px 6px;background:#b71c1c;color:#fff;border:none;cursor:pointer;">${t('common.delete')}</button>` : ''}
        </div>
      `;
    };

    const manualRows = saves.manual.map((m) => {
      const key = 'manual_save_' + m.slot;
      const row = saveRow('Ручное ' + m.slot, m.data, key);
      const saveBtn = `<button data-save="${m.slot}" style="padding:2px 6px;background:#1565c0;color:#fff;border:none;cursor:pointer;margin-left:4px;">${t('menu.save')}</button>`;
      return row.replace('</div>', saveBtn + '</div>');
    }).join('');

    this.container.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
        <h2 style="margin:0;">${t('menu.title')}</h2>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:16px;">
        <button data-action="resume" style="padding:8px;background:#2e7d32;color:#fff;border:none;cursor:pointer;">${t('common.close')}</button>
        <button data-action="settings" style="padding:8px;background:#555;color:#fff;border:none;cursor:pointer;">${t('menu.settings')}</button>
        <button data-action="saves" style="padding:8px;background:#555;color:#fff;border:none;cursor:pointer;">${t('save.title')}</button>
        <button data-action="quit" style="padding:8px;background:#b71c1c;color:#fff;border:none;cursor:pointer;">${t('menu.quit')}</button>
      </div>
      <div id="menu-saves" style="display:none;border-top:1px solid #555;padding-top:12px;">
        <h4 style="margin-top:0;">${t('save.title')}</h4>
        ${saves.auto ? saveRow(t('save.auto'), saves.auto, 'auto_save') : `<div style="color:#888;margin-bottom:4px;">${t('save.auto')}: ${t('save.empty')}</div>`}
        ${saves.autoBackup ? saveRow(t('save.auto') + ' (резерв)', saves.autoBackup, 'auto_save_backup') : ''}
        ${manualRows}
      </div>
    `;

    const savesPanel = this.container.querySelector('#menu-saves');
    if (savesPanel) savesPanel.style.display = this.savesVisible ? 'block' : 'none';

    this.container.querySelectorAll('button[data-action]').forEach((btn) => {
      btn.onclick = () => this.handle(btn.dataset.action);
    });

    this.container.querySelectorAll('button[data-save]').forEach((btn) => {
      btn.onclick = async () => {
        if (this.destroyed || this.world.game?.state === 'STOPPING') return;
        await this.saveManager.saveManual(Number(btn.dataset.save));
        if (!this.destroyed) await this.render();
      };
    });

    this.container.querySelectorAll('button[data-load]').forEach((btn) => {
      btn.onclick = async () => {
        if (this.destroyed || this.world.game?.state === 'STOPPING') return;
        const key = btn.dataset.load;
        if (key === 'auto_save') await this.saveManager.loadAuto();
        else if (key === 'auto_save_backup') await this.saveManager.loadAutoBackup();
        else if (key.startsWith('manual_save_')) await this.saveManager.loadManual(Number(key.split('_').pop()));
        if (this.destroyed) return;
        this.toggle();
        this.world.eventBus.emit('hud:message', t('save.loaded'));
      };
    });

    this.container.querySelectorAll('button[data-del]').forEach((btn) => {
      btn.onclick = async () => {
        if (this.destroyed || this.world.game?.state === 'STOPPING') return;
        if (!confirm(t('save.deleteConfirm'))) return;
        await this.saveManager.deleteSave(btn.dataset.del);
        if (!this.destroyed) await this.render();
      };
    });
  }

  async handle(action) {
    if (this.destroyed || this.world.game?.state === 'STOPPING') return;
    if (action === 'resume') this.hide({ resume: true });
    else if (action === 'quit') {
      const button = this.container?.querySelector('button[data-action="quit"]');
      if (button) button.disabled = true;
      try {
        const ok = await this.world.game?.quit();
        if (ok === false && !this.destroyed) this.world.eventBus.emit('hud:message', 'Не удалось завершить игру: сохранение не выполнено');
      } catch (err) {
        console.error('[Menu] Quit failed:', err);
        if (!this.destroyed) this.world.eventBus.emit('hud:message', 'Не удалось завершить игру. Подробности в консоли.');
      } finally {
        if (!this.destroyed && button?.isConnected) button.disabled = false;
      }
    } else if (action === 'settings') {
      this.hide();
      this.world.ui.settings.toggle();
    } else if (action === 'saves') {
      this.savesVisible = !this.savesVisible;
      const el = this.container.querySelector('#menu-saves');
      if (el) el.style.display = this.savesVisible ? 'block' : 'none';
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.renderGeneration++;
    this.container?.remove();
    this.container = null;
  }
}