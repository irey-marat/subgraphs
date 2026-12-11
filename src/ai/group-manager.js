// src/ai/group-manager.js

import {
  GROUP_ROLE, GROUP_CONFIG, GROUP_ACTION_TYPE, AI_CONFIG
} from '../core/constants.js';

export class GroupManager {
  constructor(world) {
    this.world = world;
    this.groups = new Map();
    this.botToGroup = new Map();
    this.nextGroupId = 1;
    this.lastUpdate = -Infinity;
    this.unsubscribeDeath = this.world.eventBus?.on('entity:died', (event) => this.handleEntityDeath(event)) || null;
  }

  updateGroups(now) {
    if (now - this.lastUpdate < 2000) return;
    this.lastUpdate = now;

    const bots = [];
    for (const e of this.world.entities.values()) {
      if (e.isPlayer) continue;
      if (!e.isAlive) continue;
      if (!e.botBrain) continue;
      bots.push(e);
    }

    const assigned = new Set();
    const newGroups = new Map();
    const newBotToGroup = new Map();
    const nextMemberships = [];

    // Connected components: A-B and B-C links keep A/B/C in one squad even
    // when A and C are farther apart than GROUP_RANGE.
    bots.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const byId = new Map(bots.map((bot) => [bot.id, bot]));
    for (const seed of bots) {
      if (assigned.has(seed.id)) continue;
      const members = new Set([seed.id]);
      const queue = [seed.id];
      assigned.add(seed.id);
      while (queue.length) {
        const current = byId.get(queue.shift());
        for (const other of bots) {
          if (assigned.has(other.id)) continue;
          const d = Math.max(Math.abs(other.gx - current.gx), Math.abs(other.gy - current.gy));
          if (d <= GROUP_CONFIG.GROUP_RANGE) {
            assigned.add(other.id);
            members.add(other.id);
            queue.push(other.id);
          }
        }
      }
      nextMemberships.push(members);
    }

    // Match each new cluster to at most one previous group by maximum member
    // overlap. This preserves its id and tactical state across ordinary updates,
    // while splits/merges still produce deterministic ownership of old state.
    const candidates = [];
    for (let nextIndex = 0; nextIndex < nextMemberships.length; nextIndex++) {
      const members = nextMemberships[nextIndex];
      for (const oldGroup of this.groups.values()) {
        let overlap = 0;
        for (const id of members) if (oldGroup.members.has(id)) overlap++;
        if (overlap > 0) candidates.push({ nextIndex, oldGroup, overlap });
      }
    }
    candidates.sort((a, b) => b.overlap - a.overlap || a.oldGroup.id.localeCompare(b.oldGroup.id) || a.nextIndex - b.nextIndex);
    const matchedNext = new Map();
    const usedOld = new Set();
    for (const candidate of candidates) {
      if (matchedNext.has(candidate.nextIndex) || usedOld.has(candidate.oldGroup.id)) continue;
      matchedNext.set(candidate.nextIndex, candidate.oldGroup);
      usedOld.add(candidate.oldGroup.id);
    }

    for (let i = 0; i < nextMemberships.length; i++) {
      const members = nextMemberships[i];
      const oldGroup = matchedNext.get(i) || null;
      const groupId = oldGroup?.id || ('group_' + (this.nextGroupId++));
      const group = oldGroup ? {
        ...oldGroup,
        members,
        roles: new Map([...oldGroup.roles].filter(([id]) => members.has(id))),
        reservations: new Map([...oldGroup.reservations].filter(([, res]) => members.has(res.botId)))
      } : {
        id: groupId,
        members,
        sharedLastKnown: null,
        roles: new Map(),
        reservations: new Map(),
        actionLog: [],
        lastRoleAssign: 0
      };

      newGroups.set(groupId, group);
      for (const memberId of members) newBotToGroup.set(memberId, groupId);
    }

    this.groups = newGroups;
    this.botToGroup = newBotToGroup;

    for (const group of this.groups.values()) {
      this.cleanupReservations(group, now);
      this.cleanupActionLog(group, now);
      // Role assignment is incremental. Routine refreshes must not reshuffle
      // living members and interrupt tasks they are already carrying out.
      this.assignRoles(group, now);
      group.lastRoleAssign = now;
    }
  }

  canWitnessDeath(observer, deceased, now) {
    if (!observer || !deceased || observer === deceased || !observer.isAlive || !observer.botBrain) return false;
    const dx = deceased.gx - observer.gx;
    const dy = deceased.gy - observer.gy;
    const distance = Math.hypot(dx, dy);
    if (distance > AI_CONFIG.VISION_RANGE) return false;
    if (!this.world.losCache.hasLineOfSight(
      this.world.grid, observer.gx, observer.gy, deceased.gx, deceased.gy, now
    )) return false;
    const targetAngle = Math.atan2(dy, dx);
    let angleDiff = Math.abs(targetAngle - observer.facingAngle);
    angleDiff = Math.min(angleDiff, Math.PI * 2 - angleDiff);
    return angleDiff <= AI_CONFIG.PERIPHERAL_FOV / 2;
  }

  handleEntityDeath(event) {
    if (!event?.entity) return;
    const deceased = event.entity;
    const now = event.time ?? this.world.clock.now();
    const oldGroup = this.getGroupForBot(deceased);
    const oldGroupId = oldGroup?.id || null;

    if (oldGroup) {
      oldGroup.members.delete(deceased.id);
      oldGroup.roles.delete(deceased.id);
      for (const [key, reservation] of oldGroup.reservations) {
        if (reservation.botId === deceased.id) oldGroup.reservations.delete(key);
      }
      oldGroup.actionLog.push({
        botId: deceased.id,
        type: 'member_died',
        data: { gx: event.gx, gy: event.gy, sourceId: event.source?.id || null },
        time: now
      });
      if (oldGroup.members.size === 0) this.groups.delete(oldGroup.id);
      else this.assignRoles(oldGroup, now);
    }
    this.botToGroup.delete(deceased.id);

    // Only direct witnesses learn about a death. No global broadcast.
    for (const observer of this.world.entities.values()) {
      if (!this.canWitnessDeath(observer, deceased, now)) continue;
      const relation = this.world.getRelation(observer, deceased);
      if (relation === 'neutral') continue;

      let observedSource = null;
      if (event.source && event.source !== observer && event.source.isAlive) {
        const sx = event.source.gx - observer.gx;
        const sy = event.source.gy - observer.gy;
        if (Math.hypot(sx, sy) <= AI_CONFIG.VISION_RANGE && this.world.losCache.hasLineOfSight(
          this.world.grid, observer.gx, observer.gy, event.source.gx, event.source.gy, now
        )) {
          const sourceAngle = Math.atan2(sy, sx);
          let sourceAngleDiff = Math.abs(sourceAngle - observer.facingAngle);
          sourceAngleDiff = Math.min(sourceAngleDiff, Math.PI * 2 - sourceAngleDiff);
          if (sourceAngleDiff <= AI_CONFIG.PERIPHERAL_FOV / 2) observedSource = event.source;
        }
      }
      observer.botBrain.onEntityDeath?.({ ...event, source: observedSource, groupId: oldGroupId }, relation);
    }
  }

  cleanupReservations(group, now) {
    for (const [key, res] of group.reservations) {
      if (res.until < now) group.reservations.delete(key);
    }
  }

  cleanupActionLog(group, now) {
    group.actionLog = group.actionLog.filter((e) => now - e.time < GROUP_CONFIG.GROUP_ACTION_TTL);
    if (group.actionLog.length > GROUP_CONFIG.GROUP_ACTION_LOG_MAX) {
      group.actionLog = group.actionLog.slice(-GROUP_CONFIG.GROUP_ACTION_LOG_MAX);
    }
  }

  getGroupForBot(bot) {
    const groupId = this.botToGroup.get(bot.id);
    if (!groupId) return null;
    return this.groups.get(groupId) || null;
  }

  getRole(bot) {
    const group = this.getGroupForBot(bot);
    if (!group) return null;
    return group.roles.get(bot.id) || null;
  }

  assignRoles(group, now) {
    const bots = [];
    for (const memberId of group.members) {
      const bot = this.world.entities.get(memberId);
      if (!bot || !bot.isAlive || !bot.botBrain) {
        group.roles.delete(memberId);
        continue;
      }
      bots.push(bot);
    }

    if (bots.length === 0) {
      group.roles.clear();
      return;
    }

    // Keep valid assignments. Only new members or members whose role vanished
    // are candidates; periodic membership refreshes no longer reset the squad.
    const aliveIds = new Set(bots.map((bot) => bot.id));
    for (const id of group.roles.keys()) if (!aliveIds.has(id)) group.roles.delete(id);
    // Role suitability follows the bot's assigned primary loadout, not a
    // temporary active slot. Snipers and grenadiers are deliberately excluded
    // from assault/suppression duties; their natural default is to anchor.
    const weaponProfile = (bot) => {
      return bot.botBrain.profile?.primaryWeapon || bot.profile?.primaryWeapon || bot.currentWeaponId || '';
    };
    const scored = bots.map((bot) => {
      const p = bot.botBrain.personality || {};
      const weaponId = weaponProfile(bot);
      const inCover = !!bot.botBrain.coverPosition;
      const suppressEligible = ['pkm', 'ak47'].includes(weaponId);
      const flankEligible = ['ak47', 'ppsh41', 'saiga12'].includes(weaponId);
      return {
        bot,
        suppressEligible,
        flankEligible,
        anchorOnly: ['svd', 'rocket_launcher'].includes(weaponId),
        suppressScore: (p.aggression || 0) + (weaponId === 'pkm' ? 2 : 0) +
          (weaponId === 'ak47' ? 0.7 : 0) + (inCover ? 0.5 : 0),
        flankScore: (p.aggression || 0) * 0.8 + (weaponId === 'saiga12' ? 1.2 : 0) +
          (weaponId === 'ppsh41' ? 0.8 : 0) + (weaponId === 'ak47' ? 0.5 : 0) + ((p.caution ?? 1) < 0.4 ? 0.5 : 0),
        anchorScore: (p.discipline || 0) * 1.2 + (weaponId === 'svd' ? 2 : 0) +
          (weaponId === 'rocket_launcher' ? 1.5 : 0) + (inCover ? 1 : 0)
      };
    });

    // Invalidate assignments that no longer fit the bot's primary weapon.
    for (const entry of scored) {
      const role = group.roles.get(entry.bot.id);
      if ((role === GROUP_ROLE.SUPPRESS && !entry.suppressEligible) ||
          (role === GROUP_ROLE.FLANK && !entry.flankEligible) ||
          (entry.anchorOnly && role !== GROUP_ROLE.ANCHOR)) {
        group.roles.delete(entry.bot.id);
      }
    }
    const assigned = new Set([...group.roles.keys()]);
    const counts = () => {
      const result = { [GROUP_ROLE.ANCHOR]: 0, [GROUP_ROLE.FLANK]: 0, [GROUP_ROLE.SUPPRESS]: 0 };
      for (const role of group.roles.values()) if (result[role] !== undefined) result[role]++;
      return result;
    };
    const assignBest = (scoreKey, role) => {
      const candidate = scored.filter((entry) => !assigned.has(entry.bot.id) &&
        (role !== GROUP_ROLE.SUPPRESS || entry.suppressEligible) &&
        (role !== GROUP_ROLE.FLANK || entry.flankEligible) &&
        (!entry.anchorOnly || role === GROUP_ROLE.ANCHOR))
        .sort((a, b) => b[scoreKey] - a[scoreKey] || String(a.bot.id).localeCompare(String(b.bot.id)))[0];
      if (!candidate) return false;
      group.roles.set(candidate.bot.id, role);
      assigned.add(candidate.bot.id);
      return true;
    };

    let roleCounts = counts();
    if (roleCounts[GROUP_ROLE.ANCHOR] === 0) assignBest('anchorScore', GROUP_ROLE.ANCHOR);
    roleCounts = counts();
    if (bots.length >= 3 && roleCounts[GROUP_ROLE.FLANK] < GROUP_CONFIG.MAX_FLANKERS) {
      assignBest('flankScore', GROUP_ROLE.FLANK);
    }
    roleCounts = counts();
    const remaining = bots.length - assigned.size;
    const suppressorsToAdd = Math.min(
      Math.max(0, GROUP_CONFIG.MAX_SUPPRESSORS - roleCounts[GROUP_ROLE.SUPPRESS]),
      Math.max(0, remaining - (roleCounts[GROUP_ROLE.ANCHOR] === 0 ? 1 : 0))
    );
    for (let i = 0; i < suppressorsToAdd; i++) assignBest('suppressScore', GROUP_ROLE.SUPPRESS);
    for (const entry of scored) {
      if (!assigned.has(entry.bot.id)) {
        group.roles.set(entry.bot.id, GROUP_ROLE.ANCHOR);
        assigned.add(entry.bot.id);
      }
    }
  }

  updateSharedLastKnown(group, pos) {
    if (!pos) return;
    if (pos.gx === undefined) return;
    if (pos.conf !== undefined && pos.conf < GROUP_CONFIG.SHARED_LAST_SEEN_CONF_THRESHOLD) return;

    const current = group.sharedLastKnown;
    if (!current) {
      group.sharedLastKnown = { gx: pos.gx, gy: pos.gy, time: pos.time ?? this.world.clock.now(), conf: pos.conf || 0.85 };
      return;
    }

    if ((pos.time ?? 0) > current.time) {
      group.sharedLastKnown = { gx: pos.gx, gy: pos.gy, time: pos.time ?? this.world.clock.now(), conf: pos.conf || 0.85 };
    }
  }

  getSharedLastKnown(bot) {
    const group = this.getGroupForBot(bot);
    if (!group) return null;
    return group.sharedLastKnown;
  }

  logGroupAction(bot, type, data) {
    const group = this.getGroupForBot(bot);
    if (!group) return;

    const now = this.world.clock.now();
    group.actionLog.push({
      botId: bot.id,
      type,
      data: data || {},
      time: now
    });

    if (group.actionLog.length > GROUP_CONFIG.GROUP_ACTION_LOG_MAX) {
      group.actionLog.shift();
    }
  }

  getGroupActions(bot) {
    const group = this.getGroupForBot(bot);
    if (!group) return [];
    const now = this.world.clock.now();
    return group.actionLog.filter((e) => now - e.time < GROUP_CONFIG.GROUP_ACTION_TTL);
  }

  reserve(cell, botId, now) {
    const group = this.getGroupForBot({ id: botId });
    if (!group) return true;

    const key = cell.gx + ',' + cell.gy;
    const existing = group.reservations.get(key);
    if (existing && existing.until > now && existing.botId !== botId) return false;

    group.reservations.set(key, { botId, until: now + GROUP_CONFIG.RESERVATION_DURATION_MS });
    return true;
  }

  releaseReservations(botId) {
    for (const group of this.groups.values()) {
      for (const [key, reservation] of group.reservations) {
        if (reservation.botId === botId) group.reservations.delete(key);
      }
    }
  }

  isReserved(cell, botId, now) {
    const group = this.getGroupForBot({ id: botId });
    if (!group) return false;

    const key = cell.gx + ',' + cell.gy;
    const existing = group.reservations.get(key);
    if (!existing) return false;
    if (existing.until < now) return false;
    if (existing.botId === botId) return false;
    return true;
  }

  countRecentShooters(bot, targetGx, targetGy, now) {
    const group = this.getGroupForBot(bot);
    if (!group) return 0;

    let count = 0;
    for (const memberId of group.members) {
      if (memberId === bot.id) continue;
      const member = this.world.entities.get(memberId);
      if (!member || !member.isAlive || !member.botBrain) continue;
      if (!member.lastShotTime) continue;
      if (now - member.lastShotTime > GROUP_CONFIG.SHOOTER_WINDOW_MS) continue;
      const d = Math.max(Math.abs(member.gx - targetGx), Math.abs(member.gy - targetGy));
      if (d <= 3) count++;
    }
    return count;
  }

  canShoot(bot, targetGx, targetGy, now) {
    const role = this.getRole(bot);
    const recent = this.countRecentShooters(bot, targetGx, targetGy, now);

    if (role === GROUP_ROLE.SUPPRESS) {
      return recent < GROUP_CONFIG.MAX_SUPPRESSORS;
    }

    return recent < GROUP_CONFIG.MAX_SHOOTERS_PER_TARGET;
  }
}