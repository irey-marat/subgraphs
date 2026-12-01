// src/entities/projectile.js

import { CELL_SIZE, SUPPRESSION_GAIN, SUPPRESSION_NEAR_RADIUS } from '../core/constants.js';
import { BALLISTICS } from '../data/ballistics.js';
import { rollHitZone } from '../data/armor.js';

// Armor that stops a projectile should reduce impact damage, not produce a
// negative value that is later clamped to zero for every non-penetrating hit.
export function calculateImpactDamage(energyJ, penetrationMm, armorMm, zoneMultiplier = 1) {
  const penetrates = penetrationMm >= armorMm;
  const damage = penetrates
    ? energyJ * BALLISTICS.K_PEN
    : energyJ * BALLISTICS.K_NONPEN * (1 - penetrationMm / Math.max(armorMm, 0.01));
  return Math.max(0, damage * zoneMultiplier);
}

export class Projectile {
  constructor({ weapon, ammo, startGx, startGy, dirX, dirY, owner, world, grenade = null }) {
    this.weapon = weapon;
    this.ammo = ammo;
    this.owner = owner;
    this.world = world;

    this.wx = startGx + 0.5;
    this.wy = startGy + 0.5;
    this.dirX = dirX;
    this.dirY = dirY;

    this.isGrenade = !!grenade;
    this.grenade = grenade;

    if (this.isGrenade) {
      this.massKg = 0.4;
      this.E = 0;
      this.E0 = 0;
      this.velocityPx = 0;
      this.physicalSpeedPx = 0;
      this.traveledCells = 0;
      this.maxCells = 0;
      this.maxDistance = 0;
      this.isRocket = false;
      this.startGx = Math.floor(startGx);
      this.startGy = Math.floor(startGy);
      this.createdAt = performance.now();
      this.alive = true;
      this.element = null;
      this.visualHeightPx = 0;
      this.suppressedCells = new Set();
      this.ricochetCount = 0;
      return;
    }

    this.massKg = ammo.mass_g / 1000;
    this.v0 = ammo.v0_mps * weapon.v0_scale;
    this.E = 0.5 * this.massKg * this.v0 * this.v0;
    this.E0 = this.E;

    const physicalSpeedPx = this.v0 * CELL_SIZE;
    const maxVisualSpeedPx = BALLISTICS.VISUAL_SPEED_CELLS_PER_FRAME * CELL_SIZE * 60;
    this.velocityPx = Math.min(physicalSpeedPx, maxVisualSpeedPx);
    this.physicalSpeedPx = physicalSpeedPx;

    this.traveledCells = 0;
    this.maxCells = weapon.range;

    this.isRocket = !!ammo.isRocket;

    this.startGx = Math.floor(startGx);
    this.startGy = Math.floor(startGy);
    this.createdAt = performance.now();
    this.alive = true;

    this.element = null;
    this.visualHeightPx = 0;

    this.suppressedCells = new Set();
    // Obstacle resistance is charged once per continuous contact, not once per frame.
    this.obstaclesInContact = new Set();
    this.ricochetCount = 0;
  }

  penetrationMm() {
    if (this.isGrenade) return 0;
    return this.ammo.penetrationBase_mm * (this.E / this.E0);
  }

  physicalVelocityMps() {
    if (this.isGrenade) return 0;
    return Math.sqrt(2 * this.E / this.massKg);
  }

  update(dt) {
    if (this.isGrenade) return this.updateGrenade(dt);

    const vPhysical = this.physicalVelocityMps();
    if (this.E < BALLISTICS.MIN_ENERGY_J || vPhysical < BALLISTICS.MIN_VELOCITY_MPS) {
      if (this.isRocket) this.detonate(this.wx, this.wy);
      return false;
    }

    if (dt <= 0) return true;
    const remainingRange = Math.max(0, this.maxCells - this.traveledCells);
    if (remainingRange <= 0) {
      if (this.isRocket) this.detonate(this.wx, this.wy);
      return false;
    }
    const stepCells = Math.min((this.velocityPx * dt) / CELL_SIZE, remainingRange);
    if (stepCells <= 0) return true;
    const nx = this.wx + this.dirX * stepCells;
    const ny = this.wy + this.dirY * stepCells;

    this.E *= Math.max(0, 1 - this.ammo.dragPerCell * stepCells);


    const grid = this.world.grid;
    const startCellX = Math.floor(this.wx);
    const startCellY = Math.floor(this.wy);
    const endCellX = Math.floor(nx);
    const endCellY = Math.floor(ny);
    const traversed = grid.getLineCells(startCellX, startCellY, endCellX, endCellY);
    const cells = traversed.length > 1 ? traversed.slice(1) : traversed;
    const processedObstacles = new Set();
    const obstaclesInContact = new Set();

    for (const cell of cells) {
      const cellX = cell.x;
      const cellY = cell.y;
      const obs = grid.getObstacleAtCell(cellX, cellY);
      if (obs && obs.obstacleResistance > 0) {
        obstaclesInContact.add(obs.id);
      }
      if (obs && obs.obstacleResistance > 0 && !processedObstacles.has(obs.id)) {
        processedObstacles.add(obs.id);
        if (this.isRocket) {
          this.detonate(cellX + 0.5, cellY + 0.5);
          return false;
        }

        if (!this.obstaclesInContact.has(obs.id)) {
          const ricochetResult = this.tryRicochet(obs);
          if (ricochetResult === 'ricochet') {
            this.wx = nx;
            this.wy = ny;
            this.traveledCells += stepCells;
            this.obstaclesInContact = obstaclesInContact;
            return true;
          }
          if (ricochetResult === 'absorbed') return false;

          const resMm = obs.obstacleResistance * BALLISTICS.OBSTACLE_MM_SCALE;
          const penMm = this.penetrationMm();
          if (penMm < resMm) {
            this.E *= (1 - resMm / Math.max(penMm, 0.01));
          } else {
            this.E *= (1 - (resMm / Math.max(penMm, 0.01)) * 0.3);
          }
        }
        if (this.E < BALLISTICS.MIN_ENERGY_J) return false;
      }


      const target = this.world.checkHit(cellX, cellY, this.owner);
      if (target) {
        if (this.isRocket) this.detonate(cellX + 0.5, cellY + 0.5, target);
        else this.applyDamage(target);
        return false;
      }

      this.applyFlybySuppression(cellX, cellY);
    }


    this.obstaclesInContact = obstaclesInContact;
    this.wx = nx;
    this.wy = ny;
    this.traveledCells += stepCells;
    if (this.traveledCells >= this.maxCells) {
      if (this.isRocket) this.detonate(nx, ny);
      return false;
    }
    return true;
  }

  tryRicochet(obs) {
    // Ricochets are disabled until collision geometry can provide a reliable
    // surface normal. Current grid cells do not contain enough information.
    return 'none';
  }


  applyFlybySuppression(cellX, cellY) {
    const key = cellX + ',' + cellY;
    if (this.suppressedCells.has(key)) return;
    this.suppressedCells.add(key);

    for (const e of this.world.entities.values()) {
      if (e === this.owner) continue;
      if (!e.isAlive) continue;
      if (e.isPlayer && this.owner === this.world.player) continue;
      if (!e.isPlayer && this.owner !== this.world.player) continue;

      const dist = Math.max(Math.abs(e.gx - cellX), Math.abs(e.gy - cellY));
      if (dist > SUPPRESSION_NEAR_RADIUS) continue;
      if (dist === 0) continue;

      const supResist = e.stats.endurance / 20;
      const gain = SUPPRESSION_GAIN * 0.3 * (1 - supResist) * (1 - dist / (SUPPRESSION_NEAR_RADIUS + 1));
      e.suppression = Math.min(1.0, e.suppression + gain);
    }
  }

  updateGrenade(dt) {
    const g = this.grenade;
    const now = performance.now();
    const elapsed = now - g.throwTime;

    if (elapsed >= g.fuseTime) {
      this.grenadeExplode();
      return false;
    }

    const flightTime = Math.max(1, g.travelTime || g.fuseTime);
    const t = Math.min(1, elapsed / flightTime);
    this.wx = g.startGx + 0.5 + (g.targetGx - g.startGx) * t;
    this.wy = g.startGy + 0.5 + (g.targetGy - g.startGy) * t;
    this.visualHeightPx = Math.sin(Math.PI * t) * CELL_SIZE * 0.5;
    return true;
  }

  grenadeExplode() {
    const g = this.grenade;
    const itemId = g.itemId;

    if (itemId === 'grenade_frag') {
      this.world.explodeAt(g.targetGx, g.targetGy, {
        explosiveMass_g: 300,
        radiusCells: 2,
        shrapnelCount: 6,
        shrapnelRange: 3,
        owner: this.owner
      });
    } else if (itemId === 'grenade_smoke') {
      this.world.createSmokeCloud({
        sectorId: this.world.currentSectorId,
        gx: Math.floor(g.targetGx),
        gy: Math.floor(g.targetGy),
        radius: 3,
        duration: 5000,
        owner: this.owner
      });
    }
  }

  applyDamage(target) {
    const zone = rollHitZone();
    const armor = target.getArmorForZone(zone);
    const armorMm = armor ? armor.armorClass_mm : 0;
    const penMm = this.penetrationMm();
    const E = this.E;

    const finalDamage = calculateImpactDamage(E, penMm, armorMm, zone.multiplier);

    target.applyDamage(finalDamage, this.owner, zone);
    this.world.hitEffect(target, zone);
    this.world.emitSuppressionNear(target.gx, target.gy, target);
  }

  detonate(x, y, directTarget = null) {
    if (directTarget) {
      const cumPen = this.penetrationMm();
      if (cumPen >= BALLISTICS.CUML_THRESHOLD_MM) {
        const cumDamage = this.ammo.explosiveMass_g * BALLISTICS.CUML_DAMAGE_MULT;
        directTarget.applyDamage(cumDamage, this.owner, null);
      }
    }
    this.world.explodeAt(x, y, {
      explosiveMass_g: this.ammo.explosiveMass_g,
      radiusCells: this.ammo.explosionRadius || 0,
      shrapnelCount: this.ammo.shrapnelCount || 0,
      shrapnelRange: this.ammo.shrapnelRange || 0,
      owner: this.owner,
      weapon: this.weapon
    });
  }

  serialize() {
    if (this.isGrenade) {
      return { isGrenade: true, grenade: this.grenade, owner: this.owner };
    }
    return {
      weaponId: this.weapon.id,
      owner: this.owner,
      wx: this.wx, wy: this.wy,
      dirX: this.dirX, dirY: this.dirY,
      E: this.E, E0: this.E0,
      traveledCells: this.traveledCells
    };
  }

  destroy() {
    if (this.element && this.element.parentNode) {
      this.element.remove();
    }
  }
}