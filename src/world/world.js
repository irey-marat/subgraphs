// src/world/world.js

import { GridSystem } from './grid.js';
import { CameraSystem } from './camera.js';
import { TransitionManager } from './transitions.js';
import { LOSCache } from './los-cache.js';
import { POIManager } from './poi.js';
import { SpawnManager } from './spawn-manager.js';
import { SoundManager } from '../core/sound.js';
import { TaskQueue } from '../core/task-queue.js';
import { SimulationClock } from '../core/simulation-clock.js';
import { EventBus } from '../core/event-bus.js';
import { Pathfinding } from '../ai/pathfinding.js';
import { RadioManager } from '../ai/communication.js';
import { GroupManager } from '../ai/group-manager.js';
import { BotBrain } from '../ai/bot-brain.js';
import { Entity, setProjectileClass } from '../entities/entity.js';
import { Projectile } from '../entities/projectile.js';
import { Inventory } from '../entities/inventory.js';
import { Stats } from '../entities/stats.js';
import {
  MAX_PROJECTILES, SAFE_ZONE, SOUND_LOUDNESS,
  SUPPRESSION_GAIN, SUPPRESSION_NEAR_RADIUS, WORLD_SIM, SPAWN
} from '../core/constants.js';
import { BELT_SLOTS } from '../entities/inventory.js';
import { WEAPONS } from '../data/weapons.js';
import { ARMOR_ITEMS } from '../data/armor.js';
import { BOT_PROFILES, BOT_PROFILE_WEIGHTS } from '../data/bots.js';
import { CONSUMABLE_ITEMS } from '../data/items.js';
import { GLOBAL_LAYOUT } from '../data/global-layout.js';
import { t } from '../core/strings.js';

const GRENADE_THROW_RANGE = 5;
const SAVE_VERSION = 2;

export class World {
  constructor(db, assets, clock = new SimulationClock()) {
    this.db = db;
    this.assets = assets;
    this.clock = clock;
    this.game = null;
    this.eventBus = new EventBus();
    this.taskQueue = new TaskQueue(this.clock);

    this.entities = new Map();
    this.projectiles = [];
    this.smokeClouds = [];
    this.player = null;

    this.selectedBeltSlot = null;

    this.currentSectorId = SAFE_ZONE.sectorId;
    this.grid = new GridSystem(db, this);
    this.camera = new CameraSystem();
    this.losCache = new LOSCache();
    this.poiManager = new POIManager(this);
    this.transitionManager = new TransitionManager(db, this);
    this.spawnManager = new SpawnManager(this);
    this.soundManager = new SoundManager(this);
    this.radioManager = new RadioManager(this);
    this.groupManager = new GroupManager(this);
    this.pathfinding = new Pathfinding(this);

    this.ui = null;
    this.inactiveSectors = new Map();
    this.sectorStates = new Map();
    this.lastNeighborTick = 0;
    this.lastRemoteTick = 0;
    this.lastSpawnCheck = 0;

    this._nextEntityId = 1;
    this.respawnTimer = null;
    this.respawnGeneration = 0;

    // Sector loads mutate shared GridSystem state. Serialize every operation
    // that replaces the active sector so async DB/assets work cannot interleave.
    this._sectorOperationQueue = Promise.resolve();
    this._sectorOperationCount = 0;
    this._transitionPromise = null;
    this._deferredEntityEvents = null;
    this.disposing = false;
    this.disposed = false;
    this._disposePromise = null;
  }

  init() {
    if (this.disposing || this.disposed) return Promise.resolve(false);
    this.cancelPendingRespawn();
    return this._enqueueSectorOperation(() => this._init());
  }

  async _init() {
    setProjectileClass(Projectile);

    await this.grid.loadSector(this.currentSectorId);
    await this.assets.preloadLevel(this.grid.sector);
    await this.assets.loadGlobalMap();
    await this.transitionManager.loadAll();
    await this.spawnManager.loadAllSpawnPoints();


    this.spawnPlayer();
    this.spawnInitialBots();

    this.camera.snapTo(this.player.gx, this.player.gy, this.grid.sector.width, this.grid.sector.height);
  }

  selectBeltSlot(index) {
    if (!this.player) return;
    if (index < 0 || index >= BELT_SLOTS) return;

    const item = this.player.inventory.getBelt(index);

    if (this.selectedBeltSlot === index) {
      this.selectedBeltSlot = null;
      this.eventBus.emit('hud:message', t('msg.itemDeselected'));
      this.eventBus.emit('belt:selection', null);
      return;
    }

    if (!item) {
      this.eventBus.emit('hud:message', t('msg.slotEmpty'));
      return;
    }

    this.selectedBeltSlot = index;
    const def = CONSUMABLE_ITEMS[item.id];
    const name = def ? t(def.nameKey) : item.id;
    this.eventBus.emit('hud:message', t('msg.itemSelected', { name }));
    this.eventBus.emit('belt:selection', index);
  }

  cancelSelection() {
    if (this.selectedBeltSlot === null) return;
    this.selectedBeltSlot = null;
    this.eventBus.emit('hud:message', t('msg.itemDeselected'));
    this.eventBus.emit('belt:selection', null);
  }

  useSelectedItemOnCell(gx, gy) {
    if (this.selectedBeltSlot === null) return false;
    const index = this.selectedBeltSlot;
    const item = this.player.inventory.getBelt(index);
    if (!item) {
      this.selectedBeltSlot = null;
      this.eventBus.emit('belt:selection', null);
      this.eventBus.emit('hud:message', t('msg.slotEmpty'));
      return false;
    }
    const def = CONSUMABLE_ITEMS[item.id];
    if (!def) return false;

    if (def.type === 'heal') {
      if (gx !== this.player.gx || gy !== this.player.gy) {
        this.selectedBeltSlot = null;
        this.eventBus.emit('belt:selection', null);
        this.eventBus.emit('hud:message', t('msg.noTargetToHeal'));
        return false;
      }
      const before = this.player.hp;
      this.player.hp = Math.min(this.player.maxHp, this.player.hp + def.healAmount);
      const healed = this.player.hp - before;
      this.player.inventory.useBelt(index);
      this.selectedBeltSlot = null;
      this.eventBus.emit('belt:selection', null);
      this.eventBus.emit('hud:message', t('msg.healed', { hp: healed }));
      return true;
    }

    if (def.type === 'grenade') {
      const dist = Math.max(Math.abs(gx - this.player.gx), Math.abs(gy - this.player.gy));
      if (dist > GRENADE_THROW_RANGE) {
        this.selectedBeltSlot = null;
        this.eventBus.emit('belt:selection', null);
        this.eventBus.emit('hud:message', t('msg.grenadeOutOfRange'));
        return false;
      }
      const ok = this.player.throwGrenade(gx, gy, item.id);
      if (ok) {
        this.selectedBeltSlot = null;
        this.eventBus.emit('belt:selection', null);
        this.eventBus.emit('hud:message', t('msg.grenadeThrown'));
        return true;
      } else {
        this.eventBus.emit('hud:message', t('msg.itemUseFailed'));
        return false;
      }
    }

    this.selectedBeltSlot = null;
    this.eventBus.emit('belt:selection', null);
    return false;
  }

  spawnPlayer() {
    const player = new Entity({
      id: 'player',
      type: 'player',
      gx: SAFE_ZONE.gx,
      gy: SAFE_ZONE.gy,
      profile: null,
      world: this
    });
    this.player = player;
    this.entities.set(player.id, player);
    return player;
  }

  spawnInitialBots() {
    const total = SPAWN.WORLD_BOTS;
    const allSectors = Object.keys(GLOBAL_LAYOUT.sectors).map(Number);

    let placed = 0;
    for (let i = 0; i < total; i++) {
      const sectorId = allSectors[Math.floor(Math.random() * allSectors.length)];
      if (sectorId === SAFE_ZONE.sectorId) continue;

      if (sectorId !== this.currentSectorId) {
        this.deferBotSpawn(sectorId);
        continue;
      }

      const profile = this.spawnManager.pickProfile(BOT_PROFILE_WEIGHTS);
      const pos = this.findFreeSpawnCell(sectorId);
      if (pos) {
        this.spawnBot(sectorId, pos.gx, pos.gy, profile);
        placed++;
      }
    }
    console.log('[World] initial bots placed in current sector:', placed);
  }

  deferBotSpawn(sectorId) {
    if (!this.sectorStates.has(sectorId)) {
      this.sectorStates.set(sectorId, { bots: [], pois: [] });
    }
    this.sectorStates.get(sectorId).bots.push({
      id: 'bot_' + (this._nextEntityId++),
      gx: null, gy: null,
      profileId: this.randomProfileId()
    });
  }

  randomProfileId() {
    const ids = Object.keys(BOT_PROFILES);
    return ids[Math.floor(Math.random() * ids.length)];
  }

  spawnBot(sectorId, gx, gy, profile) {
    if (sectorId === this.currentSectorId) {
      if (!this.grid.isWalkable(gx, gy, null)) {
        console.warn('[World] spawnBot rejected (not walkable):', { sectorId, gx, gy, obstacle: this.grid.getObstacleAtCell(gx, gy) });
        return null;
      }
    }

    const id = 'bot_' + (this._nextEntityId++);
    const bot = new Entity({ id, type: 'bot', gx, gy, profile, world: this });
    this.setupBot(bot, profile);
    this.entities.set(id, bot);
    this.emitEntityEvent('entity:spawned', bot);
    return bot;
  }

  _profileId(profile) {
    for (const k in BOT_PROFILES) {
      if (BOT_PROFILES[k] === profile) return k;
    }
    return 'assault';
  }

  setupBot(bot, profile) {
    bot.stats = new Stats(
      profile.stats.health,
      profile.stats.strength,
      profile.stats.accuracy,
      profile.stats.endurance
    );
    bot.hp = bot.stats.maxHp;
    bot.equipWeapon(profile.primaryWeapon);

    if (profile.secondaryWeapon) {
      bot.inventory.equip('secondary', {
        id: profile.secondaryWeapon,
        weight: WEAPONS[profile.secondaryWeapon].weight
      });
    }
    if (profile.armor.head) {
      bot.inventory.equip('head', { id: profile.armor.head, weight: ARMOR_ITEMS[profile.armor.head].weight });
    }
    if (profile.armor.body) {
      bot.inventory.equip('body', { id: profile.armor.body, weight: ARMOR_ITEMS[profile.armor.body].weight });
    }
    if (profile.armor.legs) {
      bot.inventory.equip('legs', { id: profile.armor.legs, weight: ARMOR_ITEMS[profile.armor.legs].weight });
    }
    if (profile.armor.foot) {
      bot.inventory.equip('foot', { id: profile.armor.foot, weight: ARMOR_ITEMS[profile.armor.foot].weight });
    }

    bot.inventory.setBelt(0, { ...CONSUMABLE_ITEMS.medkit });
    const grenade = Math.random() < 0.5 ? 'grenade_frag' : 'grenade_smoke';
    bot.inventory.setBelt(1, { ...CONSUMABLE_ITEMS[grenade] });

    if (Math.random() < 0.4) {
      bot.inventory.addToGrid({ id: 'medkit', weight: CONSUMABLE_ITEMS.medkit.weight });
    }
    if (Math.random() < 0.3) {
      const extraGrenade = Math.random() < 0.5 ? 'grenade_frag' : 'grenade_smoke';
      bot.inventory.addToGrid({ id: extraGrenade, weight: CONSUMABLE_ITEMS[extraGrenade].weight });
    }

    bot.botBrain = new BotBrain(bot, this, profile);
  }

  findFreeSpawnCell(sectorId) {
    const sector = this.grid.sector;
    if (!sector) return null;
    if (sectorId !== undefined && sector.id !== sectorId) {
      console.warn('[World] findFreeSpawnCell: sector mismatch', { requested: sectorId, current: sector.id });
    }
    for (let attempts = 0; attempts < 50; attempts++) {
      const gx = Math.floor(Math.random() * sector.width);
      const gy = Math.floor(Math.random() * sector.height);
      if (this.grid.isWalkable(gx, gy, null) && !this.isInSafeZone(gx, gy)) {
        if (this.grid.getObstacleAtCell(gx, gy)) continue;
        return { gx, gy };
      }
    }
    return null;
  }

  isInSafeZone(gx, gy) {
    if (this.currentSectorId !== SAFE_ZONE.sectorId) return false;
    return Math.max(Math.abs(gx - SAFE_ZONE.gx), Math.abs(gy - SAFE_ZONE.gy)) <= SAFE_ZONE.radius;
  }

  createSmokeCloud({ sectorId, gx, gy, radius, duration }) {
    this.smokeClouds.push({
      sectorId, gx, gy, radius, duration,
      createdAt: this.clock.now()
    });
    this.eventBus.emit('fx:smoke', { gx, gy, radius });
  }

  isSmokeAt(gx, gy) {
    const now = this.clock.now();
    for (const smoke of this.smokeClouds) {
      if (smoke.sectorId !== this.currentSectorId) continue;
      if (now - smoke.createdAt > smoke.duration) continue;
      const dist = Math.max(Math.abs(smoke.gx - gx), Math.abs(smoke.gy - gy));
      if (dist <= smoke.radius) return true;
    }
    return false;
  }

  updateSmoke(now) {
    this.smokeClouds = this.smokeClouds.filter((s) => now - s.createdAt < s.duration);
  }

  addProjectile(proj) {
    this.projectiles.push(proj);
    if (this.projectiles.length > MAX_PROJECTILES) {
      const oldest = this.projectiles.shift();
      if (oldest && oldest.destroy) oldest.destroy();
    }
  }

  getRelation(observer, target) {
    if (!observer || !target || observer === target) return 'neutral';

    if (typeof observer.getRelationTo === 'function') {
      const relation = observer.getRelationTo(target);
      if (relation === 'friendly' || relation === 'hostile' || relation === 'neutral') return relation;
    }

    if (observer.factionId != null && target.factionId != null) {
      return observer.factionId === target.factionId ? 'friendly' : 'hostile';
    }
    if (observer.teamId != null && target.teamId != null) {
      return observer.teamId === target.teamId ? 'friendly' : 'hostile';
    }

    // Compatibility fallback for the current two-side game model.
    if (typeof observer.isPlayer === 'boolean' && typeof target.isPlayer === 'boolean') {
      return observer.isPlayer === target.isPlayer ? 'friendly' : 'hostile';
    }
    return 'neutral';
  }

  checkHit(gx, gy, owner) {
    if (owner !== this.player) {
      if (this.player.isAlive && this.player.gx === gx && this.player.gy === gy) {
        const playerIsInvulnerable = this.player.invulnerableUntil > this.clock.now();
        if (!playerIsInvulnerable) return this.player;
        // Invulnerability protects the player; it must not make the entire
        // grid cell transparent to a projectile that may intersect another entity.
      }
    }
    for (const bot of this.entities.values()) {
      if (bot === owner) continue;
      if (bot.isPlayer) continue;
      if (!bot.isAlive) continue;
      if (bot.gx === gx && bot.gy === gy) return bot;
    }
    return null;
  }

  hitEffect(target, zone) {
    this.eventBus.emit('fx:hit', { gx: target.gx, gy: target.gy, zone });
  }

  emitSuppressionNear(gx, gy, target, source = null) {
    for (const e of this.entities.values()) {
      if (e === target || e === source) continue;
      if (!e.isAlive) continue;
      const d = Math.max(Math.abs(e.gx - gx), Math.abs(e.gy - gy));
      if (d <= SUPPRESSION_NEAR_RADIUS) {
        const supResist = e.stats.endurance / 20;
        e.suppression = Math.min(1.0, e.suppression + SUPPRESSION_GAIN * 0.5 * (1 - supResist));
      }
    }
  }

  explodeAt(x, y, { explosiveMass_g, radiusCells, shrapnelCount, shrapnelRange, owner }) {
    const cx = Math.floor(x);
    const cy = Math.floor(y);
    this.eventBus.emit('fx:explosion', { gx: cx, gy: cy, radius: radiusCells });
    this.soundManager.emitSound(cx, cy, SOUND_LOUDNESS.explosion, 'explosion', owner);

    const damageBase = (explosiveMass_g || 0) * 0.05;

    for (let dy = -radiusCells; dy <= radiusCells; dy++) {
      for (let dx = -radiusCells; dx <= radiusCells; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        if (dist > radiusCells) continue;
        const gx = cx + dx;
        const gy = cy + dy;
        const dmg = damageBase * (1 - dist / (radiusCells + 1));
        for (const e of this.entities.values()) {
          if (!e.isAlive) continue;
          if (e.gx !== gx || e.gy !== gy) continue;
          // Blast damage is physical: allies and the source are not immune.
          e.applyDamage(dmg, owner, null);
        }
      }
    }

    if (shrapnelCount > 0) {
      for (let i = 0; i < shrapnelCount; i++) {
        const angle = Math.random() * Math.PI * 2;
        const dist = 1 + Math.random() * shrapnelRange;
        const tx = Math.floor(cx + Math.cos(angle) * dist);
        const ty = Math.floor(cy + Math.sin(angle) * dist);
        for (const e of this.entities.values()) {
          if (!e.isAlive) continue;
          if (Math.abs(e.gx - tx) > 1 || Math.abs(e.gy - ty) > 1) continue;
          // Shrapnel follows the same physical collision rules as the blast.
          e.applyDamage(damageBase * 0.3 * (0.5 + Math.random() * 0.5), owner, null);
        }
      }
    }
  }

  removeEntity(entity, deathInfo = null) {
    if (deathInfo?.reason === 'death') {
      this.eventBus.emit('entity:died', {
        entity, entityId: entity.id, isPlayer: !!entity.isPlayer,
        gx: entity.gx, gy: entity.gy, sectorId: this.currentSectorId,
        source: deathInfo.source || null, damage: deathInfo.damage ?? null,
        zone: deathInfo.zone || null, time: this.clock.now()
      });
    }
    this.entities.delete(entity.id);
    if (entity.isPlayer) {
      this.onPlayerDeath();
    } else {
      this.dropBotLoot(entity);
    }
    this.emitEntityEvent('entity:removed', entity);
  }

  cancelPendingRespawn() {
    if (this.respawnTimer !== null) {
      this.taskQueue.cancel(this.respawnTimer);
      this.respawnTimer = null;
    }
    this.respawnGeneration = (this.respawnGeneration || 0) + 1;
    return this.respawnGeneration;
  }

  onPlayerDeath() {
    this.selectedBeltSlot = null;
    this.eventBus.emit('belt:selection', null);
    this.eventBus.emit('player:died');

    const generation = this.cancelPendingRespawn();
    this.respawnTimer = this.taskQueue.schedule(3000, () => {
      if (generation !== this.respawnGeneration) return;
      this.respawnTimer = null;
      this.respawnPlayer(generation);
    });
  }

  async respawnPlayer(generation = this.respawnGeneration) {
    if (generation !== this.respawnGeneration || !this.player) return;
    if (this.currentSectorId !== SAFE_ZONE.sectorId) {
      await this.transitionToSector(SAFE_ZONE.sectorId, SAFE_ZONE.gx, SAFE_ZONE.gy);
      // If another sector transition was already underway, the request above
      // joined it. Re-check and issue the safe-zone transition once that
      // operation has released its lock.
      if (generation !== this.respawnGeneration || !this.player) return;
      if (this.currentSectorId !== SAFE_ZONE.sectorId) {
        await this.transitionToSector(SAFE_ZONE.sectorId, SAFE_ZONE.gx, SAFE_ZONE.gy);
      }
    }
    // A save load or world reinitialization may invalidate this respawn while
    // the sector transition is awaiting database/assets work.
    if (generation !== this.respawnGeneration || !this.player) return;
    const player = this.player;
    player.hp = player.maxHp;
    player.suppression = 0;
    player.recoil = 0;
    player.isReloading = false;
    player.reloadEndTime = 0;
    player.reloadToken++;
    player.currentBurstId = null;
    player.gx = SAFE_ZONE.gx;
    player.gy = SAFE_ZONE.gy;
    player.invulnerableUntil = this.clock.now() + 1500;

    this.selectedBeltSlot = null;
    this.eventBus.emit('belt:selection', null);

    this.entities.set(player.id, player);
    if (this.grid.sector) {
      this.camera.snapTo(player.gx, player.gy, this.grid.sector.width, this.grid.sector.height);
    }
    this.resetAllBotsAI();
    this.eventBus.emit('hud:message', t('msg.respawned'));
    this.eventBus.emit('player:respawned');
  }

  resetAllBotsAI() {
    for (const bot of this.entities.values()) {
      if (bot.isPlayer || !bot.botBrain) continue;
      bot.botBrain.state = 'patrol';
      bot.botBrain.stateEntryTime = this.clock.now();
      bot.botBrain.currentIntent = 'patrol';
      bot.botBrain.interest = 0;
      bot.botBrain.awareness = 0;
      bot.botBrain.lastSeenPlayerPos = null;
      bot.botBrain.alertPosition = null;
      bot.botBrain.coverPosition = null;
      bot.botBrain.firingPosition = null;
      bot.botBrain.tempMoveTarget = null;
      bot.botBrain.isAiming = false;
      bot.botBrain.lastBurstEndTime = 0;
      bot.currentBurstId = null;
      bot.isReloading = false;
      bot.reloadEndTime = 0;
      bot.reloadToken++;
      if (bot.botBrain) bot.botBrain.lastPublishedAllyAction = null;
      bot.recoil = 0;
      bot.suppression = 0;
      bot.lastShotTime = 0;
    }
    if (this.groupManager) {
      this.groupManager.groups.clear();
      this.groupManager.botToGroup.clear();
    }
  }

  dropBotLoot(bot) {
    const items = [];
    for (const slot of Object.values(bot.inventory.slots)) {
      if (slot && slot.id) items.push({ id: slot.id });
    }
    for (let y = 0; y < bot.inventory.grid.length; y++) {
      for (let x = 0; x < bot.inventory.grid[y].length; x++) {
        const e = bot.inventory.grid[y][x];
        if (e && e.gx === x && e.gy === y) items.push({ id: e.item.id });
      }
    }
    for (const b of bot.inventory.belt) {
      if (b) items.push({ id: b.id });
    }
    if (items.length > 0) {
      this.poiManager.createLoot({
        sectorId: this.currentSectorId,
        gx: bot.gx,
        gy: bot.gy,
        items
      });
    }
  }

  collectPOILoot(poi, entity) {
    if (!entity.isPlayer) return;
    const items = poi.data.items || [];
    const remainingItems = [];
    for (const item of items) {
      const def = CONSUMABLE_ITEMS[item.id] || WEAPONS[item.id] || ARMOR_ITEMS[item.id];
      if (!def) {
        // Preserve unrecognized items rather than silently deleting them.
        remainingItems.push(item);
        continue;
      }
      const ok = entity.inventory.addToGrid({ id: item.id, weight: def.weight || 0.5 });
      if (ok) {
        this.eventBus.emit('hud:message', t('msg.pickedUp', { name: t(def.nameKey), count: 1 }));
      } else {
        remainingItems.push(item);
        this.eventBus.emit('hud:message', t('msg.inventoryFull'));
      }
    }
    poi.data.items = remainingItems;
    if (remainingItems.length === 0) this.poiManager.markDepleted(poi);
  }

  handleClick(gx, gy) {
    if (!this.player || this.player.hp <= 0) return;

    if (this.selectedBeltSlot !== null) {
      this.useSelectedItemOnCell(gx, gy);
      return;
    }

    let targetBot = null;
    for (const e of this.entities.values()) {
      if (e.isPlayer || !e.isAlive) continue;
      if (e.gx === gx && e.gy === gy) { targetBot = e; break; }
    }
    if (targetBot) {
      this.player.shoot(gx, gy);
      return;
    }
    const dx = Math.abs(gx - this.player.gx);
    const dy = Math.abs(gy - this.player.gy);
    if (dx <= 1 && dy <= 1 && (dx !== 0 || dy !== 0)) {
      if (this.grid.isWalkable(gx, gy, this.player)) {
        this.tryPlayerMove(gx - this.player.gx, gy - this.player.gy);
      }
    }
  }

  tryPlayerMove(dx, dy) {
    if (this._sectorOperationCount > 0 || this._transitionPromise) return;
    if (!this.player || !this.grid.sector) return;
    if (this.player.moveCooldown > 0) return;
    const nx = this.player.gx + dx;
    const ny = this.player.gy + dy;
    if (!this.grid.isWalkable(nx, ny, this.player)) return;
    this.player.moveDirection = { dx, dy };
    this.player.faceMovementDirection();
    this.player.gx = nx;
    this.player.gy = ny;
    this.player.moveCooldown = 0.15;
    this.soundManager.emitSound(nx, ny, SOUND_LOUDNESS.footstep, 'footstep', this.player);

    const tr = this.grid.getTransitionAt(nx, ny);
    if (tr) { this.handleTransition(tr); return; }

    this.camera.update(this.player.gx, this.player.gy, this.grid.sector.width, this.grid.sector.height);
  }

  createAlertPOI(gx, gy) {
    this.poiManager.createAlert({ sectorId: this.currentSectorId, gx, gy });
  }

  handleTransition(tr) {
    return this.transitionToSector(tr.to.sectorId, tr.to.gx, tr.to.gy);
  }

  emitEntityEvent(type, entity) {
    if (this._deferredEntityEvents) {
      this._deferredEntityEvents.push({ type, entity });
      return;
    }
    this.eventBus.emit(type, entity);
  }

  flushEntityEvents() {
    const events = this._deferredEntityEvents || [];
    this._deferredEntityEvents = null;
    for (const { type, entity } of events) this.eventBus.emit(type, entity);
  }

  discardEntityEvents() {
    this._deferredEntityEvents = null;
  }

  _enqueueSectorOperation(operation) {
    if (this.disposing || this.disposed) return Promise.resolve(false);
    this._sectorOperationCount++;
    this.game?.onWorldOperationChanged?.(this._sectorOperationCount);
    const result = this._sectorOperationQueue.then(operation, operation);
    const tracked = result.finally(() => {
      this._sectorOperationCount = Math.max(0, this._sectorOperationCount - 1);
      this.game?.onWorldOperationChanged?.(this._sectorOperationCount);
    });
    // The stable queue must include the finalizer, so waiting for it also
    // guarantees the operation count/state transition has completed.
    this._sectorOperationQueue = tracked.catch(() => {});
    return tracked;
  }

  whenSectorStable() {
    return this._sectorOperationQueue;
  }

  clearTransientCombatState() {
    this.taskQueue.clear();
    this.soundManager?.clear();
    for (const projectile of this.projectiles) {
      if (projectile && projectile.destroy) projectile.destroy();
    }
    this.projectiles = [];

    // Burst and reload callbacks live in TaskQueue. Cancel the matching entity
    // state as well, otherwise a cleared reload leaves the player reloading forever.
    if (this.player) {
      this.player.currentBurstId = null;
      this.player.reloadToken++;
      this.player.isReloading = false;
      this.player.reloadEndTime = 0;
    }
  }

  transitionToSector(targetSectorId, entryGx, entryGy) {
    // Repeated movement frames can encounter the same transition tile while
    // loading. Do not enqueue duplicate sector changes.
    if (this._transitionPromise) return this._transitionPromise;

    const operation = this._enqueueSectorOperation(() =>
      this._performSectorTransition(targetSectorId, entryGx, entryGy)
    );
    const tracked = operation.finally(() => {
      if (this._transitionPromise === tracked) this._transitionPromise = null;
    });
    this._transitionPromise = tracked;
    return tracked;
  }

  async _performSectorTransition(targetSectorId, entryGx, entryGy) {
    // All asynchronous preparation happens before touching the active world.
    const stagedGrid = await this.grid.prepareSector(targetSectorId);
    await this.assets.preloadLevel(stagedGrid.sector);

    const previous = {
      currentSectorId: this.currentSectorId,
      grid: {
        sector: this.grid.sector, transitions: this.grid.transitions,
        spawnPoints: this.grid.spawnPoints, occupancy: this.grid.occupancy,
        obstacleList: this.grid.obstacleList, obstacleAnchors: this.grid.obstacleAnchors,
        skippedObstacles: this.grid._skippedObstacles
      },
      entities: new Map(this.entities),
      sectorStates: new Map(this.sectorStates),
      pois: new Map(this.poiManager.pois),
      poiNextId: this.poiManager.nextId,
      player: this.player ? { gx: this.player.gx, gy: this.player.gy, moveCooldown: this.player.moveCooldown } : null,
      nextEntityId: this._nextEntityId,
      selectedBeltSlot: this.selectedBeltSlot,
      smokeClouds: this.smokeClouds,
      camera: { x: this.camera.x, y: this.camera.y },
      groups: new Map(this.groupManager?.groups || []),
      botToGroup: new Map(this.groupManager?.botToGroup || [])
    };

    this._deferredEntityEvents = [];
    try {
      this.saveSectorState(previous.currentSectorId);
      for (const [id, entity] of Array.from(this.entities)) {
        if (entity.isPlayer) continue;
        this.entities.delete(id);
        this.emitEntityEvent('entity:removed', entity);
      }

      this.grid.commitSector(stagedGrid);
      this.currentSectorId = targetSectorId;
      this.player.gx = entryGx;
      this.player.gy = entryGy;
      this.player.moveCooldown = 0.15;
      this.selectedBeltSlot = null;

      this.restoreSectorState(targetSectorId);
      if (this.aliveBotCount() === 0) this.spawnInitialBotsForSector(targetSectorId);

      this.smokeClouds = this.smokeClouds.filter((smoke) => smoke.sectorId === targetSectorId);
      if (this.groupManager) {
        this.groupManager.groups.clear();
        this.groupManager.botToGroup.clear();
      }
      this.camera.snapTo(this.player.gx, this.player.gy, this.grid.sector.width, this.grid.sector.height);
    } catch (err) {
      this.currentSectorId = previous.currentSectorId;
      this.grid.commitSector({
        ...previous.grid,
        _skippedObstacles: previous.grid.skippedObstacles
      });
      this.entities = previous.entities;
      this.sectorStates = previous.sectorStates;
      this.poiManager.pois = previous.pois;
      this.poiManager.nextId = previous.poiNextId;
      if (this.player && previous.player) Object.assign(this.player, previous.player);
      this._nextEntityId = previous.nextEntityId;
      this.selectedBeltSlot = previous.selectedBeltSlot;
      this.smokeClouds = previous.smokeClouds;
      this.camera.x = previous.camera.x;
      this.camera.y = previous.camera.y;
      if (this.groupManager) {
        this.groupManager.groups = previous.groups;
        this.groupManager.botToGroup = previous.botToGroup;
      }
      this.discardEntityEvents();
      throw err;
    }

    this.clearTransientCombatState();
    this.flushEntityEvents();
    this.eventBus.emit('belt:selection', null);
    this.eventBus.emit('hud:message', t('msg.entered', { name: this.grid.sector.name || targetSectorId }));
    this.eventBus.emit('sector:changed', targetSectorId);
  }

  spawnInitialBotsForSector(sectorId) {
    if (sectorId === SAFE_ZONE.sectorId) return;
    const count = 4 + Math.floor(Math.random() * 4);
    for (let i = 0; i < count; i++) {
      const profile = this.spawnManager.pickProfile(BOT_PROFILE_WEIGHTS);
      const pos = this.findFreeSpawnCell(sectorId);
      if (pos) this.spawnBot(sectorId, pos.gx, pos.gy, profile);
    }
  }

  aliveBotCount() {
    let n = 0;
    for (const e of this.entities.values()) if (!e.isPlayer && e.isAlive) n++;
    return n;
  }

  saveSectorState(sectorId) {
    const bots = [];
    for (const e of this.entities.values()) {
      if (e.isPlayer) continue;
      bots.push({
        id: e.id,
        gx: e.gx, gy: e.gy, hp: e.hp,
        profileId: this._profileId(e.profile),
        brainState: e.botBrain ? e.botBrain.serializeState() : null,
        inventory: e.inventory.serialize(),
        currentWeaponId: e.currentWeaponId,
        currentAmmo: e.currentAmmo,
        weaponAmmo: { ...e.weaponAmmo },
        facingAngle: e.facingAngle,
        activeWeaponSlot: e.activeWeaponSlot
      });
    }
    const pois = this.poiManager.getForSector(sectorId).map((p) => ({ ...p }));
    this.sectorStates.set(sectorId, { bots, pois });
  }


  restoreSmokeClouds(savedClouds) {
    const now = this.clock.now();
    this.smokeClouds = (savedClouds || []).flatMap((saved) => {
      const duration = Math.max(0, Number(saved.duration) || 0);
      const smoke = {
        sectorId: saved.sectorId,
        gx: saved.gx,
        gy: saved.gy,
        radius: saved.radius,
        duration
      };
      const remainingMs = saved.remainingMs;
      const remaining = Number.isFinite(remainingMs)
        ? Math.max(0, Math.min(duration, remainingMs))
        : duration;
      if (remaining <= 0) return [];
      return [{ ...smoke, createdAt: now - (duration - remaining) }];
    });
  }

  restoreSectorState(sectorId) {
    const saved = this.sectorStates.get(sectorId);
    if (!saved) return;

    this.poiManager.replaceSector(sectorId, saved.pois || []);

    const pendingBots = [];
    for (const b of saved.bots) {
      const profile = BOT_PROFILES[b.profileId] || BOT_PROFILES.assault;

      let spawnPos;
      if (b.gx !== null && b.gy !== null && this.grid.isWalkable(b.gx, b.gy, null)) {
        spawnPos = { gx: b.gx, gy: b.gy };
      } else {
        spawnPos = this.findFreeSpawnCell(sectorId);
      }
      if (!spawnPos) {
        console.warn('[World] restoreSectorState: no free spawn for bot; keeping it pending', b.id);
        pendingBots.push(b);
        continue;
      }

      const bot = new Entity({ id: b.id, type: 'bot', gx: spawnPos.gx, gy: spawnPos.gy, profile, world: this });
      this.setupBot(bot, profile);
      if (b.hp !== undefined) bot.hp = b.hp;
      if (b.inventory) bot.inventory = Inventory.deserialize(b.inventory);
      if (b.currentWeaponId) bot.currentWeaponId = b.currentWeaponId;
      if (b.currentAmmo !== undefined) bot.currentAmmo = b.currentAmmo;
      if (b.weaponAmmo) bot.weaponAmmo = { ...b.weaponAmmo };
      else if (bot.currentWeaponId) bot.weaponAmmo[bot.currentWeaponId] = bot.currentAmmo;
      if (b.facingAngle !== undefined) bot.facingAngle = b.facingAngle;
      if (b.activeWeaponSlot) bot.activeWeaponSlot = b.activeWeaponSlot;

      if (bot.botBrain && b.brainState) {
        bot.botBrain.deserializeState(b.brainState);
      }

      this.entities.set(bot.id, bot);
      this.emitEntityEvent('entity:spawned', bot);
    }

    if (pendingBots.length > 0) {
      this.sectorStates.set(sectorId, { bots: pendingBots, pois: saved.pois || [] });
    } else {
      this.sectorStates.delete(sectorId);
    }
  }

  update(dt, now) {
    if (this.disposing || this.disposed) return;
    if (this._sectorOperationCount > 0 || this._transitionPromise) return;
    if (!this.player || !this.grid.sector) return;

    this.taskQueue.update(now);
    this.poiManager.update(now);
    this.spawnManager.update(now);
    this.updateSmoke(now);

    if (this.groupManager) {
      this.groupManager.updateGroups(now);
    }

    this.player.moveCooldown = Math.max(0, this.player.moveCooldown - dt);
    this.player.updateRecovery(dt);

    for (const e of this.entities.values()) {
      if (e.isPlayer) continue;
      if (!e.isAlive) continue;
      e.updateRecovery(dt);
      if (e.botBrain) e.botBrain.update(now);
    }

    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i];
      const alive = p.update(dt);
      if (!alive) {
        if (p.destroy) p.destroy();
        this.projectiles.splice(i, 1);
      }
    }

    this.updateNeighborSectors(now);
    this.updateRemoteSectors(now);
  }

  updateNeighborSectors(now) {
    if (now - this.lastNeighborTick < WORLD_SIM.NEIGHBOR_INTERVAL_MS) return;
    this.lastNeighborTick = now;
  }

  updateRemoteSectors(now) {
    if (now - this.lastRemoteTick < WORLD_SIM.REMOTE_INTERVAL_MS) return;
    this.lastRemoteTick = now;
  }

  dispose() {
    if (this._disposePromise) return this._disposePromise;
    if (this.disposed) return Promise.resolve();
    this.disposing = true;
    this.cancelPendingRespawn();
    this._disposePromise = (async () => {
      // Let operations already admitted to the queue finish; no new ones are accepted.
      await this.whenSectorStable();
      this.clearTransientCombatState();
      for (const entity of this.entities.values()) {
        entity.botBrain?.dispose?.();
        entity.destroy?.();
      }
      this.entities.clear();
      this.player = null;
      this.smokeClouds = [];
      this.poiManager?.pois?.clear();
      this.groupManager?.groups?.clear();
      this.groupManager?.botToGroup?.clear();
      this.radioManager?.dispose?.();
      this.spawnManager?.dispose?.();
      this.inactiveSectors.clear();
      this.sectorStates.clear();
      this.grid.sector = null;
      this.ui = null;
      this.eventBus.clear();
      this.game = null;
      this.disposed = true;
      this.disposing = false;
    })();
    return this._disposePromise;
  }

  serialize() {
    if (this.disposing || this.disposed) throw new Error('World is being disposed');
    const sectorStates = [];
    for (const [sectorId, s] of this.sectorStates.entries()) {
      sectorStates.push({
        sectorId,
        bots: s.bots.map((b) => ({ ...b })),
        pois: this.poiManager.serializeList(s.pois)
      });
    }

    const currentBots = [];
    for (const e of this.entities.values()) {
      if (e.isPlayer) continue;
      currentBots.push({
        id: e.id,
        gx: e.gx, gy: e.gy, hp: e.hp,
        profileId: this._profileId(e.profile),
        brainState: e.botBrain ? e.botBrain.serializeState() : null,
        inventory: e.inventory.serialize(),
        currentWeaponId: e.currentWeaponId,
        currentAmmo: e.currentAmmo,
        weaponAmmo: { ...e.weaponAmmo },
        facingAngle: e.facingAngle,
        activeWeaponSlot: e.activeWeaponSlot
      });
    }
    const currentPois = this.poiManager.serializeList(this.poiManager.getForSector(this.currentSectorId));

    const currentSectorState = {
      sectorId: this.currentSectorId,
      bots: currentBots,
      pois: currentPois
    };

    return {
      version: SAVE_VERSION,
      savedAt: Date.now(),
      currentSectorId: this.currentSectorId,
      player: this.player ? this.player.serialize() : null,
      selectedBeltSlot: this.selectedBeltSlot,
      sectorStates,
      currentSectorState,
      allPois: this.poiManager.serialize(),
      smokeClouds: this.smokeClouds
        .filter((s) => this.clock.now() - s.createdAt < s.duration)
        .map((s) => ({
          sectorId: s.sectorId,
          gx: s.gx,
          gy: s.gy,
          radius: s.radius,
          duration: s.duration,
          remainingMs: Math.max(0, s.duration - (this.clock.now() - s.createdAt))
        })),
      nextEntityId: this._nextEntityId
    };
  }

  deserialize(data) {
    if (!data) return;

    // Invalidate a pending respawn immediately, even if a sector transition
    // already owns the queue and the actual restore must wait for it.
    this.cancelPendingRespawn();
    return this._enqueueSectorOperation(() => this._deserialize(data));
  }

  async _deserialize(data) {
    const targetSectorId = data.currentSectorId || SAFE_ZONE.sectorId;

    // Stage every asynchronous dependency and deserialize failure-prone value
    // before replacing the currently playable world.
    const stagedGrid = await this.grid.prepareSector(targetSectorId);
    await this.assets.preloadLevel(stagedGrid.sector);

    const savedPlayer = data.player ? {
      hp: data.player.hp,
      stats: Stats.deserialize(data.player.stats),
      inventory: Inventory.deserialize(data.player.inventory),
      gx: data.player.gx,
      gy: data.player.gy,
      activeWeaponSlot: data.player.activeWeaponSlot,
      currentWeaponId: data.player.currentWeaponId,
      currentAmmo: data.player.currentAmmo,
      weaponAmmo: data.player.weaponAmmo ? { ...data.player.weaponAmmo } : {},
      facingAngle: data.player.facingAngle,
      xp: data.player.xp,
      level: data.player.level,
      pointsAvailable: data.player.pointsAvailable
    } : null;

    const stagedPoiManager = new POIManager(this);
    stagedPoiManager.deserialize(data.allPois || []);
    const stagedSectorStates = new Map();
    for (const state of data.sectorStates || []) {
      stagedSectorStates.set(state.sectorId, {
        bots: state.bots || [],
        pois: stagedPoiManager.deserializeList(state.pois)
      });
    }
    if (data.currentSectorState) {
      const state = data.currentSectorState;
      stagedSectorStates.set(state.sectorId, {
        bots: state.bots || [],
        pois: stagedPoiManager.deserializeList(state.pois)
      });
    }

    const playerFields = this.player ? {
      hp: this.player.hp, stats: this.player.stats, inventory: this.player.inventory,
      gx: this.player.gx, gy: this.player.gy, activeWeaponSlot: this.player.activeWeaponSlot,
      currentWeaponId: this.player.currentWeaponId, currentAmmo: this.player.currentAmmo,
      weaponAmmo: this.player.weaponAmmo, facingAngle: this.player.facingAngle,
      xp: this.player.xp, level: this.player.level, pointsAvailable: this.player.pointsAvailable,
      currentBurstId: this.player.currentBurstId, reloadToken: this.player.reloadToken,
      isReloading: this.player.isReloading, reloadEndTime: this.player.reloadEndTime
    } : null;
    const previous = {
      currentSectorId: this.currentSectorId,
      grid: {
        sector: this.grid.sector, transitions: this.grid.transitions,
        spawnPoints: this.grid.spawnPoints, occupancy: this.grid.occupancy,
        obstacleList: this.grid.obstacleList, obstacleAnchors: this.grid.obstacleAnchors,
        skippedObstacles: this.grid._skippedObstacles
      },
      entities: new Map(this.entities),
      sectorStates: new Map(this.sectorStates),
      pois: new Map(this.poiManager.pois), poiNextId: this.poiManager.nextId,
      playerFields, smokeClouds: this.smokeClouds,
      selectedBeltSlot: this.selectedBeltSlot,
      nextEntityId: this._nextEntityId,
      camera: { x: this.camera.x, y: this.camera.y },
      groups: new Map(this.groupManager?.groups || []),
      botToGroup: new Map(this.groupManager?.botToGroup || [])
    };

    this._deferredEntityEvents = [];
    try {
      this.grid.commitSector(stagedGrid);
      this.currentSectorId = targetSectorId;

      if (savedPlayer && this.player) Object.assign(this.player, savedPlayer);
      this.selectedBeltSlot = data.selectedBeltSlot || null;
      for (const entity of this.entities.values()) {
        if (!entity.isPlayer) this.emitEntityEvent('entity:removed', entity);
      }
      this.entities.clear();
      if (this.player) this.entities.set(this.player.id, this.player);

      this.sectorStates = stagedSectorStates;
      this.poiManager.pois = stagedPoiManager.pois;
      this.poiManager.nextId = stagedPoiManager.nextId;
      this._nextEntityId = data.nextEntityId || 1;
      this.restoreSmokeClouds(data.smokeClouds || []);
      this.restoreSectorState(this.currentSectorId);

      if (this.groupManager) {
        this.groupManager.groups.clear();
        this.groupManager.botToGroup.clear();
      }
      if (this.grid.sector && this.player) {
        this.camera.snapTo(this.player.gx, this.player.gy, this.grid.sector.width, this.grid.sector.height);
      }
    } catch (err) {
      this.currentSectorId = previous.currentSectorId;
      this.grid.commitSector({ ...previous.grid, _skippedObstacles: previous.grid.skippedObstacles });
      this.entities = previous.entities;
      this.sectorStates = previous.sectorStates;
      this.poiManager.pois = previous.pois;
      this.poiManager.nextId = previous.poiNextId;
      if (this.player && previous.playerFields) Object.assign(this.player, previous.playerFields);
      this.smokeClouds = previous.smokeClouds;
      this.selectedBeltSlot = previous.selectedBeltSlot;
      this._nextEntityId = previous.nextEntityId;
      this.camera.x = previous.camera.x;
      this.camera.y = previous.camera.y;
      if (this.groupManager) {
        this.groupManager.groups = previous.groups;
        this.groupManager.botToGroup = previous.botToGroup;
      }
      this.discardEntityEvents();
      throw err;
    }

    this.clearTransientCombatState();
    this.flushEntityEvents();
  }
}