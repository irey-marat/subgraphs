// src/ai/group-manager.js

import {
  GROUP_ROLE, GROUP_CONFIG, GROUP_ACTION_TYPE
} from '../core/constants.js';

export class GroupManager {
  constructor(world) {
    this.world = world;
    this.groups = new Map();
    this.botToGroup = new Map();
    this.nextGroupId = 1;
    this.lastUpdate = 0;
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

    // Build proximity clusters as connected components. A bot can connect two
    // nearby subgroups, so membership must be transitive (A-B and B-C means
    // A, B and C belong to the same group even if A-C exceeds GROUP_RANGE).
    // Sorting makes cluster discovery independent of entity insertion order.
    bots.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    for (const seed of bots) {
      if (assigned.has(seed.id)) continue;
      const members = new Set();
      const queue = [seed];
      assigned.add(seed.id);

      for (let cursor = 0; cursor < queue.length; cursor++) {
        const current = queue[cursor];
        members.add(current.id);
        for (const candidate of bots) {
          if (assigned.has(candidate.id)) continue;
          const d = Math.max(
            Math.abs(candidate.gx - current.gx),
            Math.abs(candidate.gy - current.gy)
          );
          if (d <= GROUP_CONFIG.GROUP_RANGE) {
            assigned.add(candidate.id);
            queue.push(candidate);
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
      if (group.roles.size === 0 || now - group.lastRoleAssign > GROUP_CONFIG.ROLE_REASSIGN_INTERVAL_MS) {
        this.assignRoles(group, now);
        group.lastRoleAssign = now;
      }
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
      if (!bot || !bot.isAlive || !bot.botBrain) continue;
      bots.push(bot);
    }

    if (bots.length === 0) {
      group.roles.clear();
      return;
    }

    const sharedLK = group.sharedLastKnown;

    const sorted = bots.slice().sort((a, b) => {
      const aDist = sharedLK
        ? Math.max(Math.abs(a.gx - sharedLK.gx), Math.abs(a.gy - sharedLK.gy))
        : 0;
      const bDist = sharedLK
        ? Math.max(Math.abs(b.gx - sharedLK.gx), Math.abs(b.gy - sharedLK.gy))
        : 0;
      return aDist - bDist;
    });

    const scored = sorted.map((bot) => {
      const p = bot.botBrain.personality;
      const weapon = bot.getActiveWeapon();
      const weaponId = weapon ? weapon.id : '';
      const inCover = !!bot.botBrain.coverPosition;

      const suppressScore =
        (p.aggression * 1.0) +
        (weaponId === 'pkm' ? 1.5 : 0) +
        (weaponId === 'ak47' ? 0.8 : 0) +
        (weaponId === 'ppsh41' ? 0.5 : 0) +
        (inCover ? 0.5 : 0);
      const flankScore =
        (p.aggression * 0.8) +
        (weaponId === 'saiga12' ? 1.2 : 0) +
        (weaponId === 'ppsh41' ? 0.8 : 0) +
        (p.caution < 0.4 ? 0.5 : 0);
      const anchorScore =
        (p.discipline * 1.2) +
        (weaponId === 'svd' ? 1.2 : 0) +
        (inCover ? 1.0 : 0);
      return { bot, suppressScore, flankScore, anchorScore };
    });

    // Roles must form a useful team composition, not merely reflect each
    // member's independent highest score. Otherwise a three-bot squad can
    // become three suppressors and nobody actually performs the flank.
    const assigned = new Set();
    const assignBest = (scoreKey, role, candidates = scored) => {
      const candidate = candidates
        .filter((entry) => !assigned.has(entry.bot.id))
        .sort((a, b) => b[scoreKey] - a[scoreKey] || String(a.bot.id).localeCompare(String(b.bot.id)))[0];
      if (!candidate) return null;
      group.roles.set(candidate.bot.id, role);
      assigned.add(candidate.bot.id);
      return candidate;
    };

    group.roles.clear();
    // Reserve the best anchor first so the squad always retains a stable
    // reference member instead of assigning the last leftover bot arbitrarily.
    assignBest('anchorScore', GROUP_ROLE.ANCHOR);
    if (scored.length >= 3) assignBest('flankScore', GROUP_ROLE.FLANK);

    // A two-person group gets at most one suppressor; larger groups can field
    // more, but never consume the entire squad.
    const suppressorLimit = Math.min(
      GROUP_CONFIG.MAX_SUPPRESSORS,
      Math.max(0, scored.length - assigned.size)
    );
    for (let i = 0; i < suppressorLimit; i++) {
      assignBest('suppressScore', GROUP_ROLE.SUPPRESS);
    }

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
      group.sharedLastKnown = { gx: pos.gx, gy: pos.gy, time: pos.time || performance.now(), conf: pos.conf || 0.85 };
      return;
    }

    if ((pos.time || 0) > current.time) {
      group.sharedLastKnown = { gx: pos.gx, gy: pos.gy, time: pos.time || performance.now(), conf: pos.conf || 0.85 };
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

    const now = performance.now();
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
    const now = performance.now();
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