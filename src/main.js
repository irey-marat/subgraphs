// src/main.js

import { DBManager } from './core/db.js';
import { AssetManager } from './core/assets.js';
import { GameEngine } from './game/game.js';
import { DataScreen } from './ui/data-screen.js';

(async function main() {
  'use strict';

  // Render the application entry screen before opening IndexedDB. If the database
  // is blocked or unavailable, the user still gets a visible error instead of a blank page.
  const shell = document.createElement('div');
  shell.id = 'subgraphs-app-shell';
  shell.style.cssText = 'max-width:520px;margin:12vh auto;padding:28px;background:#111;border:1px solid #555;border-radius:8px;color:#eee;font:14px monospace;text-align:center;';
  shell.innerHTML = `
    <h2 style="margin:0 0 18px;">Subgraphs</h2>
    <div style="display:flex;flex-direction:column;gap:10px;">
      <button id="sg-new" disabled style="padding:10px;background:#2e7d32;color:#fff;border:0;cursor:pointer;">Новая игра</button>
      <button id="sg-continue" disabled style="padding:10px;background:#1565c0;color:#fff;border:0;cursor:pointer;">Продолжить</button>
      <button id="sg-data" disabled style="padding:10px;background:#555;color:#fff;border:0;cursor:pointer;">Данные игры</button>
    </div>
    <div id="sg-status" role="status" style="margin-top:14px;color:#aaa;min-height:18px;">Инициализация…</div>
  `;
  document.body.appendChild(shell);

  const status = shell.querySelector('#sg-status');
  const newButton = shell.querySelector('#sg-new');
  const continueButton = shell.querySelector('#sg-continue');
  const dataButton = shell.querySelector('#sg-data');
  const db = new DBManager();
  let assets = null;
  let game = null;
  let starting = false;
  let dataScreen = null;

  function showShell(message = '') {
    dataScreen?.hide();
    shell.style.display = 'block';
    status.textContent = message;
    refreshContinue().catch((err) => console.error('[Subgraphs] Save lookup failed:', err));
  }

  async function latestSaveKey() {
    const candidates = ['auto_save', 'auto_save_backup', 'manual_save_1', 'manual_save_2', 'manual_save_3'];
    const [activeContent, ...entries] = await Promise.all([
      db.get('content_meta', 'active'),
      ...candidates.map(async (key) => ({ key, data: await db.get('saves', key) }))
    ]);
    entries.sort((a, b) => (b.data?.savedAt || 0) - (a.data?.savedAt || 0));
    return entries.find((entry) => entry.data &&
      (!activeContent?.contentId || entry.data.contentId === activeContent.contentId))?.key || null;
  }

  async function refreshContinue() {
    const key = await latestSaveKey();
    continueButton.disabled = !key || starting || !assets;
    continueButton.style.opacity = key ? '1' : '0.45';
    continueButton.title = key ? 'Загрузить последнее совместимое сохранение' : 'Совместимых сохранений пока нет';
  }

  async function startSession(loadKey = null) {
    if (starting || game || !assets || dataScreen?.visible || dataScreen?.busy || dataScreen?.pendingOperations?.size) return;
    starting = true;
    newButton.disabled = true;
    continueButton.disabled = true;
    dataButton.disabled = true;
    status.textContent = 'Запуск игры…';
    shell.style.display = 'none';

    const session = new GameEngine(db, assets, {
      onExit: () => {
        if (game === session) game = null;
        if (window.__subgraphs) window.__subgraphs.game = null;
        showShell('Игровая сессия завершена.');
      }
    });
    game = session;
    window.__subgraphs.game = session;

    try {
      const initialized = await session.init();
      if (initialized === false) throw new Error('Session initialization was cancelled');
      if (loadKey && !session.worldDataMissing) {
        const loaded = await session.saveManager.load(loadKey);
        if (!loaded) session.world.eventBus.emit('hud:message', 'Сохранение несовместимо или не удалось загрузить; начата новая игра.');
      }
      session.start();
    } catch (err) {
      console.error('[Subgraphs] Session start failed:', err);
      await session.dispose();
      if (game === session) game = null;
      window.__subgraphs.game = null;
      showShell('Не удалось запустить игру. Подробности в консоли.');
    } finally {
      starting = false;
      newButton.disabled = false;
      dataButton.disabled = false;
      refreshContinue().catch(() => {});
    }
  }

  try {
    await db.init({ onBlocked: () => { status.textContent = 'Ожидание доступа к базе данных. Закройте другие вкладки игры.'; status.style.color = '#ff9800'; } });
    assets = new AssetManager(db);
    dataScreen = new DataScreen(db, {
      onBack: () => showShell(),
      onDataChanged: ({ contentChanged } = {}) => {
        if (contentChanged) assets.invalidateContent();
        refreshContinue().catch((err) => console.error('[Subgraphs] Save lookup failed:', err));
        status.textContent = 'Данные игры обновлены.';
      },
      onPurge: () => window.location.reload()
    });
    dataScreen.mount();

    newButton.onclick = () => startSession();
    dataButton.onclick = () => {
      if (game || starting || dataScreen.busy || dataScreen.pendingOperations.size) return;
      shell.style.display = 'none';
      dataScreen.show();
    };
    continueButton.onclick = async () => {
      const key = await latestSaveKey();
      if (key) await startSession(key);
    };

    window.__subgraphs = { game: null, db, assets, dataScreen };
    window.addEventListener('pagehide', () => {
      if (game) game.dispose().finally(() => assets.dispose());
      else assets.dispose();
    }, { once: true });

    newButton.disabled = false;
    dataButton.disabled = false;
    await refreshContinue();
    showShell();
    console.log('[Subgraphs] Application ready');
  } catch (err) {
    console.error('[Subgraphs] Application bootstrap failed:', err);
    status.textContent = `Не удалось открыть базу данных игры: ${err?.message || err}. Перезагрузите страницу и проверьте, не открыта ли игра в другой вкладке.`;
    status.style.color = '#ff9800';
  }
})();
