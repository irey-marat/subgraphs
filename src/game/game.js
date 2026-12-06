// src/game/game.js

import { World } from '../world/world.js';
import { InputSystem } from '../input/input.js';
import { HUD } from '../ui/hud.js';
import { InventoryUI } from '../ui/inventory.js';
import { Minimap } from '../ui/minimap.js';
import { GlobalMap } from '../ui/global-map.js';
import { Menu } from '../ui/menu.js';
import { SettingsScreen, SettingsStore } from '../ui/settings-screen.js';
import { DataScreen } from '../ui/data-screen.js';
import { DebugOverlay } from '../render/debug.js';
import { Renderer, injectRendererStyles } from '../render/renderer.js';
import { SaveManager } from '../save/save-manager.js';
import { applyPlayerLoadout } from './loadout.js';
import { VIEW_W, VIEW_H, CELL_SIZE } from '../core/constants.js';
import { SimulationClock } from '../core/simulation-clock.js';

export class GameEngine {
  constructor(db, assets) {
    this.db = db;
    this.assets = assets;
    this.clock = new SimulationClock();
    this.world = new World(db, assets, this.clock);
    this.world.game = this;
    this.saveManager = new SaveManager(db, this.world);
    this.settings = new SettingsStore();

    this.lastTime = 0;
    this.running = false; // Backward-compatible mirror of state === RUNNING.
    this.state = GameEngine.STATE.READY;
    this.rafId = null;
    this.loopGeneration = 0;
    this.stateBeforeOperation = null;
    this.lifecycleListeners = [];
    this.lifecycleListenersBound = false;
    this.autoSaveTimer = 0;
    this.worldDataMissing = false;

    this.dom = null;
    this.renderer = null;
    this.debug = null;
    this.input = null;
  }

  async init() {
    injectRendererStyles();
    this.createDOM();
    this.bindUI();
    this.bindLifecycleListeners();

    this.world.eventBus.on('player:died', () => this.onPlayerDied());
    this.world.eventBus.on('player:respawned', () => this.onPlayerRespawned());

    try {
      await this.world.init();
      applyPlayerLoadout(this.world.player);
    } catch (err) {
      console.warn('[Subgraphs] World init failed (data missing?):', err.message);
      this.worldDataMissing = true;
      this.world.eventBus.emit('hud:message', 'Данные не загружены. Меню → Данные игры → Загрузить ZIP.');
      this.showDataPrompt();
    }
  }

  showDataPrompt() {
    const overlay = document.createElement('div');
    overlay.id = 'data-missing-prompt';
    overlay.style.cssText = `
      position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);
      background:rgba(0,0,0,0.95);border:2px solid #ff9800;border-radius:8px;
      padding:24px;z-index:1500;color:#eee;font-family:monospace;text-align:center;
      max-width:420px;
    `;
    overlay.innerHTML = `
      <h3 style="margin-top:0;color:#ff9800;">Данные игры не загружены</h3>
      <p>Чтобы начать играть, загрузите ZIP с данными игры.</p>
      <button id="open-data-screen" style="padding:8px 16px;background:#1565c0;color:#fff;border:none;cursor:pointer;margin-right:8px;">
        Открыть «Данные игры»
      </button>
      <button id="open-menu" style="padding:8px 16px;background:#555;color:#fff;border:none;cursor:pointer;">
        Меню
      </button>
    `;
    document.body.appendChild(overlay);

    overlay.querySelector('#open-data-screen').onclick = () => {
      overlay.remove();
      this.world.ui.dataScreen.toggle();
    };
    overlay.querySelector('#open-menu').onclick = () => {
      overlay.remove();
      this.world.ui.menu.toggle();
    };
  }

  async reloadWorld() {
    this.worldDataMissing = false;
    try {
      await this.world.init();
      applyPlayerLoadout(this.world.player);
      this.world.eventBus.emit('hud:message', 'Мир загружен');
    } catch (err) {
      console.warn('[Subgraphs] Reload failed:', err.message);
      this.worldDataMissing = true;
      this.showDataPrompt();
    }
  }

  createDOM() {
    const root = document.createElement('div');
    root.id = 'subgraphs-root';
    root.style.cssText = 'display:flex;flex-direction:row;gap:16px;margin:20px auto;user-select:none;width:auto;';
    document.body.appendChild(root);

    const viewport = document.createElement('div');
    viewport.id = 'viewport-container';
    viewport.style.cssText = `position:relative;width:${VIEW_W * CELL_SIZE}px;height:${VIEW_H * CELL_SIZE}px;overflow:hidden;flex-shrink:0;background:#000;`;
    root.appendChild(viewport);

    const gameCanvas = document.createElement('canvas');
    gameCanvas.width = VIEW_W * CELL_SIZE;
    gameCanvas.height = VIEW_H * CELL_SIZE;
    gameCanvas.style.cssText = 'position:absolute;top:0;left:0;z-index:1;cursor:crosshair;';
    viewport.appendChild(gameCanvas);

    const obstacleCanvas = document.createElement('canvas');
    obstacleCanvas.width = VIEW_W * CELL_SIZE;
    obstacleCanvas.height = VIEW_H * CELL_SIZE;
    obstacleCanvas.style.cssText = 'position:absolute;top:0;left:0;z-index:2;pointer-events:none;';
    viewport.appendChild(obstacleCanvas);

    const entityLayer = document.createElement('div');
    entityLayer.id = 'entity-layer';
    entityLayer.style.cssText = 'position:absolute;top:0;left:0;z-index:12;pointer-events:none;width:100%;height:100%;';
    viewport.appendChild(entityLayer);

    const sidebar = document.createElement('div');
    sidebar.style.cssText = 'display:flex;flex-direction:column;gap:12px;flex-shrink:0;';
    root.appendChild(sidebar);

    this.dom = { root, viewport, gameCanvas, obstacleCanvas, entityLayer, sidebar };
  }

  bindUI() {
    this.renderer = new Renderer(
      this.world,
      this.dom.gameCanvas,
      this.dom.obstacleCanvas,
      this.dom.entityLayer
    );

    this.input = new InputSystem(this.world);
    this.input.init(this.dom.gameCanvas);
    this.input.keyBindings = { ...this.settings.get('keyBindings') };

    const hud = new HUD(this.world);
    hud.mount(this.dom.sidebar);

    const minimap = new Minimap(this.world);
    minimap.mount(this.dom.sidebar);
    minimap.setVisible(this.settings.get('showMinimap'));

    const globalMap = new GlobalMap(this.world);
    globalMap.mount(this.dom.sidebar);
    globalMap.setVisible(this.settings.get('showGlobalMap'));

    const inventory = new InventoryUI(this.world);
    inventory.mount();

    this.debug = new DebugOverlay(this.world, this.dom.viewport);
    this.debug.setEnabled(!!this.settings.get('debug'));

    const settingsScreen = new SettingsScreen(this.world, this.input, this.settings, this.debug);
    settingsScreen.mount();

    const menu = new Menu(this.world, this.saveManager);
    menu.mount();

    const dataScreen = new DataScreen(this.world, this.db, this.saveManager);
    dataScreen.mount();
    dataScreen.onAfterImport = () => {
      if (this.worldDataMissing) this.reloadWorld();
    };

    this.world.ui = { hud, inventory, minimap, globalMap, menu, settings: settingsScreen, dataScreen };

    this.world.eventBus.on('sector:changed', () => {
      if (this.renderer) this.renderer.draw();
    });

    this.world.eventBus.on('settings:debug-changed', (enabled) => {
      this.debug.setEnabled(!!enabled);
    });

    this.world.eventBus.on('settings:maps-changed', ({ showMinimap, showGlobalMap }) => {
      this.world.ui.minimap.setVisible(showMinimap);
      this.world.ui.globalMap.setVisible(showGlobalMap);
    });
  }

  onPlayerDied() {
    this.world.eventBus.emit('hud:message', 'Вы погибли…');
  }

  onPlayerRespawned() {
    this.world.eventBus.emit('hud:message', 'Респавн');
  }

  bindLifecycleListeners() {
    if (this.lifecycleListenersBound) return;
    const onBlur = () => this.pause('window-blur');
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') this.pause('document-hidden');
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    this.lifecycleListeners.push(
      () => window.removeEventListener('blur', onBlur),
      () => document.removeEventListener('visibilitychange', onVisibilityChange)
    );
    this.lifecycleListenersBound = true;
  }

  start() {
    if (this.state === GameEngine.STATE.RUNNING) return false;
    if (this.state === GameEngine.STATE.STOPPING) return false;

    if (this.state === GameEngine.STATE.OPERATING) {
      this.stateBeforeOperation = GameEngine.STATE.RUNNING;
      return true;
    }

    this.setState(GameEngine.STATE.RUNNING);
    this.lastTime = performance.now();
    this.scheduleFrame();
    return true;
  }

  pause(reason = 'manual') {
    if (this.state === GameEngine.STATE.OPERATING) {
      this.stateBeforeOperation = GameEngine.STATE.PAUSED;
      this.input?.resetPressedKeys();
      if (reason === 'window-blur' || reason === 'document-hidden') {
        this.world.ui?.menu?.show({ pause: false });
      }
      return true;
    }
    if (this.state !== GameEngine.STATE.RUNNING) return false;

    this.pauseReason = reason;
    this.setState(GameEngine.STATE.PAUSED);
    this.stopLoop();
    this.input?.resetPressedKeys();
    if (reason === 'window-blur' || reason === 'document-hidden') {
      this.world.ui?.menu?.show({ pause: false });
    }
    return true;
  }

  resume() {
    if (this.state === GameEngine.STATE.OPERATING) {
      this.stateBeforeOperation = GameEngine.STATE.RUNNING;
      return true;
    }
    if (this.state !== GameEngine.STATE.PAUSED) return false;

    this.setState(GameEngine.STATE.RUNNING);
    // Reset the frame baseline so time spent in the pause is never simulated.
    this.lastTime = performance.now();
    this.scheduleFrame();
    return true;
  }

  setState(state) {
    const previous = this.state;
    const realNow = performance.now();
    if (previous === GameEngine.STATE.RUNNING && state !== GameEngine.STATE.RUNNING) {
      this.clock.pause(realNow);
    } else if (previous !== GameEngine.STATE.RUNNING && state === GameEngine.STATE.RUNNING) {
      this.clock.resume(realNow);
    }
    this.state = state;
    this.running = state === GameEngine.STATE.RUNNING;
    this.world?.eventBus?.emit('game:state-changed', state);
  }

  onWorldOperationChanged(operationCount) {
    const active = operationCount > 0;
    if (active) {
      if (this.state !== GameEngine.STATE.OPERATING) {
        this.stateBeforeOperation = this.state;
        this.setState(GameEngine.STATE.OPERATING);
        this.stopLoop();
        this.input?.resetPressedKeys();
      }
      return;
    }

    if (this.state !== GameEngine.STATE.OPERATING) return;
    const nextState = this.stateBeforeOperation || GameEngine.STATE.READY;
    this.stateBeforeOperation = null;
    this.setState(nextState);
    if (nextState === GameEngine.STATE.RUNNING) {
      this.lastTime = performance.now();
      this.scheduleFrame();
    }
  }

  scheduleFrame() {
    if (this.rafId !== null || this.state !== GameEngine.STATE.RUNNING) return;
    const generation = this.loopGeneration;
    let requestedId = null;
    requestedId = requestAnimationFrame((now) => {
      if (this.rafId === requestedId) this.rafId = null;
      this.loop(now, generation);
    });
    this.rafId = requestedId;
  }

  loop(now, generation = this.loopGeneration) {
    if (generation !== this.loopGeneration || this.state !== GameEngine.STATE.RUNNING) return;
    const dt = this.clock.advance(now) / 1000;
    this.lastTime = now;
    const gameNow = this.clock.now();

    if (!this.worldDataMissing && this.world.player && this.world.grid.sector) {
      if (this.world.player.isAlive) {
        const move = this.input.getMoveDir();
        if (move.dx !== 0 || move.dy !== 0) {
          this.world.tryPlayerMove(move.dx, move.dy);
        }
      }

      // A sector operation may begin during player movement; World also guards
      // update() itself so no simulation step can cross the operation boundary.
      if (this.state === GameEngine.STATE.RUNNING) this.world.update(dt, gameNow);

      if (this.state === GameEngine.STATE.RUNNING) {
        this.world.ui.hud.update(this.world.player, this.world.currentSectorId, this.world.aliveBotCount());
        this.world.ui.minimap.draw();
        this.world.ui.globalMap.draw();

        if (this.debug.enabled) this.debug.redraw();
        this.renderer.draw();

        if (now - this.autoSaveTimer > 5 * 60 * 1000) {
          this.autoSaveTimer = now;
          this.saveManager.saveAuto().catch((e) => console.error('[AutoSave]', e));
        }
      }
    }

    this.scheduleFrame();
  }

  stopLoop() {
    this.loopGeneration++;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  // stop() is a reversible simulation stop. Full runtime destruction and a
  // reusable READY application shell are implemented in the disposal stage.
  stop() {
    this.stopLoop();
    this.input?.resetPressedKeys();
    this.setState(GameEngine.STATE.READY);
  }

  destroyLifecycleListeners() {
    for (const off of this.lifecycleListeners) off();
    this.lifecycleListeners = [];
    this.lifecycleListenersBound = false;
  }
}

GameEngine.STATE = Object.freeze({
  READY: 'READY',
  RUNNING: 'RUNNING',
  PAUSED: 'PAUSED',
  OPERATING: 'OPERATING',
  STOPPING: 'STOPPING'
});