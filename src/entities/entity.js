// src/entities/entity.js

import { Stats } from './stats.js';
import { Inventory } from './inventory.js';
import { CELL_SIZE, BOT_TURN_DELAY_MS, SPRITE_ANGLE_OFFSET, SUPPRESSION_GAIN, SOUND_LOUDNESS } from '../core/constants.js';
import { WEAPONS } from '../data/weapons.js';
import { ARMOR_ITEMS } from '../data/armor.js';
import { AMMUNITION_TYPES, getCharacterSpriteKey } from '../data/ammunition.js';

export class Entity {
  constructor({ id, type, gx, gy, profile, world }) {
    this.id = id;
    this.type = type;
    this.gx = gx;
    this.gy = gy;
    this.world = world;
    this.isPlayer = type === 'player';
    this.profile = profile || null;

    this.stats = new Stats();
    this.hp = this.stats.maxHp;
    this.inventory = new Inventory();

    this.moveCooldown = 0;
    this.moveDirection = { dx: 0, dy: 0 };
    this.isMoving = false;
    // Grid movement is instantaneous, so keep a short explicit movement window
    // for weapon accuracy instead of relying on the never-updated isMoving flag.
    this.movementUntil = 0;

    this.spriteElement = null;
    this.hpBarElement = null;
    this.facingAngle = 0;
    this.lastTurnTime = this.world.clock.now();
    this.lastMoveOrTurn = this.lastTurnTime;

    this.activeWeaponSlot = 'primary';
    this.currentWeaponId = null;
    this.currentAmmo = 0;
    this.weaponAmmo = {};
    this.isReloading = false;
    this.reloadEndTime = 0;
    this.reloadToken = 0;
    this.lastShotTime = -1e12;

    this.recoil = 0;
    this.suppression = 0;
    this.currentBurstId = null;
    this.bloom = 0;

    this.botBrain = null;
    this.xp = 0;
    this.level = 1;
    this.pointsAvailable = 0;
    this.invulnerableUntil = 0;
  }

  get maxHp() { return this.stats.maxHp; }
  get isAlive() { return this.hp > 0; }

  getActiveWeapon() {
    return WEAPONS[this.currentWeaponId] || null;
  }

  equipWeapon(weaponId) {
    const weapon = WEAPONS[weaponId];
    if (!weapon) return false;
    this.currentWeaponId = weaponId;
    const inventorySlot = weapon.slot === 'primary' ? 'weapon' : weapon.slot;
    this.inventory.equip(inventorySlot, { id: weaponId, weight: weapon.weight });
    this.currentAmmo = weapon.magazineSize;
    this.weaponAmmo[weaponId] = this.currentAmmo;
    this.reloadToken++;
    this.isReloading = false;
    this.reloadEndTime = 0;
    return true;
  }

  switchWeaponSlot() {
    const targetSlot = this.activeWeaponSlot === 'primary' ? 'secondary' : 'primary';
    const invSlot = targetSlot === 'primary' ? 'weapon' : 'secondary';
    const item = this.inventory.slots[invSlot];
    if (!item) return false;
    const weapon = WEAPONS[item.id];
    if (!weapon) return false;
    if (this.currentWeaponId) this.weaponAmmo[this.currentWeaponId] = this.currentAmmo;
    this.reloadToken++; // Invalidates any delayed reload callback for the old weapon.
    this.activeWeaponSlot = targetSlot;
    this.currentWeaponId = item.id;
    this.currentAmmo = this.weaponAmmo[item.id] !== undefined
      ? this.weaponAmmo[item.id]
      : weapon.magazineSize;
    this.weaponAmmo[item.id] = this.currentAmmo;
    this.isReloading = false;
    this.reloadEndTime = 0;
    this.currentBurstId = null;
    this.bloom = 0;
    return true;
  }

  getDistanceTo(targetGx, targetGy, metric = 'chebyshev') {
    const dx = Math.abs(targetGx - this.gx);
    const dy = Math.abs(targetGy - this.gy);
    return metric === 'euclidean' ? Math.hypot(dx, dy) : Math.max(dx, dy);
  }

  faceMovementDirection(movementDurationMs = 150) {
    if (this.moveDirection.dx !== 0 || this.moveDirection.dy !== 0) {
      const now = this.world.clock.now();
      this.facingAngle = Math.atan2(this.moveDirection.dy, this.moveDirection.dx);
      this.lastMoveOrTurn = now;
      this.movementUntil = Math.max(this.movementUntil || 0, now + Math.max(0, movementDurationMs));
    }
  }

  faceTarget(targetGx, targetGy) {
    const dx = targetGx - this.gx;
    const dy = targetGy - this.gy;
    if (dx === 0 && dy === 0) return;

    const targetAngle = Math.atan2(dy, dx);
    let angleDelta = targetAngle - this.facingAngle;
    angleDelta = Math.atan2(Math.sin(angleDelta), Math.cos(angleDelta));
    if (Math.abs(angleDelta) > 0.015) {
      this.facingAngle = targetAngle;
      this.lastMoveOrTurn = this.world.clock.now();
    }
  }

  smoothFaceTarget(targetGx, targetGy, _now) {
    // AI currently supplies wall-clock timestamps; aiming state belongs to the
    // simulation clock and must freeze with the rest of entity behavior.
    const now = this.world.clock.now();
    const dx = targetGx - this.gx;
    const dy = targetGy - this.gy;
    if (dx === 0 && dy === 0) return;

    const elapsed = now - this.lastTurnTime;
    if (elapsed < BOT_TURN_DELAY_MS) return;

    const targetAngle = Math.atan2(dy, dx);
    let angleDelta = targetAngle - this.facingAngle;
    angleDelta = Math.atan2(Math.sin(angleDelta), Math.cos(angleDelta));
    const maxTurn = 3.0 * Math.min(elapsed / 1000, 0.3);
    const turn = Math.max(-maxTurn, Math.min(maxTurn, angleDelta));

    if (Math.abs(turn) > 0.015) {
      this.facingAngle += turn;
      this.facingAngle = Math.atan2(Math.sin(this.facingAngle), Math.cos(this.facingAngle));
      this.lastMoveOrTurn = now;
    }
    this.lastTurnTime = now;
  }

  updateSpriteRotation() {
    if (this.spriteElement) {
      this.spriteElement.style.transform = 'rotate(' + (this.facingAngle + SPRITE_ANGLE_OFFSET) + 'rad)';
      this.spriteElement.style.transformOrigin = (CELL_SIZE / 2) + 'px ' + (CELL_SIZE / 2) + 'px';
    }
  }

  calculateAccuracy(weapon) {
    const now = this.world.clock.now();
    let acc = weapon.accuracy;

    acc *= (1 - this.suppression * 0.5);

    const isMoving = this.isMoving || now < (this.movementUntil || 0);
    if (isMoving) acc *= (1 - weapon.movementPenalty);

    const aimTime = weapon.aimTime || 250;
    const aimProgress = Math.max(0, Math.min(1, (now - this.lastMoveOrTurn) / aimTime));
    acc *= (0.55 + 0.45 * aimProgress);

    if (now - this.lastShotTime > 600) {
      acc *= weapon.firstShotMultiplier || 1.0;
    }

    acc += (this.stats.endurance - 10) * 0.02;

    acc -= this.bloom;

    return Math.max(0.08, Math.min(0.97, acc));
  }

  shoot(targetGx, targetGy, options = {}) {
    const weapon = this.getActiveWeapon();
    if (!weapon) return false;
    const now = this.world.clock.now();
    if (this.isReloading) return false;
    if (now - this.lastShotTime < weapon.fireRate) return false;
    if (this.currentAmmo <= 0) { this.reload(); return false; }
    if (this.getDistanceTo(targetGx, targetGy, 'euclidean') > weapon.range) return false;

    const visible = this.world.losCache.hasLineOfSight(
      this.world.grid, this.gx, this.gy, targetGx, targetGy, now
    );
    if (!visible) return false;

    // Player aiming is controlled directly by the input target. Bots must
    // retain the orientation reached by their gradual aiming process.
    if (this.isPlayer) this.faceTarget(targetGx, targetGy);
    this.updateSpriteRotation();

    const burst = weapon.burstCount > 1;
    const actualBurst = burst
      ? (weapon.burstCount > 2 ? weapon.burstCount + Math.floor(Math.random() * 3) - 1 : weapon.burstCount)
      : 1;

    // A guarded burst can be rejected before its first projectile. Only emit
    // shot noise/alerts after confirming that at least one projectile fired.
    const fired = burst
      ? this.fireBurst(targetGx, targetGy, weapon, actualBurst, options)
      : this.fireSingle(targetGx, targetGy, weapon);
    if (!fired) return false;

    const loudness = SOUND_LOUDNESS[weapon.ammoId] || 0.5;
    this.world.soundManager.emitSound(this.gx, this.gy, loudness, 'gunshot', this);
    this.world.createAlertPOI(this.gx, this.gy);
    return true;
  }

  fireBurst(targetGx, targetGy, weapon, burstCount, options = {}) {
    const burstId = Date.now() + '_' + Math.random();
    this.currentBurstId = burstId;
    let fired = 0;
    const self = this;
    const weaponId = this.currentWeaponId;
    const finishBurst = () => {
      self.currentBurstId = null;
      if (self.botBrain && fired > 0) self.botBrain.lastBurstEndTime = self.world.clock.now();
    };
    const fireNext = () => {
      if (self.currentBurstId !== burstId) return;
      if (!self.isAlive || self.isReloading || self.currentWeaponId !== weaponId) {
        finishBurst();
        return;
      }
      if (self.currentAmmo <= 0) {
        finishBurst();
        self.reload();
        return;
      }

      const now = self.world.clock.now();
      if (typeof options.shouldContinueBurst === 'function' &&
          !options.shouldContinueBurst({ targetGx, targetGy, weapon, now, fired })) {
        finishBurst();
        return;
      }

      if (!self.fireSingle(targetGx, targetGy, weapon)) {
        finishBurst();
        return;
      }
      fired++;
      if (self.currentAmmo <= 0) {
        finishBurst();
        self.reload();
        return;
      }
      if (fired < burstCount) {
        self.world.taskQueue.schedule(weapon.burstInterval, fireNext);
      } else {
        finishBurst();
      }
    };
    fireNext();
    // The first projectile is emitted synchronously; later rounds are queued.
    return fired > 0;
  }

  fireSingle(targetGx, targetGy, weapon) {
    if (this.currentAmmo <= 0) { this.reload(); return false; }
    const now = this.world.clock.now();
    const finalAccuracy = this.calculateAccuracy(weapon);
    // lastShotTime represents an actual projectile, not the start of a burst.
    // Updating it after accuracy calculation also preserves first-shot accuracy.
    this.lastShotTime = now;
    if (this.botBrain) this.botBrain.lastShotTime = now;

    const startGx = this.gx;
    const startGy = this.gy;
    const targetX = targetGx + 0.5;
    const targetY = targetGy + 0.5;
    const startX = startGx + 0.5;
    const startY = startGy + 0.5;
    const dx = targetX - startX;
    const dy = targetY - startY;
    const len = Math.hypot(dx, dy) || 1;
    const dirX = dx / len;
    const dirY = dy / len;

    const ammo = AMMUNITION_TYPES[weapon.ammoId];
    const pellets = ammo.pellets || 1;
    const isShotgun = pellets > 1;
    const spreadAngle = isShotgun
      ? 0
      : (1 - finalAccuracy) * 0.35
        + this.bloom * (weapon.recoilSpreadMultiplier || 0.5)
        + this.recoil * 0.08 * (weapon.recoilSpreadMultiplier || 0.5);
    const angleOffset = (Math.random() - 0.5) * spreadAngle;
    const cos = Math.cos(angleOffset);
    const sin = Math.sin(angleOffset);
    const finalDirX = dirX * cos - dirY * sin;
    const finalDirY = dirX * sin + dirY * cos;

    for (let i = 0; i < pellets; i++) {
      let pdx = finalDirX;
      let pdy = finalDirY;
      if (pellets > 1) {
        // Shotguns use their own wider pellet cone, then scale it by the
        // shooter's current accuracy state (movement, suppression, bloom).
        const pelletSpread = weapon.pelletSpread || 0.38;
        const stateScale = 1 + (1 - finalAccuracy) * 0.5 + this.bloom * 0.25;
        const pAngle = (Math.random() - 0.5) * pelletSpread * stateScale;
        pdx = finalDirX * Math.cos(pAngle) - finalDirY * Math.sin(pAngle);
        pdy = finalDirX * Math.sin(pAngle) + finalDirY * Math.cos(pAngle);
      }
      const proj = new ProjectileLazy({
        weapon, ammo,
        startGx, startGy,
        dirX: pdx, dirY: pdy,
        owner: this,
        world: this.world
      });
      this.world.addProjectile(proj);
    }

    this.currentAmmo--;
    if (this.currentWeaponId) this.weaponAmmo[this.currentWeaponId] = this.currentAmmo;
    this.recoil = Math.min(weapon.maxRecoil, this.recoil + weapon.recoilPerShot);
    this.bloom = Math.min(weapon.bloomMax, this.bloom + weapon.bloomPerShot);
    return true;
  }

  throwGrenade(targetGx, targetGy, itemId) {
    const now = this.world.clock.now();
    if (now - this.lastShotTime < 500) return false;
    if (!targetGx && targetGx !== 0) return false;
    if (!targetGy && targetGy !== 0) return false;

    const beltItem = this.inventory.belt.find((b) => b && b.id === itemId);
    if (!beltItem) return false;

    const idx = this.inventory.belt.findIndex((b) => b && b.id === itemId);
    this.inventory.belt[idx] = null;

    this.lastShotTime = now;
    // Player aiming is controlled directly by the input target. Bots must
    // retain the orientation reached by their gradual aiming process.
    if (this.isPlayer) this.faceTarget(targetGx, targetGy);
    this.updateSpriteRotation();

    const grenade = {
      itemId,
      targetGx,
      targetGy,
      fuseTime: 1500,
      travelTime: Math.max(200, Math.round(Math.hypot(targetGx - this.gx, targetGy - this.gy) / 8 * 1000)),
      throwTime: now,
      startGx: this.gx,
      startGy: this.gy
    };

    const proj = new ProjectileLazy({
      weapon: null,
      ammo: null,
      startGx: this.gx,
      startGy: this.gy,
      dirX: 0,
      dirY: 0,
      owner: this,
      world: this.world,
      grenade
    });
    this.world.addProjectile(proj);
    this.world.soundManager.emitSound(this.gx, this.gy, 0.3, 'gunshot', this);
    return true;
  }

  reload() {
    if (this.isReloading) return;
    const weapon = this.getActiveWeapon();
    if (!weapon) return;
    if (this.currentAmmo === weapon.magazineSize) return;
    this.currentBurstId = null;
    this.isReloading = true;
    this.reloadEndTime = this.world.clock.now() + weapon.reloadTime;
    const self = this;
    const weaponId = this.currentWeaponId;
    const token = ++this.reloadToken;
    this.world.taskQueue.schedule(weapon.reloadTime, () => {
      if (!self.isAlive || self.reloadToken !== token || self.currentWeaponId !== weaponId) return;
      self.currentAmmo = weapon.magazineSize;
      self.weaponAmmo[weaponId] = self.currentAmmo;
      self.isReloading = false;
      self.reloadEndTime = 0;
    });
  }

  updateRecovery(dt) {
    const now = this.world.clock.now();
    const weapon = this.getActiveWeapon();

    if (this.recoil > 0) {
      if (weapon) {
        const recovery = weapon.recoilRecovery * dt * 60;
        this.recoil = Math.max(0, this.recoil - recovery);
      }
    }

    if (this.bloom > 0) {
      const recoveryDelay = weapon ? (weapon.recoveryDelay || 180) : 180;
      if (now - this.lastShotTime > recoveryDelay) {
        const bloomRecovery = weapon ? (weapon.bloomRecovery || 0.5) : 0.5;
        this.bloom = Math.max(0, this.bloom - bloomRecovery * dt);
      }
    }

    if (this.suppression > 0) {
      const recoveryRate = 0.1 * (1 + (this.stats.endurance - 10) * 0.05);
      this.suppression = Math.max(0, this.suppression - recoveryRate * dt);
    }
    if (this.isReloading && now >= this.reloadEndTime) {
      this.isReloading = false;
      this.reloadEndTime = 0;
    }
  }

  applyDamage(damage, source, zone) {
    if (!this.isAlive) return;
    this.hp -= damage;
    const endurance = this.stats.endurance;
    const supResist = endurance / 20;
    this.suppression = Math.min(1.0, this.suppression + SUPPRESSION_GAIN * (1 - supResist));
    if (this.botBrain && source) {
      this.botBrain.onTakeDamage(damage, source);
    }
    if (this.hp <= 0) {
      this.hp = 0;
      this.world.removeEntity(this, { reason: 'death', source: source || null, damage, zone: zone || null });
    }
  }

  getArmorForZone(zone) {
    const slot = zone.armorSlot;
    const item = this.inventory.slots[slot];
    if (!item) return null;
    const def = ARMOR_ITEMS[item.id];
    if (!def) return null;
    if (!def.coverage.includes(zone.id)) return null;
    return def;
  }

  gainXP(amount) {
    this.xp += amount;
  }

  serialize() {
    return {
      id: this.id,
      type: this.type,
      gx: this.gx,
      gy: this.gy,
      hp: this.hp,
      stats: this.stats.serialize(),
      inventory: this.inventory.serialize(),
      activeWeaponSlot: this.activeWeaponSlot,
      currentWeaponId: this.currentWeaponId,
      currentAmmo: this.currentAmmo,
      weaponAmmo: { ...this.weaponAmmo },
      facingAngle: this.facingAngle,
      xp: this.xp,
      level: this.level,
      pointsAvailable: this.pointsAvailable
    };
  }
}

let ProjectileLazy = null;
export function setProjectileClass(cls) { ProjectileLazy = cls; }