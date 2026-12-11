// src/ai/bot-brain.js

import {
  AI_STATE, AI_CONFIG, INTENT, INTENT_FAMILY, MIN_INTENT_TIME,
  INTEREST_FACTORS, INTEREST_THRESHOLDS,
  RADIO_MSG_TYPE, SHOOTING_THRESHOLD, POI_TYPE, SOUND_LOUDNESS, CELL_SIZE,
  SOUND_MAX_RANGE, MOVE_COOLDOWN,
  GROUP_ROLE, GROUP_ACTION_TYPE, GROUP_CONFIG
} from '../core/constants.js';
import { BALLISTICS } from '../data/ballistics.js';
import { AMMUNITION_TYPES } from '../data/ammunition.js';
import { DIRECTIONS } from '../data/obstacles.js';
import { CONSUMABLE_ITEMS } from '../data/items.js';
import { WorkingJournal } from './working-journal.js';
import { PersistentGoal } from './persistent-goal.js';
import { CombatImprint } from './combat-imprint.js';
import { AITask, TASK_STATE } from './task.js';

const BOT_GRENADE_RANGE = 5;
const BOT_MEDKIT_THRESHOLD = 0.35;
const BOT_GRENADE_COOLDOWN_MS = 8000;
const LOST_TARGET_SEARCH_MS = 3000;
const LOST_TARGET_PATROL_MS = 8000;
const LOST_TARGET_SEARCH_RADIUS = 3;
const ROCKET_TRAJECTORY_CHECK_CELLS = 3;
const ROCKET_OBSTACLE_THRESHOLD = 0.3;
const SHORT_PATH_CELLS = 6;
const PATH_EXPIRY_SHORT_MIN = 1200;
const PATH_EXPIRY_SHORT_MAX = 1800;
const PATH_EXPIRY_LONG_MIN = 2500;
const PATH_EXPIRY_LONG_MAX = 3500;
const SUPPRESSIVE_FIRE_COOLDOWN_MS = 2000;
const SUPPRESSIVE_FIRE_SPREAD = 0.35;

const AWARENESS_MAX = 100;
const AWARENESS_ALERT_THRESHOLD = 25;
const AWARENESS_COMBAT_THRESHOLD = 55;
const AWARENESS_PATROL_DECAY = 6.5;
const AWARENESS_ALERT_DECAY = 4.0;
const AWARENESS_COMBAT_DECAY = 1.5;

const SOUND_ERROR_TYPE_MULT = {
  gunshot: 1.0,
  explosion: 1.6,
  footstep: 0.7,
  other: 1.2
};

const MEMORY_LOG_MAX = 12;
const NEVER = -1e12;

const MEMORY_TTL = {
  intent_changed: 12000,
  intent_started: 12000,
  target_acquired: 10000,
  target_lost: 10000,
  path_planned: 8000,
  path_abandoned: 8000,
  path_failed: 8000,
  position_reached: 8000,
  shot_fired: 8000,
  burst_finished: 8000,
  damage_taken: 20000,
  cover_failed: 25000,
  ally_action: 6000,
  decision_blocked: 10000
};

export class BotBrain {
  constructor(entity, world, profile) {
    this.entity = entity;
    this.world = world;
    this.profile = profile;
    this.personality = profile.personality || {
      aggression: 0.5, caution: 0.5, discipline: 0.5, accuracySkill: 0.5, enduranceSkill: 0.5
    };

    this.state = AI_STATE.PATROL;
    this.stateEntryTime = this.world.clock.now();

    this.currentIntent = INTENT.PATROL;
    this.intentExpiry = 0;
    this.intentStartTime = 0;
    this.intentTarget = null;
    this.lastIntentChange = 0;

    this.awareness = 0;

    this.journal = new WorkingJournal({ maxEntries: MEMORY_LOG_MAX, ttlByType: MEMORY_TTL, now: () => this.world.clock.now() });
    // Patrol is the initial standing task; combat temporarily interrupts it.
    this.goal = new PersistentGoal({ type: 'patrol' }, () => this.world.clock.now());
    this.combatImprint = new CombatImprint({ now: () => this.world.clock.now() });
    this.lastCombatPosition = null;
    // Compatibility accessor for older save/test integrations using memoryLog.
    Object.defineProperty(this, 'memoryLog', {
      configurable: true,
      get: () => this.journal.entries,
      set: (entries) => { if (Array.isArray(entries)) this.journal.entries = entries; }
    });

    this.patrolRoute = [];
    this.patrolIndex = 0;
    this.patrolPauseUntil = 0;

    this.lastSeenPlayerPos = null;
    this.lastGroupContact = null;
    this.lastHeardSound = null;
    this.lastRadioContact = null;
    this.alertPosition = null;
    this.alertStartTime = 0;
    this.coverPosition = null;
    this.firingPosition = null;
    this.flankPosition = null;
    this.flankTargetAnchor = null;
    this.flankRetryAfter = 0;
    this.groupTask = null;

    this.searchPhase = null;
    this.searchPhaseStart = 0;

    this.interest = 0;
    this.lastInterestDecay = this.world.clock.now();
    this.lastAwarenessDecay = this.lastInterestDecay;
    this.heardSoundIds = new Set();
    this.perceptionSnapshot = null;

    this.lastThinkTime = NEVER;
    this.lastMoveTime = NEVER;
    this.lastStrafeTime = NEVER;
    this.lastShotTime = NEVER;
    this.lastBurstEndTime = NEVER;
    this.lastGrenadeTime = NEVER;
    this.lastMedkitTime = NEVER;
    this.holdFireUntil = 0;
    this.lastSuppressiveFireTime = NEVER;
    this.suppressiveAimStartTime = 0;

    this.isAiming = false;
    this.aimStartTime = 0;

    this.tempMoveTarget = null;
    this.tempMoveExpiry = 0;
    this.pendingMoveRequest = null;
    this.lastMoveRequestTime = NEVER;

    this.lastSentSpottedTime = NEVER;
    this.lastPublishedAllyAction = null;
    this.lastSentPlayerPos = null;
    this.lastReceivedMsgIds = new Set();
    this.radioQueue = [];

    this.lastRadioMessage = null;
    this.lastRadioMessageTime = 0;

    this.currentPath = null;
    this.pathIndex = 0;
    this.pathExpiry = 0;
    this.currentPathTarget = null;

    this.lostTargetTime = 0;
    this.searchTargetPos = null;

    this.wasInCombat = false;
    this.wasPlayerVisible = false;
    this.wasLowHealth = false;

    this.generatePatrolRoute();
  }

  logEvent(type, data, customTtl) {
    const now = this.world.clock.now();
    this.journal.add(type, data || {}, customTtl, now);
  }

  pruneMemoryLog(now) {
    this.journal.prune(now);
  }

  syncPersistentGoal(situation, now) {
    // Combat is an interruption layer. Keep the underlying non-combat goal
    // suspended until the combat state has actually ended.
    if (this.state === AI_STATE.COMBAT) return;

    const contact = situation?.investigationFresh ? situation.investigationContact : null;
    if (contact) {
      const target = { gx: contact.gx, gy: contact.gy };
      const evidence = contact.evidence || contact.type || 'unknown';
      const current = this.goal.active;
      const sameInvestigation = current?.type === 'investigate' &&
        current.sectorId === this.world.currentSectorId &&
        current.evidence === evidence &&
        Math.max(Math.abs(current.targetGx - target.gx), Math.abs(current.targetGy - target.gy)) < 3;

      if (sameInvestigation) {
        // Refresh evidence without resetting the goal's age or progress.
        current.confidence = contact.conf || contact.score || current.confidence || 0.25;
        if (this.goal.task) this.goal.task.context = this.goal.goalContext(current);
      } else {
        const wasInvestigating = current?.type === 'investigate';
        const replacedTaskId = this.goal.task?.id || null;
        this.goal.set({
          type: 'investigate',
          sectorId: this.world.currentSectorId,
          targetGx: target.gx,
          targetGy: target.gy,
          evidence,
          confidence: contact.conf || contact.score || 0.25,
          stage: 'listen'
        }, now);
        this.searchPhase = null;
        this.searchPhaseStart = 0;
        this.searchTargetPos = null;
        this.clearPath();
        if (replacedTaskId) this.logEvent('task_cancelled', { taskId: replacedTaskId, reason: 'goal_retargeted' });
        this.logEvent('task_started', { taskId: this.goal.task?.id, taskType: this.goal.task?.type, goal: 'investigate' });
        this.logEvent(wasInvestigating ? 'goal_retargeted' : 'goal_started', {
          goal: 'investigate', targetGx: target.gx, targetGy: target.gy, evidence
        });
      }
      return;
    }

    if (this.goal.active?.type === 'investigate') {
      const completedGoal = this.goal.active;
      const completedTask = this.goal.task;
      this.goal.complete('evidence_expired', now, { targetGx: completedGoal.targetGx, targetGy: completedGoal.targetGy });
      this.logEvent('task_completed', { taskId: completedTask?.id, taskType: completedTask?.type, reason: 'evidence_expired' });
      this.logEvent('goal_completed', {
        goal: 'investigate', reason: 'evidence_expired',
        targetGx: completedGoal.targetGx, targetGy: completedGoal.targetGy
      });
      this.goal.set({ type: 'patrol', sectorId: this.world.currentSectorId }, now);
      this.searchPhase = null;
      this.searchPhaseStart = 0;
      this.searchTargetPos = null;
      return;
    }

    if (!this.goal.active && this.goal.suspended) this.goal.resume(now);
    if (!this.goal.active || this.goal.active.type !== 'patrol' ||
        this.goal.active.sectorId !== this.world.currentSectorId) {
      this.goal.set({ type: 'patrol', sectorId: this.world.currentSectorId }, now);
    }
  }

  setPersistentGoalStage(stage, now = this.world.clock.now()) {
    const goal = this.goal?.active;
    if (!goal || goal.type !== 'investigate') return;
    const previous = goal.stage || null;
    if (previous === stage && this.goal.task?.stage === stage) return;
    this.goal.setStage(stage, now);
    if (previous !== stage) {
      this.logEvent('goal_progress', { goal: goal.type, from: previous, to: stage, taskId: this.goal.task?.id });
    }
  }

  publishAllyAction(type, data) {
    const now = this.world.clock.now();
    const previous = this.lastPublishedAllyAction;
    const sameType = previous && previous.type === type;
    const sameData = previous && JSON.stringify(previous.data) === JSON.stringify(data || {});
    const movedEnough = previous && data && previous.data &&
      data.gx !== undefined && data.gy !== undefined &&
      previous.data.gx !== undefined && previous.data.gy !== undefined &&
      Math.max(Math.abs(data.gx - previous.data.gx), Math.abs(data.gy - previous.data.gy)) >= 2;

    // Repeated identical actions are suppressed. Same-type updates are only
    // refreshed periodically unless the reported position changed materially.
    if (sameType && sameData && now - previous.time < 3000) return;
    if (sameType && !sameData && !movedEnough && now - previous.time < 1500) return;

    this.lastPublishedAllyAction = { type, data: data || {}, time: now };
    this.logEvent('ally_action', { type, data });
    const gm = this.getGroupManager();
    if (gm) gm.logGroupAction(this.entity, type, data);
  }

  readContext() {
    const now = this.world.clock.now();
    this.pruneMemoryLog(now);

    const ctx = {
      intentChangesRecent: 0,
      recentDamageFrom: null,
      recentShotFrom: [],
      recentCoverFailed: [],
      recentPathPlanned: null,
      recentAllyAction: null,
      recentAllyActions: [],
      recentDecisionBlocked: 0
    };

    const newestFirst = this.journal.entries
      .slice()
      .sort((a, b) => b.time - a.time || b.sequence - a.sequence);
    for (const e of newestFirst) {
      const age = now - e.time;
      if (e.type === 'intent_changed' && age < 10000) {
        ctx.intentChangesRecent++;
      } else if (e.type === 'damage_taken' && age < 20000 && !ctx.recentDamageFrom) {
        ctx.recentDamageFrom = e.data;
      } else if (e.type === 'shot_fired' && age < 8000) {
        ctx.recentShotFrom.push(e.data);
      } else if (e.type === 'cover_failed' && age < 25000) {
        ctx.recentCoverFailed.push(e.data);
      } else if (e.type === 'path_planned' && age < 8000) {
        ctx.recentPathPlanned = e.data;
      } else if (e.type === 'ally_action' && age < 6000) {
        // Journal ally_action entries are this bot's own publications. Keep them
        // for continuity/debugging, but do not treat them as peer coordination.
      } else if (e.type === 'decision_blocked' && age < 10000) {
        ctx.recentDecisionBlocked++;
      }
    }

    const gm = this.getGroupManager();
    if (gm) {
      const groupActions = gm.getGroupActions(this.entity);
      const recent = groupActions.filter((action) => action.botId !== this.entity.id);
      // Multiple refreshes from the same ally should represent one current
      // tactical signal, not multiply its score in chooseIntent().
      const latestByAlly = new Map();
      for (const action of recent) {
        latestByAlly.set(action.botId, action);
      }
      // Map insertion order is not chronological when an existing ally updates
      // its action. Sort the deduplicated signals by their actual timestamps so
      // recentAllyAction always means the most recently published peer action.
      const latestActions = Array.from(latestByAlly.values()).sort((a, b) => a.time - b.time);
      for (const action of latestActions) {
        const normalized = { type: action.type, data: action.data, fromBotId: action.botId, time: action.time };
        ctx.recentAllyActions.push(normalized);
      }
      if (ctx.recentAllyActions.length) {
        ctx.recentAllyAction = ctx.recentAllyActions[ctx.recentAllyActions.length - 1];
      }
    }

    return ctx;
  }

  serializeState() {
    const now = this.world.clock.now();
    const ageOf = (time) => Number.isFinite(time) ? Math.max(0, now - time) : null;
    return {
      state: this.state,
      currentIntent: this.currentIntent,
      intentStartAgeMs: ageOf(this.intentStartTime),
      intentExpiryRemainingMs: this.intentExpiry ? Math.max(0, this.intentExpiry - now) : 0,
      lastIntentChangeAgeMs: ageOf(this.lastIntentChange),
      interest: this.interest,
      awareness: this.awareness,
      lastSeenPlayerPos: this.lastSeenPlayerPos ? {
        gx: this.lastSeenPlayerPos.gx,
        gy: this.lastSeenPlayerPos.gy,
        ageMs: ageOf(this.lastSeenPlayerPos.time),
        conf: this.lastSeenPlayerPos.conf || 0.9
      } : null,
      lastGroupContact: this.lastGroupContact ? {
        ...this.lastGroupContact,
        ageMs: ageOf(this.lastGroupContact.time),
        time: undefined
      } : null,
      lastHeardSound: this.lastHeardSound ? {
        ...this.lastHeardSound,
        ageMs: ageOf(this.lastHeardSound.time),
        time: undefined
      } : null,
      lastRadioContact: this.lastRadioContact ? {
        ...this.lastRadioContact,
        ageMs: ageOf(this.lastRadioContact.time),
        time: undefined
      } : null,
      alertPosition: this.alertPosition,
      coverPosition: this.coverPosition,
      firingPosition: this.firingPosition,
      flankPosition: this.flankPosition,
      flankTargetAnchor: this.flankTargetAnchor,
      patrolRoute: this.patrolRoute ? this.patrolRoute.map((p) => ({ gx: p.gx, gy: p.gy })) : [],
      patrolIndex: this.patrolIndex,
      lastShotAgeMs: ageOf(this.lastShotTime),
      lastBurstEndAgeMs: ageOf(this.lastBurstEndTime),
      lastGrenadeAgeMs: ageOf(this.lastGrenadeTime),
      lastMedkitAgeMs: ageOf(this.lastMedkitTime),
      memoryLog: this.journal.serialize(now, 8),
      persistentGoal: this.goal.serialize(now),
      groupTask: this.groupTask ? this.groupTask.serialize(now) : null,
      searchPhase: this.searchPhase,
      searchPhaseAgeMs: this.searchPhase ? Math.max(0, now - this.searchPhaseStart) : null,
      searchTargetPos: this.searchTargetPos ? { ...this.searchTargetPos } : null,
      combatImprint: this.combatImprint.serialize(now),
      wasLowHealth: this.wasLowHealth
    };
  }


  deserializeState(data) {
    if (!data) return;
    const now = this.world.clock.now();
    const restoreAge = (age) => age === null || age === undefined ? 0 : now - Math.max(0, age);
    const restoreEventAge = (age) => age === null || age === undefined ? NEVER : now - Math.max(0, age);
    const restoreLegacyTimestamp = (time) => (time === undefined || time === null || time > now) ? 0 : time;
    if (data.state) this.state = data.state;
    if (data.currentIntent) this.currentIntent = data.currentIntent;
    if (data.intentStartAgeMs !== undefined) this.intentStartTime = restoreAge(data.intentStartAgeMs);
    else if (data.intentStartTime !== undefined) this.intentStartTime = restoreLegacyTimestamp(data.intentStartTime);
    if (data.intentExpiryRemainingMs !== undefined) this.intentExpiry = now + Math.max(0, data.intentExpiryRemainingMs);
    else if (data.intentExpiry !== undefined) this.intentExpiry = restoreLegacyTimestamp(data.intentExpiry);
    if (data.lastIntentChangeAgeMs !== undefined) this.lastIntentChange = restoreAge(data.lastIntentChangeAgeMs);
    else if (data.lastIntentChange !== undefined) this.lastIntentChange = restoreLegacyTimestamp(data.lastIntentChange);
    if (data.interest !== undefined) this.interest = data.interest;
    if (data.awareness !== undefined) this.awareness = data.awareness;
    if (data.lastSeenPlayerPos) {
      const pos = { ...data.lastSeenPlayerPos };
      if (pos.ageMs !== undefined) pos.time = restoreAge(pos.ageMs);
      else pos.time = pos.time > now ? now - LOST_TARGET_SEARCH_MS - 1 : (pos.time || now);
      delete pos.ageMs;
      this.lastSeenPlayerPos = pos;
    }
    if (data.lastGroupContact) {
      const contact = { ...data.lastGroupContact };
      contact.time = contact.ageMs !== undefined ? restoreAge(contact.ageMs) : restoreLegacyTimestamp(contact.time);
      delete contact.ageMs;
      this.lastGroupContact = contact;
    }
    if (data.lastHeardSound) {
      const sound = { ...data.lastHeardSound };
      sound.time = sound.ageMs !== undefined ? restoreAge(sound.ageMs) : restoreLegacyTimestamp(sound.time);
      delete sound.ageMs;
      this.lastHeardSound = sound;
    }
    if (data.lastRadioContact) {
      const contact = { ...data.lastRadioContact };
      contact.time = contact.ageMs !== undefined ? restoreAge(contact.ageMs) : restoreLegacyTimestamp(contact.time);
      delete contact.ageMs;
      this.lastRadioContact = contact;
    }
    if (data.alertPosition) this.alertPosition = data.alertPosition;
    if (data.coverPosition) this.coverPosition = data.coverPosition;
    if (data.firingPosition) this.firingPosition = data.firingPosition;
    if (data.flankPosition) this.flankPosition = data.flankPosition;
    if (data.flankTargetAnchor) this.flankTargetAnchor = data.flankTargetAnchor;
    if (Array.isArray(data.patrolRoute) && data.patrolRoute.length > 0) {
      this.patrolRoute = data.patrolRoute;
    }
    if (data.patrolIndex !== undefined) this.patrolIndex = data.patrolIndex;
    if (data.lastShotAgeMs !== undefined) this.lastShotTime = restoreEventAge(data.lastShotAgeMs);
    else if (data.lastShotTime !== undefined) this.lastShotTime = data.lastShotTime > 0 ? restoreLegacyTimestamp(data.lastShotTime) : NEVER;
    if (data.lastBurstEndAgeMs !== undefined) this.lastBurstEndTime = restoreEventAge(data.lastBurstEndAgeMs);
    else if (data.lastBurstEndTime !== undefined) this.lastBurstEndTime = data.lastBurstEndTime > 0 ? restoreLegacyTimestamp(data.lastBurstEndTime) : NEVER;
    if (data.lastGrenadeAgeMs !== undefined) this.lastGrenadeTime = restoreEventAge(data.lastGrenadeAgeMs);
    else if (data.lastGrenadeTime !== undefined) this.lastGrenadeTime = data.lastGrenadeTime > 0 ? restoreLegacyTimestamp(data.lastGrenadeTime) : NEVER;
    if (data.lastMedkitAgeMs !== undefined) this.lastMedkitTime = restoreEventAge(data.lastMedkitAgeMs);
    else if (data.lastMedkitTime !== undefined) this.lastMedkitTime = data.lastMedkitTime > 0 ? restoreLegacyTimestamp(data.lastMedkitTime) : NEVER;
    if (Array.isArray(data.memoryLog)) {
      const normalizedMemory = data.memoryLog.map((entry) => {
        if (entry.ageMs !== undefined) return entry;
        const legacyTime = entry.time;
        return { ...entry, time: legacyTime > now ? now - (entry.ttl || 8000) - 1 : legacyTime };
      });
      this.journal.restore(normalizedMemory, now);
    }
    if (data.persistentGoal) this.goal.restore(data.persistentGoal, now);
    if (data.groupTask) this.groupTask = AITask.restore(data.groupTask, now);
    if (data.searchPhase) this.searchPhase = data.searchPhase;
    else if (this.goal.active?.type === 'investigate') {
      const stage = this.goal.task?.stage || this.goal.active.stage;
      this.searchPhase = stage === 'listen' ? 'listen' : (stage ? 'investigate' : null);
    }
    if (data.searchPhaseAgeMs !== undefined && data.searchPhaseAgeMs !== null) this.searchPhaseStart = now - Math.max(0, data.searchPhaseAgeMs);
    else if (this.searchPhase) this.searchPhaseStart = now;
    if (data.searchTargetPos) this.searchTargetPos = { ...data.searchTargetPos };
    if (this.goal.active?.type === 'investigate' && this.goal.task && !this.goal.task.terminal) {
      if (this.searchPhase === 'listen' && this.goal.task.stage !== 'listen') this.goal.setStage('listen', now);
      else if (this.searchPhase === 'investigate' && !['approach', 'sweep'].includes(this.goal.task.stage)) this.goal.setStage('approach', now);
    }
    if (data.combatImprint) this.combatImprint.restore(data.combatImprint, now);
    if (data.wasLowHealth !== undefined) this.wasLowHealth = data.wasLowHealth;
    else this.wasLowHealth = this.entity.hp / this.entity.maxHp < 0.2;
  }


  getThinkInterval() {
    if (this.state === AI_STATE.COMBAT) {
      return 300 + (1 - this.personality.aggression) * 150;
    }
    if (this.state === AI_STATE.ALERT) {
      return 500 + this.personality.caution * 200;
    }
    return AI_CONFIG.THINK_INTERVAL;
  }

  getMoveDelay() {
    return AI_CONFIG.MOVE_DELAY;
  }

  getAimDelay() {
    const weapon = this.entity.getActiveWeapon();
    const weaponAimTime = weapon ? (weapon.aimTime || 250) : 250;
    const discipline = this.personality.discipline ?? 0.5;
    const accuracySkill = this.personality.accuracySkill ?? 0.5;

    let delay = weaponAimTime + 200 - (discipline * 100) - (accuracySkill * 100);
    delay = Math.max(AI_CONFIG.AIMING_DELAY_MIN_MS, Math.min(AI_CONFIG.AIMING_DELAY_MAX_MS, delay));
    return delay;
  }

  forceThink() {
    this.lastThinkTime = NEVER;
  }

  computePathExpiry(pathLength) {
    if (!pathLength || pathLength < SHORT_PATH_CELLS) {
      return this.world.clock.now() + PATH_EXPIRY_SHORT_MIN + Math.random() * (PATH_EXPIRY_SHORT_MAX - PATH_EXPIRY_SHORT_MIN);
    }
    return this.world.clock.now() + PATH_EXPIRY_LONG_MIN + Math.random() * (PATH_EXPIRY_LONG_MAX - PATH_EXPIRY_LONG_MIN);
  }

  syncGroupTask(situation, now) {
    const gm = this.getGroupManager();
    const group = gm?.getGroupForBot(this.entity) || null;
    const role = group ? (group.roles.get(this.entity.id) || null) : null;
    const taskType = role === GROUP_ROLE.SUPPRESS ? 'group_suppress' :
      (role === GROUP_ROLE.ANCHOR ? 'group_anchor' : null);

    if (!taskType || !group) {
      if (this.groupTask && !this.groupTask.terminal) this.groupTask.cancel('role_or_group_lost', now);
      if (gm) gm.releaseReservations(this.entity.id);
      this.groupTask = null;
      return null;
    }

    if (this.groupTask && (this.groupTask.type !== taskType || this.groupTask.context.groupId !== group.id)) {
      if (!this.groupTask.terminal) this.groupTask.cancel('role_or_group_changed', now);
      gm.releaseReservations(this.entity.id);
      this.groupTask = null;
    }

    if (!this.groupTask || this.groupTask.terminal) {
      const initialStage = role === GROUP_ROLE.SUPPRESS ? 'await_contact' : 'select_position';
      this.groupTask = new AITask({
        id: `${taskType}:${this.entity.id}:${now}`,
        type: taskType,
        goalType: 'group_duty',
        status: TASK_STATE.ACTIVE,
        stage: initialStage,
        context: { groupId: group.id, role, position: null, target: null, positionFallback: false, positionReserved: false },
        createdAt: now,
        updatedAt: now
      });
    } else if (this.groupTask.status === TASK_STATE.SUSPENDED) {
      this.groupTask.resume(now);
      const position = this.groupTask.context.position;
      if (this.groupTask.type === 'group_anchor' && position && !this.groupTask.context.positionFallback) {
        if (gm.reserve(position, this.entity.id, now)) {
          this.groupTask.context.positionReserved = true;
        } else {
          this.groupTask.context.position = null;
          this.groupTask.context.positionReserved = false;
          this.groupTask.setStage('select_position', now);
        }
      }
    } else {
      this.groupTask.start(now);
    }

    if (this.currentIntent === INTENT.FALL_BACK || situation.hpPercent < 0.2 || situation.suppression > 0.8) {
      this.groupTask.suspend('urgent_survival', now);
      gm.releaseReservations(this.entity.id);
      this.groupTask.context.positionReserved = false;
      return null;
    }
    if (situation.awarenessState !== 'combat') {
      this.groupTask.suspend('no_active_combat', now);
      gm.releaseReservations(this.entity.id);
      this.groupTask.context.positionReserved = false;
      return null;
    }
    return this.groupTask;
  }

  hasFlankSupport(now, situation) {
    const actions = situation?.context?.recentAllyActions || [];
    return actions.some((action) => action.type === GROUP_ACTION_TYPE.MOVING_FLANK &&
      action.fromBotId !== this.entity.id && now - action.time <= 3000);
  }

  isSuppressiveFireJustified(now, situation) {
    if (this.getGroupRole() !== GROUP_ROLE.SUPPRESS) return false;
    if (this.currentIntent === INTENT.FALL_BACK) return false;
    const profileWeapon = this.profile?.primaryWeapon || this.entity.profile?.primaryWeapon;
    if (!['pkm', 'ak47'].includes(profileWeapon)) return false;
    const weapon = this.entity.getActiveWeapon();
    if (!weapon || !['pkm', 'ak47'].includes(weapon.id)) return false;
    const last = this.lastSeenPlayerPos;
    if (!last || !situation.lastSeenFresh || now - last.time > 1200) return false;
    if ((last.conf ?? 0) < 0.85) return false;
    if (situation.distance > weapon.range) return false;
    if (this.hasLineOfSightTo(last.gx, last.gy)) return false;
    if (!this.hasPenetrableSuppressiveLane(last.gx, last.gy)) return false;
    if (!this.hasFlankSupport(now, situation)) return false;
    const gm = this.getGroupManager();
    if (gm && !gm.canShoot(this.entity, last.gx, last.gy, now)) return false;
    return true;
  }

  hasPenetrableSuppressiveLane(targetGx, targetGy) {
    const cells = this.world.grid.getLineCells(this.entity.gx, this.entity.gy, targetGx, targetGy);
    const processed = new Set();
    let resistance = 0;
    for (const cell of cells) {
      const obstacle = this.world.grid.getObstacleAtCell(cell.x, cell.y);
      if (!obstacle || processed.has(obstacle.id)) continue;
      processed.add(obstacle.id);
      resistance += obstacle.obstacleResistance || 0;
      if (resistance >= 1) return false;
    }
    return true;
  }

  executeSuppressGroupTask(now, situation) {
    const task = this.groupTask;
    if (!task) return;
    if (situation.playerVisible && this.world.player?.isAlive) {
      task.setStage('engage_visible', now);
      this.entity.smoothFaceTarget(this.world.player.gx, this.world.player.gy, now);
      this.entity.updateSpriteRotation();
      this.tryShoot(now, situation);
      return;
    }

    if (this.isSuppressiveFireJustified(now, situation)) {
      task.setStage('suppress', now);
      this.trySuppressiveFire(now, situation);
      return;
    }

    task.setStage('await_contact', now);
    if (this.lastSeenPlayerPos && situation.lastSeenFresh) {
      this.entity.faceTarget(this.lastSeenPlayerPos.gx, this.lastSeenPlayerPos.gy);
      this.entity.updateSpriteRotation();
    }
  }

  executeAnchorGroupTask(now, situation) {
    const task = this.groupTask;
    if (!task) return;
    const visible = situation.playerVisible && this.world.player?.isAlive;
    const target = visible ? { gx: this.world.player.gx, gy: this.world.player.gy } :
      (situation.lastSeenFresh && this.lastSeenPlayerPos ?
        { gx: this.lastSeenPlayerPos.gx, gy: this.lastSeenPlayerPos.gy } : null);
    const oldTarget = task.context.target;
    const targetMoved = target && oldTarget &&
      Math.max(Math.abs(target.gx - oldTarget.gx), Math.abs(target.gy - oldTarget.gy)) >= 3;
    const position = task.context.position;
    const positionInvalid = position && !task.context.positionFallback &&
      (!this.world.grid.isWalkable(position.gx, position.gy, this.entity) ||
       this.getAdjacentCoverValue(position.gx, position.gy) < 0.25 ||
       (target && !this.world.losCache.hasLineOfSight(this.world.grid, position.gx, position.gy, target.gx, target.gy, now)));

    if (target && (!position || targetMoved || positionInvalid || task.stage === 'select_position' || task.stage === 'reassess')) {
      const gm = this.getGroupManager();
      gm?.releaseReservations(this.entity.id);
      task.setStage('select_position', now);
      const selected = this.findBestFiringPos(target.gx, target.gy);
      task.context.target = { ...target };
      task.context.position = selected ? { ...selected } : { gx: this.entity.gx, gy: this.entity.gy };
      task.context.positionFallback = !selected;
      task.context.positionReserved = !!selected;
      task.setStage(selected ? 'move_to_position' : 'hold_position', now);
    }

    const anchor = task.context.position;
    if (anchor && !task.context.positionFallback) {
      const gm = this.getGroupManager();
      if (gm && !gm.reserve(anchor, this.entity.id, now)) {
        task.context.position = null;
        task.context.positionReserved = false;
        task.setStage('reassess', now);
        return;
      }
      task.context.positionReserved = !!gm;
    }
    if (anchor && this.entity.getDistanceTo(anchor.gx, anchor.gy, 'chebyshev') > 1) {
      task.setStage('move_to_position', now);
      this.moveToward(anchor.gx, anchor.gy);
      return;
    }

    task.setStage('hold_position', now);
    this.publishAllyAction(GROUP_ACTION_TYPE.HOLDING, { gx: this.entity.gx, gy: this.entity.gy });
    if (target) {
      this.entity.smoothFaceTarget(target.gx, target.gy, now);
      this.entity.updateSpriteRotation();
    }
    if (visible) this.tryShoot(now, situation);
  }

  executeGroupTask(now, situation) {
    if (!this.groupTask) return false;
    if (this.groupTask.type === 'group_suppress') this.executeSuppressGroupTask(now, situation);
    else if (this.groupTask.type === 'group_anchor') this.executeAnchorGroupTask(now, situation);
    else return false;
    return true;
  }

  getGroupManager() {
    return this.world.groupManager || null;
  }

  getGroupRole() {
    const gm = this.getGroupManager();
    if (!gm) return GROUP_ROLE.ANCHOR;
    return gm.getRole(this.entity) || GROUP_ROLE.ANCHOR;
  }

  getGroupSharedLastKnown() {
    const gm = this.getGroupManager();
    if (!gm) return null;
    return gm.getSharedLastKnown(this.entity);
  }

  publishSharedLastKnown(pos) {
    const gm = this.getGroupManager();
    if (!gm) return;
    const group = gm.getGroupForBot(this.entity);
    if (!group) return;
    gm.updateSharedLastKnown(group, pos);
  }

  getLeadTarget(player) {
    if (!player || !player.isAlive) return null;
    const weapon = this.entity.getActiveWeapon();
    if (!weapon) return null;

    if (weapon.ammoId === 'pellet' || weapon.ammoId === 'rocket') {
      return { gx: player.gx, gy: player.gy };
    }

    const dx = player.gx - this.entity.gx;
    const dy = player.gy - this.entity.gy;
    const distance = Math.hypot(dx, dy);
    if (distance < 2) return { gx: player.gx, gy: player.gy };

    // moveDirection is the last movement direction and remains set while stationary.
    // Only extrapolate while the player is currently moving.
    if (!(player.moveCooldown > 0 || player.isMoving) || !player.moveDirection) {
      return { gx: player.gx, gy: player.gy };
    }
    const vx = player.moveDirection.dx / MOVE_COOLDOWN;
    const vy = player.moveDirection.dy / MOVE_COOLDOWN;

    const ammo = AMMUNITION_TYPES[weapon.ammoId];
    if (!ammo || !Number.isFinite(ammo.v0_mps)) return { gx: player.gx, gy: player.gy };
    // Projectile.update() caps its actual travel speed for visual/gameplay stability.
    const projectileSpeedCellsPerSec = Math.min(
      ammo.v0_mps * weapon.v0_scale,
      BALLISTICS.VISUAL_SPEED_CELLS_PER_FRAME * 60
    );
    if (projectileSpeedCellsPerSec <= 0) return { gx: player.gx, gy: player.gy };

    const timeToHit = distance / projectileSpeedCellsPerSec;
    let predGx = player.gx + vx * timeToHit;
    let predGy = player.gy + vy * timeToHit;

    const sector = this.world.grid.sector;
    if (sector) {
      predGx = Math.max(0, Math.min(sector.width - 1, Math.round(predGx)));
      predGy = Math.max(0, Math.min(sector.height - 1, Math.round(predGy)));
    }

    const maxLead = 3;
    const leadDx = predGx - player.gx;
    const leadDy = predGy - player.gy;
    const leadDist = Math.max(Math.abs(leadDx), Math.abs(leadDy));
    if (leadDist > maxLead) {
      const k = maxLead / leadDist;
      predGx = player.gx + Math.round(leadDx * k);
      predGy = player.gy + Math.round(leadDy * k);
    }

    return { gx: predGx, gy: predGy };
  }

  capturePerception(now) {
    const player = this.world.player;
    const playerAlive = !!(player && player.isAlive);
    const detectionChance = playerAlive ? this.getDetectionChance() : 0;
    const playerVisible = playerAlive && Math.random() < detectionChance;
    const sounds = this.hearSounds(now);
    this.perceptionSnapshot = {
      time: now,
      playerAlive,
      detectionChance,
      playerVisible,
      visiblePlayer: playerVisible ? { gx: player.gx, gy: player.gy } : null,
      sounds,
      sound: sounds[0] || { heard: false, interestGain: 0, awarenessGain: 0 }
    };
    return this.perceptionSnapshot;
  }

  getPerception(now = this.world.clock.now()) {
    if (!this.perceptionSnapshot || this.perceptionSnapshot.time !== now) {
      return this.capturePerception(now);
    }
    return this.perceptionSnapshot;
  }

  updateAwareness(now) {
    const player = this.world.player;
    let gain = 0;

    const perception = this.getPerception(now);
    const playerVisible = perception.playerVisible;
    const observedPlayer = perception.visiblePlayer;

    if (playerVisible && player && player.isAlive) {
      const detection = perception.detectionChance;
      const baseGain = 4 + detection * 18;

      let fovMult = 1.0;
      if (detection < 0.3) fovMult = 0.5;
      else if (detection < 0.6) fovMult = 0.8;

      let moveMult = 1.0;
      const isMoving = player.moveCooldown > 0 || player.isMoving;
      if (isMoving) moveMult = 1.35;

      let shotBonus = 0;
      if (player.lastShotTime && (now - player.lastShotTime) < 400) {
        shotBonus = 12;
      }

      gain = baseGain * fovMult * moveMult + shotBonus;

      this.lastSeenPlayerPos = { gx: observedPlayer.gx, gy: observedPlayer.gy, time: now, conf: 0.9 };
      this.publishSharedLastKnown({ gx: observedPlayer.gx, gy: observedPlayer.gy, time: now, conf: 0.9 });
    }

    const sounds = perception.sounds || (perception.sound?.heard ? [perception.sound] : []);
    if (sounds.length) {
      // Several events can be heard in one cycle. Aggregate their stimulus, but
      // keep the strongest/newest sound as a separate investigation clue.
      const soundGain = sounds.reduce((sum, sound, index) => sum + sound.awarenessGain / (1 + index * 0.65), 0);
      gain += Math.min(28, soundGain);
      const newest = sounds.reduce((best, sound) => !best || sound.time > best.time ? sound : best, null);
      if (newest && (!this.lastHeardSound || newest.time >= this.lastHeardSound.time)) {
        this.lastHeardSound = {
          gx: newest.estGx, gy: newest.estGy, time: newest.time,
          conf: newest.conf, type: newest.type, sourceId: newest.sourceId,
          intensity: newest.intensity, evidence: 'sound'
        };
      }
    }

    const shared = this.getGroupSharedLastKnown();
    // A squadmate's sighting is useful evidence, but it is not this bot's
    // direct visual confirmation. Keep its provenance separate so it cannot
    // refresh lastSeenPlayerPos or unlock combat actions that require LOS.
    if (shared && shared.conf >= GROUP_CONFIG.SHARED_LAST_SEEN_CONF_THRESHOLD &&
        (!this.lastGroupContact || shared.time > this.lastGroupContact.time)) {
      this.lastGroupContact = {
        gx: shared.gx, gy: shared.gy, time: shared.time,
        conf: shared.conf, evidence: 'ally_visual'
      };
      this.awareness = Math.min(AWARENESS_MAX, this.awareness + 4);
    }

    if (gain > 0) {
      this.awareness = Math.min(AWARENESS_MAX, this.awareness + gain);
    }

    let decay = AWARENESS_PATROL_DECAY;
    if (this.state === AI_STATE.COMBAT) decay = AWARENESS_COMBAT_DECAY;
    else if (this.state === AI_STATE.ALERT) decay = AWARENESS_ALERT_DECAY;

    const dt = Math.min(0.5, Math.max(0, (now - this.lastAwarenessDecay) / 1000));
    this.lastAwarenessDecay = now;
    this.awareness = Math.max(0, this.awareness - decay * dt);
  }

  getInvestigationContact(now = this.world.clock.now()) {
    const candidates = [];
    if (this.lastSeenPlayerPos) {
      const age = Math.max(0, now - this.lastSeenPlayerPos.time);
      if (age <= LOST_TARGET_PATROL_MS) {
        candidates.push({ ...this.lastSeenPlayerPos, evidence: 'direct', age, score: (this.lastSeenPlayerPos.conf || 0.9) * Math.exp(-age / 5000) });
      }
    }
    if (this.lastRadioContact) {
      const age = Math.max(0, now - this.lastRadioContact.time);
      if (age <= 6000) {
        candidates.push({ ...this.lastRadioContact, age, score: (this.lastRadioContact.conf || 0.65) * Math.exp(-age / 3500) });
      }
    }
    if (this.lastGroupContact) {
      const age = Math.max(0, now - this.lastGroupContact.time);
      if (age <= 6000) {
        candidates.push({ ...this.lastGroupContact, evidence: 'ally_visual', age, score: (this.lastGroupContact.conf || 0.65) * Math.exp(-age / 3500) });
      }
    }
    if (this.lastHeardSound) {
      const age = Math.max(0, now - this.lastHeardSound.time);
      if (age <= 4000) {
        candidates.push({ ...this.lastHeardSound, age, score: (this.lastHeardSound.conf || 0.25) * Math.exp(-age / 2200) });
      }
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => b.score - a.score || b.time - a.time);
    return candidates[0];
  }

  getAwarenessState(now = this.world.clock.now()) {
    const perception = this.getPerception(now);
    if (this.awareness >= AWARENESS_COMBAT_THRESHOLD && (perception.playerVisible || (this.lastSeenPlayerPos && now - this.lastSeenPlayerPos.time < 3000))) {
      return 'combat';
    }
    if (this.awareness >= AWARENESS_ALERT_THRESHOLD) {
      return 'alert';
    }
    return 'patrol';
  }

  assessSituation(now) {
    const player = this.world.player;
    const perception = this.getPerception(now);
    const playerAlive = perception.playerAlive;
    const playerVisible = perception.playerVisible;
    const lastSeenFresh = this.lastSeenPlayerPos && (now - this.lastSeenPlayerPos.time < 3000);
    const lastSeenAge = this.lastSeenPlayerPos ? now - this.lastSeenPlayerPos.time : Infinity;
    const knownTarget = playerVisible ? { gx: player.gx, gy: player.gy } :
      (this.lastSeenPlayerPos && lastSeenFresh ? this.lastSeenPlayerPos : null);
    const distance = knownTarget ? this.entity.getDistanceTo(knownTarget.gx, knownTarget.gy, 'euclidean') : Infinity;
    const investigationContact = this.getInvestigationContact(now);
    const hpPercent = this.entity.hp / this.entity.maxHp;
    const suppression = this.entity.suppression;
    const weapon = this.entity.getActiveWeapon();
    const preferred = weapon ? weapon.preferredDistance : 8;
    const weaponRange = weapon ? weapon.range : 8;

    return {
      playerAlive,
      playerVisible,
      lastSeenFresh,
      lastSeenAge,
      distance,
      investigationContact,
      investigationFresh: !!investigationContact && investigationContact.age < LOST_TARGET_PATROL_MS,
      investigationPosition: investigationContact ? { gx: investigationContact.gx, gy: investigationContact.gy } : null,
      hpPercent,
      suppression,
      weapon,
      preferred,
      weaponRange,
      awareness: this.awareness,
      awarenessState: this.getAwarenessState(now),
      role: this.getGroupRole(),
      sharedLastKnown: this.getGroupSharedLastKnown(),
      context: this.readContext()
    };
  }

  chooseIntent(situation, now) {
    const p = this.personality;
    const role = situation.role;
    const ctx = situation.context;
    const scores = {};

    scores[INTENT.HOLD] = 0;
    scores[INTENT.PUSH] = 0;
    scores[INTENT.FALL_BACK] = 0;
    scores[INTENT.SEARCH] = 0;
    scores[INTENT.PATROL] = 0;

    const hasLOS = situation.playerVisible;
    const dist = situation.distance;

    if (hasLOS && dist < situation.weaponRange) {
      scores[INTENT.HOLD] += 40 + p.discipline * 25;
      scores[INTENT.PUSH] += 25 + p.aggression * 30 - p.caution * 15;
    }

    if (situation.suppression > 0.55 || situation.hpPercent < 0.35) {
      scores[INTENT.FALL_BACK] += 50 + p.caution * 40;
    }

    if ((situation.lastSeenAge < LOST_TARGET_SEARCH_MS || situation.investigationFresh) && !hasLOS) {
      scores[INTENT.SEARCH] += 35 + p.aggression * 15;
      scores[INTENT.HOLD] += 10 * p.discipline;
    }

    if (situation.lastSeenAge > LOST_TARGET_PATROL_MS) {
      scores[INTENT.PATROL] += 30;
    }

    if (situation.awarenessState === 'patrol') {
      scores[INTENT.PATROL] += 20;
    }

    if (situation.awarenessState === 'alert') {
      scores[INTENT.SEARCH] += 25;
    }

    if (situation.awarenessState === 'combat') {
      scores[INTENT.HOLD] += 15;
      scores[INTENT.PUSH] += 10;
    }

    // The persistent goal is a long-lived preference; local combat and safety
    // signals still have priority over it.
    if (this.goal?.active?.type === 'investigate' && !situation.playerVisible) {
      scores[INTENT.SEARCH] += 18;
    } else if (this.goal?.active?.type === 'patrol' && !situation.investigationFresh) {
      scores[INTENT.PATROL] += 8;
    }

    if (role === GROUP_ROLE.SUPPRESS) {
      scores[INTENT.HOLD] += 30;
      scores[INTENT.PUSH] -= 10;
    } else if (role === GROUP_ROLE.FLANK) {
      scores[INTENT.PUSH] += 35;
      scores[INTENT.HOLD] -= 10;
    } else if (role === GROUP_ROLE.ANCHOR) {
      scores[INTENT.HOLD] += 20;
    }

    if (ctx.intentChangesRecent >= 3) {
      scores[INTENT.PUSH] *= 0.5;
      scores[INTENT.FALL_BACK] *= 0.6;
      scores[INTENT.HOLD] *= 1.2;
    }

    if (ctx.recentDamageFrom && now - (ctx.recentDamageFrom.time || 0) < 3000) {
      scores[INTENT.FALL_BACK] += 15;
      scores[INTENT.PUSH] -= 10;
    }

    if (ctx.recentCoverFailed.length > 0) {
      scores[INTENT.HOLD] -= 10;
    }

    const allyActions = ctx.recentAllyActions?.length ? ctx.recentAllyActions : (ctx.recentAllyAction ? [ctx.recentAllyAction] : []);
    // Group context is a signal, not a vote. Limit its influence so large groups
    // or multiple simultaneous updates cannot overwhelm local threat/personality.
    const actionCounts = new Map();
    for (const action of allyActions) {
      actionCounts.set(action.type, (actionCounts.get(action.type) || 0) + 1);
    }
    const flankSignals = Math.min(2, actionCounts.get(GROUP_ACTION_TYPE.MOVING_FLANK) || 0);
    const suppressSignals = Math.min(2, actionCounts.get(GROUP_ACTION_TYPE.SUPPRESSING) || 0);
    const retreatSignals = Math.min(2, actionCounts.get(GROUP_ACTION_TYPE.FALLING_BACK) || 0);
    if (flankSignals) {
      scores[INTENT.HOLD] += 15 * flankSignals;
      scores[INTENT.PUSH] -= 5 * flankSignals;
    }
    if (suppressSignals) {
      if (role === GROUP_ROLE.FLANK) scores[INTENT.PUSH] += 12 * suppressSignals;
      if (role === GROUP_ROLE.SUPPRESS) scores[INTENT.HOLD] += 4 * suppressSignals;
    }
    if (retreatSignals) {
      scores[INTENT.PUSH] -= 12 * retreatSignals;
      scores[INTENT.FALL_BACK] += 8 * p.caution * retreatSignals;
    }

    let best = this.currentIntent || INTENT.PATROL;
    let bestScore = scores[best] ?? -Infinity;
    for (const k in scores) {
      if (scores[k] > bestScore) {
        bestScore = scores[k];
        best = k;
      }
    }
    // Intent commitment: small score differences should not interrupt an ongoing action.
    const currentScore = scores[this.currentIntent] ?? -Infinity;
    const margin = 10 + p.discipline * 8 + p.caution * 4;
    const urgent = situation.hpPercent < 0.2 || situation.suppression > 0.8;
    if (this.currentIntent && best !== this.currentIntent && !urgent && bestScore - currentScore < margin) return this.currentIntent;
    return best;
  }

  canChangeIntent(newIntent, now) {
    const currentMin = MIN_INTENT_TIME[this.currentIntent] || AI_CONFIG.INTENT_MIN_DURATION_MS;
    if (now - this.intentStartTime < currentMin) return false;

    if (this.lastIntentChange && now - this.lastIntentChange < AI_CONFIG.INTENT_CHANGE_COOLDOWN_MS) {
      if (newIntent !== INTENT.FALL_BACK) return false;
    }
    return true;
  }

  initializeSearchPhase(now) {
    if (this.searchPhase) return;
    const goal = this.goal?.active;
    if (goal?.type === 'investigate') {
      const stage = this.goal.task?.stage || goal.stage;
      this.searchPhase = stage === 'listen' || !stage ? 'listen' : 'investigate';
      this.searchPhaseStart = now;
    } else {
      this.searchPhase = null;
      this.searchPhaseStart = 0;
    }
  }

  setIntent(newIntent, now) {
    if (newIntent === this.currentIntent) return;
    if (!this.canChangeIntent(newIntent, now)) {
      this.logEvent('decision_blocked', { intent: newIntent, reason: 'canChangeIntent' });
      return;
    }

    const oldFamily = INTENT_FAMILY[this.currentIntent];
    const newFamily = INTENT_FAMILY[newIntent];
    const keepPath = (oldFamily === newFamily) && (newFamily === 'engage' || newFamily === 'evade' || newFamily === 'search');

    this.logEvent('intent_changed', { from: this.currentIntent, to: newIntent });
    this.currentIntent = newIntent;
    this.intentStartTime = now;
    this.lastIntentChange = now;
    const maxDur = AI_CONFIG.INTENT_MAX_DURATION_MS;
    const minDur = MIN_INTENT_TIME[newIntent] || AI_CONFIG.INTENT_MIN_DURATION_MS;
    this.intentExpiry = now + minDur + Math.random() * (maxDur - minDur);
    this.intentTarget = null;

    if (!keepPath) this.clearPath();

    if (newIntent === INTENT.SEARCH) this.initializeSearchPhase(now);

    this.isAiming = false;
    this.aimStartTime = 0;
  }

  forceIntent(newIntent, now) {
    if (newIntent === this.currentIntent) return;
    this.logEvent('intent_changed', { from: this.currentIntent, to: newIntent, forced: true });
    this.currentIntent = newIntent;
    this.intentStartTime = now;
    this.lastIntentChange = now;
    const minDur = MIN_INTENT_TIME[newIntent] || AI_CONFIG.INTENT_MIN_DURATION_MS;
    const maxDur = AI_CONFIG.INTENT_MAX_DURATION_MS;
    this.intentExpiry = now + minDur + Math.random() * (maxDur - minDur);
    this.intentTarget = null;
    this.clearPath();

    if (newIntent === INTENT.SEARCH) this.initializeSearchPhase(now);

    this.isAiming = false;
    this.aimStartTime = 0;
  }

  generatePatrolRoute() {
    const { gx, gy } = this.entity;
    const sector = this.world.grid.sector;
    if (!sector) return;
    this.patrolRoute = [{ gx, gy }];
    for (let i = 0; i < AI_CONFIG.PATROL_POINTS; i++) {
      let attempts = 0;
      while (attempts < 30) {
        const angle = Math.random() * Math.PI * 2;
        const radius = 3 + Math.floor(Math.random() * (AI_CONFIG.PATROL_RADIUS - 3));
        const dx = Math.round(Math.cos(angle) * radius);
        const dy = Math.round(Math.sin(angle) * radius);
        const nx = Math.max(0, Math.min(sector.width - 1, gx + dx));
        const ny = Math.max(0, Math.min(sector.height - 1, gy + dy));
        if (this.world.grid.isWalkable(nx, ny, this.entity)) {
          this.patrolRoute.push({ gx: nx, gy: ny });
          break;
        }
        attempts++;
      }
    }
    this.patrolIndex = 0;
  }

  hasLineOfSightTo(tx, ty) {
    return this.world.losCache.hasLineOfSight(
      this.world.grid, this.entity.gx, this.entity.gy, tx, ty, this.world.clock.now()
    );
  }

  getDetectionChance() {
    const player = this.world.player;
    if (!player || !player.isAlive) return 0;
    const dx = player.gx - this.entity.gx;
    const dy = player.gy - this.entity.gy;
    const distance = Math.hypot(dx, dy);
    if (distance > AI_CONFIG.VISION_RANGE) return 0;
    if (!this.hasLineOfSightTo(player.gx, player.gy)) return 0;

    const botAngle = this.entity.facingAngle;
    const targetAngle = Math.atan2(dy, dx);
    let angleDiff = Math.abs(targetAngle - botAngle);
    angleDiff = Math.min(angleDiff, Math.PI * 2 - angleDiff);

    let visibility = 0;
    if (angleDiff < AI_CONFIG.CENTRAL_FOV / 2) visibility = 1.0;
    else if (angleDiff < AI_CONFIG.PERIPHERAL_FOV / 2) {
      const t = (angleDiff - AI_CONFIG.CENTRAL_FOV / 2) / ((AI_CONFIG.PERIPHERAL_FOV - AI_CONFIG.CENTRAL_FOV) / 2);
      visibility = AI_CONFIG.PERIPHERAL_FACTOR * (1 - t);
    } else return 0;

    let distanceFactor = AI_CONFIG.NEAR_FACTOR;
    if (distance > AI_CONFIG.VISION_MID) distanceFactor = AI_CONFIG.FAR_FACTOR;
    else if (distance > AI_CONFIG.VISION_NEAR) distanceFactor = AI_CONFIG.MID_FACTOR;

    return Math.min(1.0, visibility * distanceFactor);
  }

  canSeePlayer() {
    return Math.random() < this.getDetectionChance();
  }

  soundErrorRadius(loudness, distance, type) {
    const typeMult = SOUND_ERROR_TYPE_MULT[type] ?? 1.2;
    const base = 1.8 + distance * 0.22;
    const loudnessFactor = 1.4 - loudness * 0.9;
    return Math.max(0.8, Math.min(9.0, base * loudnessFactor * typeMult));
  }

  hearSounds(now = this.world.clock.now()) {
    const soundManager = this.world.soundManager;
    const sounds = soundManager.getSoundsAt
      ? soundManager.getSoundsAt(this.entity.gx, this.entity.gy, now, {
          excludeSource: this.entity,
          excludeIds: this.heardSoundIds
        })
      : [soundManager.getSoundAt(this.entity.gx, this.entity.gy, now, {
          excludeSource: this.entity,
          excludeIds: this.heardSoundIds
        })].filter(Boolean);

    const activeIds = Array.isArray(soundManager.soundEvents)
      ? new Set(soundManager.soundEvents.map((event) => event.id))
      : null;
    if (activeIds) {
      for (const id of this.heardSoundIds) {
        if (!activeIds.has(id)) this.heardSoundIds.delete(id);
      }
    }

    const sector = this.world.grid?.sector || null;
    const heard = [];
    for (const sound of sounds) {
      if (!sound || sound.heardLoudness < 0.05) continue;
      this.heardSoundIds.add(sound.id);

      const dx = sound.gx - this.entity.gx;
      const dy = sound.gy - this.entity.gy;
      const distance = Math.hypot(dx, dy);
      const err = this.soundErrorRadius(sound.loudness, distance, sound.type);
      const angle = Math.random() * Math.PI * 2;
      const radius = Math.random() * err;
      let estGx = Math.round(sound.gx + Math.cos(angle) * radius);
      let estGy = Math.round(sound.gy + Math.sin(angle) * radius);
      if (sector) {
        estGx = Math.max(0, Math.min(sector.width - 1, estGx));
        estGy = Math.max(0, Math.min(sector.height - 1, estGy));
      }

      const attenuation = sound.heardLoudness / Math.max(0.01, sound.loudness);
      let conf = Math.min(0.95, Math.max(0.05, sound.loudness * (1 - distance / SOUND_MAX_RANGE) * attenuation));
      const age = Math.max(0, now - sound.time);
      conf *= Math.exp(-age / 2500);
      conf = Math.max(0.01, Math.min(0.95, conf));

      let awarenessGain = 6;
      if (sound.type === 'explosion') awarenessGain = 18;
      else if (sound.type === 'gunshot') awarenessGain = 12;
      else if (sound.type === 'footstep') awarenessGain = 5;
      awarenessGain *= conf;

      let interestGain = INTEREST_FACTORS.SOUND_GUNSHOT * sound.heardLoudness;
      if (sound.type === 'explosion') interestGain = INTEREST_FACTORS.SOUND_EXPLOSION * sound.heardLoudness;

      heard.push({
        heard: true,
        gx: sound.gx,
        gy: sound.gy,
        estGx,
        estGy,
        conf,
        id: sound.id,
        source: sound.source,
        sourceId: sound.sourceId,
        time: sound.time,
        ageMs: age,
        type: sound.type,
        intensity: sound.heardLoudness,
        interestGain,
        awarenessGain
      });
    }

    return heard;
  }

  hearSound(now = this.world.clock.now()) {
    return this.hearSounds(now)[0] || { heard: false, interestGain: 0, awarenessGain: 0 };
  }

  sendRadioMessage(type, data, targetBot = null) {
    this.world.radioManager.send(this, type, data, targetBot);
  }

  receiveRadioMessage(msg) {
    if (this.lastReceivedMsgIds.has(msg.id)) return;
    if (this.radioQueue.length >= AI_CONFIG.RADIO_MAX_QUEUE) {
      let idx = -1;
      for (let i = 0; i < this.radioQueue.length; i++) {
        if (this.radioQueue[i].type === RADIO_MSG_TYPE.MOVING_TO ||
            this.radioQueue[i].type === RADIO_MSG_TYPE.HEARD_SHOT) {
          idx = i; break;
        }
      }
      if (idx === -1) return;
      this.radioQueue.splice(idx, 1);
    }
    this.lastReceivedMsgIds.add(msg.id);
    this.radioQueue.push(msg);
    this.processRadioQueue();
  }

  processRadioQueue() {
    while (this.radioQueue.length > 0) {
      const msg = this.radioQueue.shift();
      this.handleRadioMessage(msg);
    }
  }

  handleRadioMessage(msg) {
    const now = this.world.clock.now();
    switch (msg.type) {
      case RADIO_MSG_TYPE.SPOTTED_PLAYER:
        if (!this.lastRadioContact || msg.time > this.lastRadioContact.time) {
          this.lastRadioContact = { gx: msg.data.gx, gy: msg.data.gy, time: msg.time, conf: 0.72, evidence: 'radio_spotted', senderId: msg.sender?.id ?? null };
          this.interest = Math.min(100, this.interest + INTEREST_FACTORS.ALLY_INFO);
          this.awareness = Math.min(AWARENESS_MAX, this.awareness + 8);
          this.forceThink();
        }
        break;
      case RADIO_MSG_TYPE.HEARD_SHOT:
        if (!this.lastRadioContact || msg.time > this.lastRadioContact.time) {
          this.lastRadioContact = { gx: msg.data.gx, gy: msg.data.gy, time: msg.time, conf: 0.42, evidence: 'radio_heard_shot', senderId: msg.sender?.id ?? null };
          this.interest = Math.min(100, this.interest + INTEREST_FACTORS.ALLY_INFO * 0.5);
          this.awareness = Math.min(AWARENESS_MAX, this.awareness + 4);
          this.forceThink();
        }
        break;
      case RADIO_MSG_TYPE.UNDER_FIRE:
        if (Number.isFinite(msg.data?.fromGx) && Number.isFinite(msg.data?.fromGy) &&
            (!this.lastRadioContact || msg.time > this.lastRadioContact.time)) {
          this.lastRadioContact = { gx: msg.data.fromGx, gy: msg.data.fromGy, time: msg.time, conf: 0.78, evidence: 'radio_under_fire', senderId: msg.sender?.id ?? null };
        }
        // Being told that an ally is under fire is actionable even when the
        // ally cannot identify the shooter. Do not invent a contact location.
        this.interest = Math.min(100, this.interest + INTEREST_FACTORS.ALLY_INFO * 1.5);
        this.awareness = Math.min(AWARENESS_MAX, this.awareness + 12);
        this.forceThink();
        break;
      case RADIO_MSG_TYPE.MOVE_ASIDE:
        if (this.tempMoveTarget && now - this.lastMoveRequestTime < 2000) return;
        this.lastMoveRequestTime = now;
        if (msg.data.freePos) {
          this.tempMoveTarget = msg.data.freePos;
          this.tempMoveExpiry = now + 1500;
          this.sendRadioMessage(RADIO_MSG_TYPE.ACKNOWLEDGE, { originalMsgId: msg.id }, msg.sender);
        }
        break;
      case RADIO_MSG_TYPE.ACKNOWLEDGE:
        if (this.pendingMoveRequest && this.pendingMoveRequest.id === msg.data.originalMsgId) {
          this.pendingMoveRequest = null;
        }
        break;
    }
  }

  requestAllyToMove(ally) {
    const now = this.world.clock.now();
    if (this.lastMoveRequestTime && now - this.lastMoveRequestTime < 2000) return;
    this.lastMoveRequestTime = now;
    let freePos = null;
    for (const dir of DIRECTIONS) {
      const nx = ally.gx + dir.dx;
      const ny = ally.gy + dir.dy;
      if (this.world.grid.isWalkable(nx, ny, ally) &&
          !(nx === this.entity.gx && ny === this.entity.gy)) {
        freePos = { gx: nx, gy: ny };
        break;
      }
    }
    if (freePos) {
      this.pendingMoveRequest = { id: Date.now() + '_' + Math.random(), target: ally };
      this.sendRadioMessage(RADIO_MSG_TYPE.MOVE_ASIDE, { freePos }, ally);
    }
  }

  isFriendlyInLine(tx, ty) {
    const cells = this.world.grid.getLineCells(this.entity.gx, this.entity.gy, tx, ty);
    for (let i = 1; i < cells.length - 1; i++) {
      const cell = cells[i];
      for (const ally of this.world.entities.values()) {
        if (ally === this.entity || !ally.isAlive) continue;
        if (this.world.getRelation(this.entity, ally) !== 'friendly') continue;
        if (ally.gx === cell.x && ally.gy === cell.y) return ally;
      }
    }
    return null;
  }

  // Check the full possible shot corridor, including weapon spread and cells
  // beyond the aim point. Projectiles continue along their direction until
  // they hit something or exhaust weapon range; the aim cell is not a hard stop.
  isFriendlyInShotCorridor(tx, ty, weapon = this.entity.getActiveWeapon()) {
    if (!weapon) return null;
    const startX = this.entity.gx + 0.5;
    const startY = this.entity.gy + 0.5;
    const dx = tx + 0.5 - startX;
    const dy = ty + 0.5 - startY;
    const length = Math.hypot(dx, dy);
    if (length <= 0) return null;
    const dirX = dx / length;
    const dirY = dy / length;

    const accuracy = this.entity.calculateAccuracy(weapon);
    const ammo = AMMUNITION_TYPES[weapon.ammoId];
    const pellets = ammo?.pellets || 1;
    const spreadMultiplier = weapon.recoilSpreadMultiplier || 0.5;
    let halfAngle;
    if (pellets > 1) {
      const stateScale = 1 + (1 - accuracy) * 0.5 + this.entity.bloom * 0.25;
      halfAngle = (weapon.pelletSpread || 0.38) * stateScale * 0.5;
    } else {
      const spreadAngle = (1 - accuracy) * 0.35 +
        this.entity.bloom * spreadMultiplier +
        this.entity.recoil * 0.08 * spreadMultiplier;
      halfAngle = spreadAngle * 0.5;
    }
    const bodyRadius = Math.SQRT1_2 + 0.08;
    const maxAlong = weapon.range;

    for (const ally of this.world.entities.values()) {
      if (ally === this.entity || !ally.isAlive) continue;
      if (this.world.getRelation(this.entity, ally) !== 'friendly') continue;
      const relX = ally.gx + 0.5 - startX;
      const relY = ally.gy + 0.5 - startY;
      const along = relX * dirX + relY * dirY;
      if (along <= 0 || along > maxAlong) continue;
      const perpendicular = Math.abs(relX * dirY - relY * dirX);
      const corridorRadius = bodyRadius + Math.tan(halfAngle) * along;
      if (perpendicular <= corridorRadius) return ally;
    }
    return null;
  }

  isFriendlyInBlastRadius(tx, ty, radius, excludeTarget = null) {
    for (const ally of this.world.entities.values()) {
      if (ally === this.entity || ally === excludeTarget || !ally.isAlive) continue;
      if (this.world.getRelation(this.entity, ally) !== 'friendly') continue;
      const dist = Math.max(Math.abs(ally.gx - tx), Math.abs(ally.gy - ty));
      if (dist <= radius) return ally;
    }
    return null;
  }

  isRocketTrajectoryBlocked(targetGx, targetGy) {
    const dx = targetGx - this.entity.gx;
    const dy = targetGy - this.entity.gy;
    const len = Math.hypot(dx, dy);
    if (len < 1) return false;
    const dirX = dx / len;
    const dirY = dy / len;
    const check = Math.min(ROCKET_TRAJECTORY_CHECK_CELLS, Math.floor(len));
    for (let i = 1; i <= check; i++) {
      const gx = Math.floor(this.entity.gx + dirX * i);
      const gy = Math.floor(this.entity.gy + dirY * i);
      const obs = this.world.grid.getObstacleAtCell(gx, gy);
      if (obs && obs.obstacleResistance >= ROCKET_OBSTACLE_THRESHOLD) return true;
    }
    return false;
  }

  isSelfInBlastRadius(targetGx, targetGy, radius) {
    const dist = Math.max(Math.abs(this.entity.gx - targetGx), Math.abs(this.entity.gy - targetGy));
    return dist <= radius;
  }

  onEntityDeath(event, relation) {
    const now = event?.time ?? this.world.clock.now();
    if (relation === 'friendly') {
      this.interest = Math.min(100, this.interest + INTEREST_FACTORS.ALLY_INFO);
      this.awareness = Math.min(AWARENESS_MAX, this.awareness + 12);
      this.logEvent('ally_died', {
        entityId: event.entityId, gx: event.gx, gy: event.gy,
        groupId: event.groupId, killerId: event.source?.id || null, time: now
      });
      if (event.source && this.world.getRelation(this.entity, event.source) === 'hostile') {
        this.logEvent('hostile_witnessed_ally_death', { fromGx: event.source.gx, fromGy: event.source.gy, time: now });
      }
    } else if (relation === 'hostile') {
      this.logEvent('enemy_died', {
        entityId: event.entityId, gx: event.gx, gy: event.gy,
        killerId: event.source?.id || null, time: now
      });
      if (event.entity === this.world.player) {
        this.lastSeenPlayerPos = null;
        this.awareness = Math.min(this.awareness, AWARENESS_ALERT_THRESHOLD - 1);
        this.forceThink();
      }
    }
  }

  onTakeDamage(damage, source) {
    this.interest = Math.min(100, this.interest + INTEREST_FACTORS.TAKING_DAMAGE);
    this.awareness = Math.min(AWARENESS_MAX, this.awareness + 25);
    const sourceRelation = source ? this.world.getRelation(this.entity, source) : 'unknown';
    if (source && sourceRelation !== 'hostile') {
      this.logEvent(sourceRelation === 'friendly' ? 'friendly_fire_taken' : 'self_or_unclassified_damage_taken', {
        fromGx: source.gx,
        fromGy: source.gy,
        damage,
        time: this.world.clock.now()
      });
      return;
    }
    this.logEvent('damage_taken', {
      sourceId: source?.id ?? null,
      damage,
      time: this.world.clock.now()
    });
    // Damage identifies that a hostile threat exists, not its exact current
    // coordinates. The source may be outside LOS or may have moved since the
    // projectile was fired, so do not promote its live position to a sighting.
    this.sendRadioMessage(RADIO_MSG_TYPE.UNDER_FIRE, {});
    if (this.state !== AI_STATE.COMBAT) {
      this.state = AI_STATE.COMBAT;
      this.stateEntryTime = this.world.clock.now();
    }
    this.lostTargetTime = 0;
    this.isAiming = false;
    this.aimStartTime = 0;
    this.forceThink();
  }

  updateInterest(now) {
    const perception = this.getPerception(now);
    const playerVisible = perception.playerVisible;
    const observedPlayer = perception.visiblePlayer;
    const sounds = perception.sounds || (perception.sound?.heard ? [perception.sound] : []);
    let delta = 0;
    let lostSight = false;

    const wasVisible = this.wasPlayerVisible;

    if (playerVisible) {
      delta += INTEREST_FACTORS.VISUAL_CONTACT * 0.5;
      this.lastSeenPlayerPos = { gx: observedPlayer.gx, gy: observedPlayer.gy, time: now, conf: 0.9 };
      this.publishSharedLastKnown({ gx: observedPlayer.gx, gy: observedPlayer.gy, time: now, conf: 0.9 });
      this.lostTargetTime = 0;
      this.searchTargetPos = null;
      if (now - this.lastSentSpottedTime > AI_CONFIG.RADIO_THROTTLE_MS) {
        const lp = this.lastSentPlayerPos;
        if (!lp || lp.gx !== observedPlayer.gx || lp.gy !== observedPlayer.gy) {
          this.sendRadioMessage(RADIO_MSG_TYPE.SPOTTED_PLAYER, {
            gx: observedPlayer.gx, gy: observedPlayer.gy
          });
          this.lastSentSpottedTime = now;
          this.lastSentPlayerPos = { gx: observedPlayer.gx, gy: observedPlayer.gy };
        }
      }
    } else if (wasVisible && !this.lostTargetTime) {
      lostSight = true;
      this.lostTargetTime = now;
    }

    if (sounds.length) {
      delta += Math.min(30, sounds.reduce((sum, sound, index) => sum + sound.interestGain * 0.5 / (1 + index * 0.65), 0));
      const newest = sounds.reduce((best, sound) => !best || sound.time > best.time ? sound : best, null);
      if (newest && (!this.lastHeardSound || newest.time >= this.lastHeardSound.time)) {
        this.lastHeardSound = {
          gx: newest.estGx, gy: newest.estGy, time: newest.time,
          conf: newest.conf, type: newest.type, sourceId: newest.sourceId,
          intensity: newest.intensity, evidence: 'sound'
        };
        if (newest.type === 'gunshot') {
          this.sendRadioMessage(RADIO_MSG_TYPE.HEARD_SHOT, { gx: newest.estGx, gy: newest.estGy });
        }
      }
    }

    if (lostSight) {
      this.isAiming = false;
      this.aimStartTime = 0;
      this.forceThink();
    }

    const decay = this.state === AI_STATE.COMBAT
      ? INTEREST_FACTORS.DECAY_COMBAT
      : (this.state === AI_STATE.ALERT ? INTEREST_FACTORS.DECAY_ALERT : INTEREST_FACTORS.DECAY_PATROL);

    const dt = Math.min(0.5, (now - this.lastInterestDecay) / 1000);
    this.lastInterestDecay = now;
    this.interest = Math.max(0, Math.min(100, this.interest + delta - decay * dt));

    if (now - this.stateEntryTime < AI_CONFIG.MIN_STATE_DURATION) return;

    const oldState = this.state;
    if (this.state === AI_STATE.PATROL && this.interest > INTEREST_THRESHOLDS.PATROL_TO_ALERT) {
      this.state = AI_STATE.ALERT;
      this.stateEntryTime = now;
      this.forceThink();
    } else if (this.state === AI_STATE.ALERT) {
      if (this.interest > INTEREST_THRESHOLDS.ALERT_TO_COMBAT) {
        this.state = AI_STATE.COMBAT;
        this.stateEntryTime = now;
        this.forceThink();
      } else if (this.interest < INTEREST_THRESHOLDS.ALERT_TO_PATROL) {
        this.state = AI_STATE.PATROL;
        this.stateEntryTime = now;
        this.alertPosition = null;
        this.lastSeenPlayerPos = null;
        this.forceThink();
      }
    } else if (this.state === AI_STATE.COMBAT && this.interest < INTEREST_THRESHOLDS.COMBAT_TO_ALERT) {
      this.state = AI_STATE.ALERT;
      this.stateEntryTime = now;
      this.coverPosition = null;
      this.forceThink();
    }
    if (oldState !== this.state) {
      this.sendRadioMessage(RADIO_MSG_TYPE.MOVING_TO, { state: this.state });
    }
  }

  canMoveTo(gx, gy) {
    if (!this.world.grid.isWalkable(gx, gy, this.entity)) return false;
    if (this.world.player && this.world.player.isAlive &&
        this.world.player.gx === gx && this.world.player.gy === gy) return false;
    return true;
  }

  moveTo(gx, gy) {
    const now = this.world.clock.now();
    if (now - this.lastMoveTime < this.getMoveDelay()) return false;
    if (!this.canMoveTo(gx, gy)) return false;

    const dx = Math.sign(gx - this.entity.gx);
    const dy = Math.sign(gy - this.entity.gy);
    this.entity.gx = gx;
    this.entity.gy = gy;
    this.entity.moveDirection = { dx, dy };
    this.entity.faceMovementDirection(this.getMoveDelay());
    this.entity.updateSpriteRotation();
    this.world.soundManager.emitSound(gx, gy, SOUND_LOUDNESS.footstep, 'footstep', this.entity);
    this.lastMoveTime = now;
    return true;
  }

  recordTaskAttempt(result, stage, data = {}) {
    const task = this.goal?.task;
    if (!task || task.terminal) return null;
    const now = this.world.clock.now();
    task.recordAttempt(result, now, { stage, ...data });
    return this.journal.recordTaskAttempt(task.id, stage, result, data, now);
  }

  clearPath() {
    this.currentPath = null;
    this.pathIndex = 0;
    this.pathExpiry = 0;
    this.currentPathTarget = null;
  }

  isSamePathTarget(tx, ty) {
    if (!this.currentPathTarget) return false;
    // Moving targets may drift by one cell while the bot follows a valid route.
    // Larger changes indicate a materially different destination and require replanning.
    return Math.max(
      Math.abs(this.currentPathTarget.gx - tx),
      Math.abs(this.currentPathTarget.gy - ty)
    ) <= 1;
  }

  moveToward(tx, ty) {
    const pathfinder = this.world.pathfinding;
    const now = this.world.clock.now();

    if (this.currentPath && (!this.isSamePathTarget(tx, ty) || this.pathExpiry <= now)) {
      const expired = this.pathExpiry <= now;
      this.logEvent(expired ? 'path_expired' : 'path_retargeted', {
        tx, ty,
        previousTx: this.currentPathTarget?.gx,
        previousTy: this.currentPathTarget?.gy,
        reason: expired ? 'expired' : 'target_changed'
      });
      this.clearPath();
    }

    if (this.currentPath && this.pathIndex < this.currentPath.length) {
      const next = this.currentPath[this.pathIndex];
      if (this.entity.gx === next.gx && this.entity.gy === next.gy) this.pathIndex++;
      if (this.pathIndex < this.currentPath.length) {
        const step = this.currentPath[this.pathIndex];
        if (!this.canMoveTo(step.gx, step.gy)) {
          this.logEvent('path_abandoned', { tx, ty, stepGx: step.gx, stepGy: step.gy, reason: 'step_blocked' });
          this.recordTaskAttempt('failed', 'path', { tx, ty, reason: 'step_blocked' });
          this.clearPath();
        } else {
          this.moveTo(step.gx, step.gy);
          return;
        }
      } else {
        this.clearPath();
      }
    }

    const latestPathAttempt = this.journal.findRecent(null, (entry) =>
      ['path_failed', 'path_abandoned', 'path_planned'].includes(entry.type) &&
      entry.data.tx === tx && entry.data.ty === ty,
      8000
    );
    if (latestPathAttempt && latestPathAttempt.type !== 'path_planned') {
      this.logEvent('decision_blocked', { intent: this.currentIntent, reason: 'recent_path_failure', tx, ty, taskId: this.goal.task?.id || null });
      return;
    }

    const ctx = {
      targetGx: tx,
      targetGy: ty,
      caution: this.personality.caution
    };

    const path = pathfinder.findPath(this.entity.gx, this.entity.gy, tx, ty, this.entity, 30, ctx);
    if (path && path.length > 0) {
      this.currentPath = path;
      this.pathIndex = 0;
      this.pathExpiry = this.computePathExpiry(path.length);
      this.currentPathTarget = { gx: tx, gy: ty };
      this.logEvent('path_planned', { tx, ty, length: path.length });
      this.recordTaskAttempt('planned', 'path', { tx, ty, length: path.length });
      const step = path[0];
      this.moveTo(step.gx, step.gy);
      return;
    }

    this.clearPath();
    const step = pathfinder.stepToward(this.entity.gx, this.entity.gy, tx, ty, this.entity);
    if (step && this.canMoveTo(step.gx, step.gy)) this.moveTo(step.gx, step.gy);
    else {
      this.logEvent('path_failed', { tx, ty, reason: 'no_route' });
      this.recordTaskAttempt('failed', 'path', { tx, ty, reason: 'no_route' });
    }
  }

  moveAwayFrom(tx, ty) {
    const dx = Math.sign(this.entity.gx - tx);
    const dy = Math.sign(this.entity.gy - ty);
    if (dx !== 0 && this.canMoveTo(this.entity.gx + dx, this.entity.gy)) {
      this.moveTo(this.entity.gx + dx, this.entity.gy);
    } else if (dy !== 0 && this.canMoveTo(this.entity.gx, this.entity.gy + dy)) {
      this.moveTo(this.entity.gx, this.entity.gy + dy);
    }
  }

  strafe(now) {
    const intensity = this.personality.aggression + 0.3;
    if (now - this.lastStrafeTime < 1200 / Math.max(0.2, intensity)) return;
    const options = [{ dx: 1, dy: 0 }, { dx: -1, dy: 0 }, { dx: 0, dy: 1 }, { dx: 0, dy: -1 }];
    const dir = options[Math.floor(Math.random() * options.length)];
    if (this.canMoveTo(this.entity.gx + dir.dx, this.entity.gy + dir.dy)) {
      this.moveTo(this.entity.gx + dir.dx, this.entity.gy + dir.dy);
      this.lastStrafeTime = now;
    }
  }

  findSearchPosition(basePosition = null) {
    const base = basePosition || this.getInvestigationContact();
    if (!base) return null;
    const sector = this.world.grid.sector;
    if (!sector) return null;
    const baseGx = base.gx;
    const baseGy = base.gy;
    for (let attempt = 0; attempt < 8; attempt++) {
      const angle = Math.random() * Math.PI * 2;
      const radius = 1 + Math.floor(Math.random() * LOST_TARGET_SEARCH_RADIUS);
      const gx = Math.max(0, Math.min(sector.width - 1, baseGx + Math.round(Math.cos(angle) * radius)));
      const gy = Math.max(0, Math.min(sector.height - 1, baseGy + Math.round(Math.sin(angle) * radius)));
      if (this.canMoveTo(gx, gy)) return { gx, gy };
    }
    return null;
  }

  isBadCover(gx, gy) {
    const ctx = this.readContext();
    for (const f of ctx.recentCoverFailed) {
      if (Math.abs(f.gx - gx) <= 1 && Math.abs(f.gy - gy) <= 1) return true;
    }
    return false;
  }

  getDirectionalCoverValue(gx, gy, threatGx, threatGy) {
    const cells = this.world.grid.getLineCells(gx, gy, threatGx, threatGy);
    const processed = new Set();
    let cover = 0;
    for (let i = 1; i < cells.length - 1; i++) {
      const obs = this.world.grid.getObstacleAtCell(cells[i].x, cells[i].y);
      if (!obs || processed.has(obs.id)) continue;
      processed.add(obs.id);
      cover = Math.min(1, cover + Math.max(0, obs.coverValue || 0));
    }
    return cover;
  }

  getAdjacentCoverValue(gx, gy) {
    let cover = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const obs = this.world.grid.getObstacleAtCell(gx + dx, gy + dy);
        if (obs) cover = Math.max(cover, obs.coverValue || 0);
      }
    }
    return cover;
  }

  findBestCover(threat = null) {
    threat = threat || this.getInvestigationContact(this.world.clock.now());
    if (!threat) return null;

    let best = null;
    let bestScore = -1;
    const R = AI_CONFIG.COVER_SEARCH_RADIUS;
    const gm = this.getGroupManager();
    const now = this.world.clock.now();

    for (let dy = -R; dy <= R; dy++) {
      for (let dx = -R; dx <= R; dx++) {
        const gx = this.entity.gx + dx;
        const gy = this.entity.gy + dy;
        if (!this.world.grid.isWalkable(gx, gy, this.entity)) continue;

        // Cover is the obstacle between a walkable position and the threat,
        // not an obstacle cell that the NPC cannot physically occupy.
        const cover = this.getDirectionalCoverValue(gx, gy, threat.gx, threat.gy);
        if (cover < 0.2) continue;
        if (gm && gm.isReserved({ gx, gy }, this.entity.id, now)) continue;
        if (this.isBadCover(gx, gy)) continue;

        const pathLen = this.findPathLength(gx, gy);
        if (pathLen < 0) continue;

        const lineBlocked = !this.world.losCache.hasLineOfSight(
          this.world.grid, gx, gy, threat.gx, threat.gy, now
        );
        let score = cover / (pathLen + 1);
        if (lineBlocked) score *= 1.5;

        if (score > bestScore) {
          bestScore = score;
          best = { gx, gy };
        }
      }
    }

    if (best && gm) gm.reserve(best, this.entity.id, now);
    return best;
  }

  findFlankPosition(targetGx, targetGy) {
    const sector = this.world.grid.sector;
    if (!sector) return null;

    const dx = targetGx - this.entity.gx;
    const dy = targetGy - this.entity.gy;
    const length = Math.hypot(dx, dy) || 1;
    // Pick a stable side per bot so squad members do not all choose the same
    // perpendicular approach. The side only changes when the target moves far.
    let hash = 0;
    for (const char of String(this.entity.id)) hash = ((hash * 31) + char.charCodeAt(0)) | 0;
    const side = (Math.abs(hash) % 2 === 0) ? 1 : -1;
    const perpX = (-dy / length) * side;
    const perpY = (dx / length) * side;
    const preferred = this.entity.getActiveWeapon()?.preferredDistance || 8;
    const radius = Math.max(4, Math.min(7, Math.round(preferred * 0.65)));
    const gm = this.getGroupManager();
    const now = this.world.clock.now();
    let best = null;
    let bestScore = -Infinity;

    // Search a compact arc on the assigned side of the target. A flank point
    // must be reachable and provide a clear firing lane from that point.
    for (let step = -2; step <= 2; step++) {
      const angleOffset = step * 0.28;
      const cos = Math.cos(angleOffset);
      const sin = Math.sin(angleOffset);
      const vx = perpX * cos - perpY * sin;
      const vy = perpX * sin + perpY * cos;
      const gx = Math.round(targetGx + vx * radius);
      const gy = Math.round(targetGy + vy * radius);
      if (gx < 0 || gy < 0 || gx >= sector.width || gy >= sector.height) continue;
      if (!this.canMoveTo(gx, gy)) continue;
      if (gm && gm.isReserved({ gx, gy }, this.entity.id, now)) continue;
      const pathLen = this.findPathLength(gx, gy);
      if (pathLen < 0 || pathLen > 24) continue;

      const hasLOS = this.world.losCache.hasLineOfSight(
        this.world.grid, gx, gy, targetGx, targetGy, now
      );
      if (!hasLOS) continue;
      const obstacle = this.world.grid.getObstacleAtCell(gx, gy);
      const cover = obstacle?.coverValue || 0;
      const distance = Math.max(Math.abs(gx - targetGx), Math.abs(gy - targetGy));
      const score = 30 - pathLen * 1.4 - Math.abs(distance - radius) * 2 + cover * 5;
      if (score > bestScore) {
        bestScore = score;
        best = { gx, gy };
      }
    }

    if (best && gm) gm.reserve(best, this.entity.id, now);
    return best;
  }

  findBestFiringPos(targetGx, targetGy) {
    if (targetGx === undefined || targetGy === undefined) return null;
    let best = null;
    let bestScore = -1;
    const R = AI_CONFIG.COVER_SEARCH_RADIUS;
    const weapon = this.entity.getActiveWeapon();
    const preferred = weapon ? weapon.preferredDistance : 8;
    const gm = this.getGroupManager();
    const now = this.world.clock.now();
    const ctx = this.readContext();
    const avoid = ctx.recentDamageFrom ? ctx.recentDamageFrom : null;

    for (let dy = -R; dy <= R; dy++) {
      for (let dx = -R; dx <= R; dx++) {
        const gx = this.entity.gx + dx;
        const gy = this.entity.gy + dy;
        if (!this.world.grid.isWalkable(gx, gy, this.entity)) continue;
        const cover = this.getAdjacentCoverValue(gx, gy);
        if (cover < 0.25) continue;
        if (gm && gm.isReserved({ gx, gy }, this.entity.id, now)) continue;
        if (this.isBadCover(gx, gy)) continue;

        const hasLOS = this.world.losCache.hasLineOfSight(
          this.world.grid, gx, gy, targetGx, targetGy, now
        );
        if (!hasLOS) continue;
        const dist = Math.max(Math.abs(gx - targetGx), Math.abs(gy - targetGy));
        const distScore = Math.max(0, 1 - Math.abs(dist - preferred) / Math.max(1, preferred));

        const pathLen = this.findPathLength(gx, gy);
        if (pathLen < 0) continue;

        let score = cover * distScore / (pathLen + 1);
        if (avoid && Math.abs(gx - avoid.fromGx) <= 2 && Math.abs(gy - avoid.fromGy) <= 2) {
          score *= 0.5;
        }

        if (score > bestScore) {
          bestScore = score;
          best = { gx, gy };
        }
      }
    }

    if (best && gm) gm.reserve(best, this.entity.id, now);
    return best;
  }

  findPathLength(tx, ty) {
    const path = this.world.pathfinding.findPath(this.entity.gx, this.entity.gy, tx, ty, this.entity, 20);
    return path ? path.length : -1;
  }

  tryUseMedkit(now) {
    if (now - this.lastMedkitTime < 3000) return false;
    if (this.entity.hp >= this.entity.maxHp * BOT_MEDKIT_THRESHOLD) return false;

    const belt = this.entity.inventory.belt;
    let idx = -1;
    for (let i = 0; i < belt.length; i++) {
      if (belt[i] && belt[i].id === 'medkit') { idx = i; break; }
    }
    if (idx === -1) return false;

    const item = this.entity.inventory.useBelt(idx);
    if (!item) return false;
    const def = CONSUMABLE_ITEMS[item.id];
    if (!def) return false;

    this.entity.hp = Math.min(this.entity.maxHp, this.entity.hp + def.healAmount);
    this.lastMedkitTime = now;
    return true;
  }

  tryThrowGrenade(now) {
    if (now - this.lastGrenadeTime < BOT_GRENADE_COOLDOWN_MS) return false;

    const player = this.world.player;
    if (!player || !player.isAlive) return false;

    const distance = this.entity.getDistanceTo(player.gx, player.gy, 'euclidean');
    if (distance < 2 || distance > BOT_GRENADE_RANGE + 2) return false;

    const hpPercent = this.entity.hp / this.entity.maxHp;
    const suppression = this.entity.suppression;
    const retreating = hpPercent < 0.5 || suppression > 0.6;

    const belt = this.entity.inventory.belt;
    let smokeIdx = -1;
    let fragIdx = -1;
    for (let i = 0; i < belt.length; i++) {
      if (!belt[i]) continue;
      if (belt[i].id === 'grenade_smoke' && smokeIdx === -1) smokeIdx = i;
      if (belt[i].id === 'grenade_frag' && fragIdx === -1) fragIdx = i;
    }

    const FRAG_EXPLOSION_RADIUS = 2;
    const FF_BUFFER = AI_CONFIG.GRENADE_FF_BUFFER_CELLS || 1;
    const fragFFRadius = FRAG_EXPLOSION_RADIUS + FF_BUFFER;

    if (retreating && smokeIdx !== -1) {
      const tx = Math.round(this.entity.gx + (player.gx - this.entity.gx) * 0.4);
      const ty = Math.round(this.entity.gy + (player.gy - this.entity.gy) * 0.4);

      // Smoke не наносит урон, но проверим, что не накрываем союзника дымом
      const allyInSmoke = this.isFriendlyInBlastRadius(tx, ty, 1);

      if (!allyInSmoke) {
        const ok = this.entity.throwGrenade(tx, ty, 'grenade_smoke');
        if (ok) { this.lastGrenadeTime = now; return true; }
      }
    }

    if (!retreating && fragIdx !== -1 && distance <= BOT_GRENADE_RANGE) {
      // Строгая проверка FF: радиус взрыва + буфер
      if (this.isSelfInBlastRadius(player.gx, player.gy, fragFFRadius)) return false;
      const ally = this.isFriendlyInBlastRadius(player.gx, player.gy, fragFFRadius, player);
      if (ally) return false;
      const ok = this.entity.throwGrenade(player.gx, player.gy, 'grenade_frag');
      if (ok) { this.lastGrenadeTime = now; return true; }
    }

    return false;
  }

  shootAtPlayer(now) {
    if (now < this.holdFireUntil) return;

    const weapon = this.entity.getActiveWeapon();
    if (!weapon) return;
    const player = this.world.player;
    if (!player || !player.isAlive) return;
    if (player.invulnerableUntil && now < player.invulnerableUntil) return;
    if (this.lastBurstEndTime && now - this.lastBurstEndTime < AI_CONFIG.BURST_COOLDOWN) return;
    if (now - this.lastShotTime < weapon.fireRate) return;

    const distance = this.entity.getDistanceTo(player.gx, player.gy, 'euclidean');
    if (distance > weapon.range) return;
    if (this.getPerception(now).detectionChance < SHOOTING_THRESHOLD) return;

    const friendly = this.isFriendlyInShotCorridor(player.gx, player.gy, weapon);
    if (friendly) {
      this.requestAllyToMove(friendly);
      this.holdFireUntil = now + AI_CONFIG.INTENT_HOLD_FIRE_AFTER_ALLY_MS;
      return;
    }

    if (weapon.ammoId === 'rocket') {
      const rocketFFRadius = 3;
      if (this.isSelfInBlastRadius(player.gx, player.gy, rocketFFRadius)) return;
      const near = this.isFriendlyInBlastRadius(player.gx, player.gy, rocketFFRadius);
      if (near) return;
      if (this.isRocketTrajectoryBlocked(player.gx, player.gy)) return;
    }

    if (!this.hasLineOfSightTo(player.gx, player.gy)) return;

    let resistance = 0;
    const processed = new Set();
    const cells = this.world.grid.getLineCells(this.entity.gx, this.entity.gy, player.gx, player.gy);
    for (const cell of cells) {
      const obs = this.world.grid.getObstacleAtCell(cell.x, cell.y);
      if (obs && !processed.has(obs.id)) {
        processed.add(obs.id);
        resistance += obs.obstacleResistance;
        if (resistance >= 1.0) return;
      }
    }

    const lead = this.getLeadTarget(player);
    const targetGx = lead ? lead.gx : player.gx;
    const targetGy = lead ? lead.gy : player.gy;

    // The lead point can differ from the observed player cell. Check both
    // trajectories before firing so an ally is not ignored on the actual shot line.
    const friendlyOnLead = this.isFriendlyInShotCorridor(targetGx, targetGy, weapon);
    if (friendlyOnLead) {
      this.requestAllyToMove(friendlyOnLead);
      this.holdFireUntil = now + AI_CONFIG.INTENT_HOLD_FIRE_AFTER_ALLY_MS;
      return;
    }

    const gm = this.getGroupManager();
    if (gm && !gm.canShoot(this.entity, targetGx, targetGy, now)) return;

    const originGx = this.entity.gx;
    const originGy = this.entity.gy;
    const weaponId = this.entity.currentWeaponId;
    const shouldContinueBurst = ({ targetGx: tx, targetGy: ty, now: shotTime }) =>
      this.canContinueBurst(tx, ty, weaponId, originGx, originGy, shotTime);

    if (!this.entity.shoot(targetGx, targetGy, { shouldContinueBurst })) return;
    this.lastShotTime = now;
    this.logEvent('shot_fired', { fromGx: this.entity.gx, fromGy: this.entity.gy, tx: targetGx, ty: targetGy });
  }

  canContinueBurst(targetGx, targetGy, weaponId, originGx, originGy, now) {
    const entity = this.entity;
    if (!entity.isAlive || entity.isReloading || entity.currentWeaponId !== weaponId) return false;
    if (entity.gx !== originGx || entity.gy !== originGy) return false;
    if (now < this.holdFireUntil) return false;
    const weapon = entity.getActiveWeapon();
    if (!weapon || entity.getDistanceTo(targetGx, targetGy, 'euclidean') > weapon.range) return false;
    if (!this.world.losCache.hasLineOfSight(
      this.world.grid, entity.gx, entity.gy, targetGx, targetGy, now
    )) return false;

    const friendly = this.isFriendlyInShotCorridor(targetGx, targetGy, weapon);
    if (friendly) {
      this.requestAllyToMove(friendly);
      this.holdFireUntil = now + AI_CONFIG.INTENT_HOLD_FIRE_AFTER_ALLY_MS;
      return false;
    }

    const groupManager = this.getGroupManager();
    if (groupManager && !groupManager.canShoot(entity, targetGx, targetGy, now)) return false;
    return true;
  }

  trySuppressiveFire(now, situation = null) {
    if (!situation || !this.isSuppressiveFireJustified(now, situation)) return false;
    if (now - this.lastSuppressiveFireTime < SUPPRESSIVE_FIRE_COOLDOWN_MS) return false;
    if (!this.lastSeenPlayerPos) return false;
    if (now - this.lastSeenPlayerPos.time > 2000) return false;

    const weapon = this.entity.getActiveWeapon();
    if (!weapon) return false;
    if (!['pkm', 'ak47'].includes(weapon.id)) return false;
    if (this.entity.currentAmmo < weapon.magazineSize * 0.3) return false;
    if (this.entity.suppression > 0.5) return false;
    if (this.entity.isReloading) return false;
    if (now - this.lastShotTime < weapon.fireRate) return false;

    const targetGx = this.lastSeenPlayerPos.gx;
    const targetGy = this.lastSeenPlayerPos.gy;
    this.entity.smoothFaceTarget(targetGx, targetGy, now);
    this.entity.updateSpriteRotation();

    const dx = targetGx - this.entity.gx;
    const dy = targetGy - this.entity.gy;
    const targetAngle = Math.atan2(dy, dx);
    let angleDiff = targetAngle - this.entity.facingAngle;
    angleDiff = Math.abs(Math.atan2(Math.sin(angleDiff), Math.cos(angleDiff)));
    if (angleDiff >= 0.25) {
      this.suppressiveAimStartTime = 0;
      return false;
    }

    if (!this.suppressiveAimStartTime || this.entity.lastMoveOrTurn > this.suppressiveAimStartTime) {
      this.suppressiveAimStartTime = now;
      return false;
    }
    if (now - this.suppressiveAimStartTime < 350) return false;

    const offsetX = Math.round((Math.random() - 0.5) * SUPPRESSIVE_FIRE_SPREAD * 4);
    const offsetY = Math.round((Math.random() - 0.5) * SUPPRESSIVE_FIRE_SPREAD * 4);
    const shotGx = targetGx + offsetX;
    const shotGy = targetGy + offsetY;
    if (this.isFriendlyInShotCorridor(shotGx, shotGy, weapon)) return false;
    const groupManager = this.getGroupManager();
    if (groupManager && !groupManager.canShoot(this.entity, shotGx, shotGy, now)) return false;

    const originGx = this.entity.gx;
    const originGy = this.entity.gy;
    const weaponId = this.entity.currentWeaponId;
    const shouldContinueBurst = ({ targetGx: tx, targetGy: ty, now: shotTime }) =>
      this.canContinueBurst(tx, ty, weaponId, originGx, originGy, shotTime);
    if (!this.entity.shoot(shotGx, shotGy, { shouldContinueBurst })) return false;

    this.lastSuppressiveFireTime = now;
    this.lastShotTime = now;
    this.suppressiveAimStartTime = 0;
    this.publishAllyAction(GROUP_ACTION_TYPE.SUPPRESSING, { gx: this.entity.gx, gy: this.entity.gy, targetGx, targetGy, weaponId: weapon.id });
    return true;
  }

  findBestPOI() {
    const sectorId = this.world.currentSectorId;
    const pois = this.world.poiManager.getActiveForSector(sectorId);
    if (pois.length === 0) return null;
    let best = null;
    let bestScore = -Infinity;
    for (const poi of pois) {
      if (poi.type === POI_TYPE.LOOT) {
        const dist = this.entity.getDistanceTo(poi.gx, poi.gy, 'chebyshev');
        const score = 50 / (dist + 1) * (1 + this.personality.discipline * 0.2);
        if (score > bestScore) { bestScore = score; best = poi; }
      } else if (poi.type === POI_TYPE.ALERT) {
        const dist = this.entity.getDistanceTo(poi.gx, poi.gy, 'chebyshev');
        const score = 70 / (dist + 1) * (1 + this.personality.aggression);
        if (score > bestScore) { bestScore = score; best = poi; }
      }
    }
    return best;
  }

  update(now) {
    if (now - this.lastThinkTime < this.getThinkInterval()) return;
    this.lastThinkTime = now;

    this.capturePerception(now);
    this.updateInterest(now);
    this.updateAwareness(now);

    const situation = this.assessSituation(now);

    const isLowHealth = situation.hpPercent < 0.2;
    const enteredLowHealth = isLowHealth && !this.wasLowHealth;

    const enteringCombat = this.state === AI_STATE.COMBAT && !this.wasInCombat;
    const leavingCombat = this.wasInCombat && this.state !== AI_STATE.COMBAT;
    const criticalChange =
      enteringCombat ||
      enteredLowHealth ||
      (situation.playerVisible && !this.wasPlayerVisible);

    if (enteringCombat) {
      this.goal.suspend('combat', now);
      this.logEvent('task_suspended', { taskId: this.goal.suspended?.task?.id, reason: 'combat' });
      this.lastCombatPosition = { gx: this.entity.gx, gy: this.entity.gy, sectorId: this.world.currentSectorId };
    } else if (leavingCombat) {
      const pos = this.lastCombatPosition || { gx: this.entity.gx, gy: this.entity.gy, sectorId: this.world.currentSectorId };
      const hpRatio = this.entity.hp / Math.max(1, this.entity.maxHp);
      const activeWeapon = this.entity.getActiveWeapon?.() || null;
      const combatEvents = this.journal.recent(null, 20000);
      const damageEvents = combatEvents.filter((e) => e.type === 'damage_taken').length;
      const shotEvents = combatEvents.filter((e) => e.type === 'shot_fired').length;
      this.combatImprint.record({
        ...pos,
        severity: hpRatio < 0.4 || damageEvents >= 3 ? 'high' : (damageEvents > 0 || shotEvents >= 3 ? 'moderate' : 'low'),
        hpRatio,
        weaponId: activeWeapon?.id || this.entity.currentWeaponId || null,
        ammoRemaining: Number.isFinite(this.entity.currentAmmo) ? this.entity.currentAmmo : null,
        damageEvents,
        shotsFired: shotEvents,
        interruptedGoal: this.goal.suspended?.goal?.type || this.goal.active?.type || null,
        returnToGoal: !!this.goal.suspended
      }, now);
      this.lastCombatPosition = null;
      const resumed = this.goal.resume(now);
      if (resumed) this.logEvent('task_resumed', { taskId: this.goal.task?.id, reason: 'combat_ended' });
    }
    if (this.state === AI_STATE.COMBAT) this.lastCombatPosition = { gx: this.entity.gx, gy: this.entity.gy, sectorId: this.world.currentSectorId };

    this.syncPersistentGoal(situation, now);
    this.syncGroupTask(situation, now);

    this.wasInCombat = this.state === AI_STATE.COMBAT;
    this.wasPlayerVisible = situation.playerVisible;
    this.wasLowHealth = isLowHealth;

    const newIntent = this.chooseIntent(situation, now);
    if (criticalChange) {
      this.forceIntent(newIntent, now);
    } else {
      this.setIntent(newIntent, now);
    }

    this.executeIntent(now, situation);
  }

  executeIntent(now, situation) {
    if (this.currentIntent === INTENT.FALL_BACK && this.groupTask && this.groupTask.status === TASK_STATE.ACTIVE) {
      this.groupTask.suspend('urgent_survival', now);
    }
    if (this.currentIntent !== INTENT.FALL_BACK && this.groupTask &&
        this.groupTask.status === TASK_STATE.ACTIVE && situation.awarenessState === 'combat') {
      if (this.executeGroupTask(now, situation)) return;
    }
    if (this.currentIntent === INTENT.FALL_BACK) {
      this.executeFallBack(now, situation);
    } else if (this.currentIntent === INTENT.PUSH) {
      this.executePush(now, situation);
    } else if (this.currentIntent === INTENT.HOLD) {
      this.executeHold(now, situation);
    } else if (this.currentIntent === INTENT.SEARCH) {
      this.executeSearch(now, situation);
    } else {
      this.executePatrol(now, situation);
    }
  }

  executeFallBack(now, situation) {
    this.publishAllyAction(GROUP_ACTION_TYPE.FALLING_BACK, { gx: this.entity.gx, gy: this.entity.gy });
    this.tryUseMedkit(now);
    if (this.coverPosition && this.isCoverInvalid()) {
      this.logEvent('cover_failed', { gx: this.coverPosition.gx, gy: this.coverPosition.gy, reason: 'cover_invalid' });
      this.coverPosition = null;
    }
    if (!this.coverPosition) {
      this.coverPosition = this.findBestCover();
    }
    if (this.coverPosition) {
      const d = this.entity.getDistanceTo(this.coverPosition.gx, this.coverPosition.gy, 'chebyshev');
      if (d > 1) {
        this.moveToward(this.coverPosition.gx, this.coverPosition.gy);
      } else if (situation.playerVisible && situation.playerAlive) {
        this.entity.smoothFaceTarget(this.world.player.gx, this.world.player.gy, now);
        this.entity.updateSpriteRotation();
        this.tryShoot(now, situation);
      }
      return;
    }
    const knownThreat = this.getInvestigationContact(now);
    if (knownThreat) this.moveAwayFrom(knownThreat.gx, knownThreat.gy);
  }

  executeFlankTask(now, situation) {
    const player = this.world.player;
    if (!player || !player.isAlive) {
      return;
    }

    const targetAnchor = { gx: player.gx, gy: player.gy };
    const anchorChanged = !this.flankTargetAnchor ||
      Math.max(Math.abs(targetAnchor.gx - this.flankTargetAnchor.gx), Math.abs(targetAnchor.gy - this.flankTargetAnchor.gy)) >= 3;
    const positionInvalid = this.flankPosition && !this.canMoveTo(this.flankPosition.gx, this.flankPosition.gy);
    const retryDue = !this.flankPosition && now >= (this.flankRetryAfter || 0);
    if (anchorChanged || positionInvalid || retryDue) {
      this.flankPosition = this.findFlankPosition(player.gx, player.gy);
      this.flankTargetAnchor = targetAnchor;
      this.flankRetryAfter = this.flankPosition ? 0 : now + 2000;
    }

    if (!this.flankPosition) {
      this.publishAllyAction(GROUP_ACTION_TYPE.HOLDING, { gx: this.entity.gx, gy: this.entity.gy });
      if (situation.playerVisible) {
        this.entity.smoothFaceTarget(player.gx, player.gy, now);
        this.entity.updateSpriteRotation();
        this.tryShoot(now, situation);
      }
      this.logEvent('flank_position_failed', { targetGx: player.gx, targetGy: player.gy });
      return;
    }

    const flankDistance = this.entity.getDistanceTo(this.flankPosition.gx, this.flankPosition.gy, 'chebyshev');
    if (flankDistance > 1) {
      const before = { gx: this.entity.gx, gy: this.entity.gy };
      this.moveToward(this.flankPosition.gx, this.flankPosition.gy);
      if (this.entity.gx !== before.gx || this.entity.gy !== before.gy) {
        this.publishAllyAction(GROUP_ACTION_TYPE.MOVING_FLANK, { gx: this.entity.gx, gy: this.entity.gy, targetGx: this.flankPosition.gx, targetGy: this.flankPosition.gy });
      }
      return;
    }

    // Arrival completes the movement stage, not the flank task. Hold the
    // position and engage from it until the target relocates or the position fails.
    this.publishAllyAction(GROUP_ACTION_TYPE.HOLDING, this.flankPosition);
    if (situation.playerVisible) {
      this.entity.smoothFaceTarget(player.gx, player.gy, now);
      this.entity.updateSpriteRotation();
      this.tryShoot(now, situation);
      if (this.tryThrowGrenade(now)) return;
    } else if (situation.lastSeenFresh) {
      const last = this.lastSeenPlayerPos;
      if (last) {
        this.entity.faceTarget(last.gx, last.gy);
        this.entity.updateSpriteRotation();
      }
    }
  }

  executePush(now, situation) {
    this.tryUseMedkit(now);
    if (!situation.playerAlive) {
      this.executeSearch(now, situation);
      return;
    }

    const player = this.world.player;
    if (!situation.playerVisible) {
      if (situation.investigationFresh) this.executeSearch(now, situation);
      else this.executePatrol(now, situation);
      return;
    }

    if (situation.role === GROUP_ROLE.FLANK) {
      this.executeFlankTask(now, situation);
      return;
    }
    this.flankPosition = null;
    this.flankTargetAnchor = null;
    this.flankRetryAfter = 0;

    if (this.tryThrowGrenade(now)) return;

    if (situation.playerVisible) {
      this.entity.smoothFaceTarget(player.gx, player.gy, now);
      this.entity.updateSpriteRotation();
      this.tryShoot(now, situation);
    }

    if (situation.distance > situation.preferred) {
      if (!this.firingPosition || this.isFiringPosInvalid(player.gx, player.gy)) {
        this.firingPosition = this.findBestFiringPos(player.gx, player.gy);
      }
      if (this.firingPosition) {
        const d = this.entity.getDistanceTo(this.firingPosition.gx, this.firingPosition.gy, 'chebyshev');
        if (d > 1) {
          this.moveToward(this.firingPosition.gx, this.firingPosition.gy);
          return;
        }
      }
      this.moveToward(player.gx, player.gy);
    } else {
      this.executeHold(now, situation);
    }
  }

  executeHold(now, situation) {
    this.tryUseMedkit(now);

    const player = this.world.player;
    const role = situation.role;
    const ctx = situation.context;

    if (role === GROUP_ROLE.FLANK && situation.playerAlive && this.currentIntent !== INTENT.FALL_BACK) {
      if (situation.playerVisible) this.executeFlankTask(now, situation);
      else if (situation.investigationFresh) this.executeSearch(now, situation);
      return;
    }

    if (situation.playerVisible && player) {
      this.entity.smoothFaceTarget(player.gx, player.gy, now);
      this.entity.updateSpriteRotation();
      this.tryShoot(now, situation);
      if (this.tryThrowGrenade(now)) return;
      if (role !== GROUP_ROLE.ANCHOR && now - this.lastStrafeTime > 1500 && Math.random() < this.personality.aggression) {
        this.strafe(now);
      }
      return;
    }

    if (situation.lastSeenFresh) {
      if (this.lastSeenPlayerPos) {
        this.entity.faceTarget(this.lastSeenPlayerPos.gx, this.lastSeenPlayerPos.gy);
        this.entity.updateSpriteRotation();
      }
    }
  }

  executeSearch(now, situation) {
    this.tryUseMedkit(now);
    const goal = this.goal?.active;
    const goalTarget = goal?.type === 'investigate' && goal.sectorId === this.world.currentSectorId
      ? { gx: goal.targetGx, gy: goal.targetGy }
      : null;
    const investigation = situation.investigationFresh
      ? (goalTarget || situation.investigationPosition)
      : null;
    if (!investigation) {
      this.executePatrol(now, situation);
      return;
    }

    // A combat interruption suspends the persistent goal (active becomes
    // null) while tactical SEARCH may still run from fresh last-known data.
    // Keep that transient search separate: it must not read or mutate the
    // suspended task's stage/phase.
    if (goal?.type !== 'investigate') {
      const distance = this.entity.getDistanceTo(investigation.gx, investigation.gy, 'chebyshev');
      if (distance > 1.5) {
        this.moveToward(investigation.gx, investigation.gy);
      } else {
        this.entity.faceTarget(investigation.gx, investigation.gy);
        this.entity.updateSpriteRotation();
      }
      return;
    }

    if (!this.searchPhase) {
      const savedStage = this.goal.task?.stage || goal.stage;
      this.searchPhase = savedStage === 'listen' || !savedStage ? 'listen' : 'investigate';
      this.searchPhaseStart = now;
    }
    if (this.searchPhase === 'listen') this.setPersistentGoalStage('listen', now);
    else if (goal.stage !== 'sweep') this.setPersistentGoalStage('approach', now);

    const phaseElapsed = now - this.searchPhaseStart;

    if (this.searchPhase === 'listen') {
      const listenDur = AI_CONFIG.LISTEN_DURATION_MIN_MS + Math.random() * (AI_CONFIG.LISTEN_DURATION_MAX_MS - AI_CONFIG.LISTEN_DURATION_MIN_MS);
      this.entity.faceTarget(investigation.gx, investigation.gy);
      this.entity.updateSpriteRotation();
      if (phaseElapsed >= listenDur) {
        this.searchPhase = 'investigate';
        this.searchPhaseStart = now;
        const invMin = AI_CONFIG.INVESTIGATE_DURATION_MIN_MS;
        const invMax = AI_CONFIG.INVESTIGATE_DURATION_MAX_MS;
        this.intentExpiry = Math.max(this.intentExpiry, now + invMin + Math.random() * (invMax - invMin));
      }
      return;
    }

    const d = this.entity.getDistanceTo(investigation.gx, investigation.gy, 'chebyshev');
    const taskId = this.goal.task?.id;
    const taskAttempts = taskId ? this.journal.recentTaskAttempts(taskId, 12000, now)
      .filter((entry) => entry.data?.stage === 'path')
      .sort((a, b) => a.time - b.time || a.sequence - b.sequence) : [];
    const latestByTarget = new Map();
    for (const entry of taskAttempts) {
      latestByTarget.set(`${entry.data.tx},${entry.data.ty}`, entry.data);
    }
    const failedTargets = new Set(Array.from(latestByTarget.entries())
      .filter(([, attempt]) => attempt.result === 'failed')
      .map(([target]) => target));
    const failedInvestigationRoute = failedTargets.has(`${investigation.gx},${investigation.gy}`);

    const atSearchTarget = this.searchTargetPos &&
      this.entity.getDistanceTo(this.searchTargetPos.gx, this.searchTargetPos.gy, 'chebyshev') <= 1;

    if (d > 1.5 && failedInvestigationRoute && !(goal.stage === 'sweep' && atSearchTarget)) {
      // The journal remembers failed destinations for this task. Select a
      // different search point rather than retrying a known blocked route.
      const currentAlternativeFailed = this.searchTargetPos &&
        failedTargets.has(`${this.searchTargetPos.gx},${this.searchTargetPos.gy}`);
      if (!this.searchTargetPos || currentAlternativeFailed ||
          (this.searchTargetPos.gx === investigation.gx && this.searchTargetPos.gy === investigation.gy)) {
        this.searchTargetPos = null;
        for (let attempt = 0; attempt < 8; attempt++) {
          const candidate = this.findSearchPosition(investigation);
          if (!candidate || (candidate.gx === investigation.gx && candidate.gy === investigation.gy)) continue;
          if (failedTargets.has(`${candidate.gx},${candidate.gy}`)) continue;
          this.searchTargetPos = candidate;
          this.recordTaskAttempt('rerouted', 'investigation_route', {
            fromGx: investigation.gx, fromGy: investigation.gy,
            toGx: candidate.gx, toGy: candidate.gy
          });
          break;
        }
      }
      if (this.searchTargetPos) {
        const alternativeDistance = this.entity.getDistanceTo(this.searchTargetPos.gx, this.searchTargetPos.gy, 'chebyshev');
        if (alternativeDistance > 1) this.moveToward(this.searchTargetPos.gx, this.searchTargetPos.gy);
        else this.setPersistentGoalStage('sweep', now);
      }
    } else if (d > 1.5 && goal.stage !== 'sweep') {
      this.moveToward(investigation.gx, investigation.gy);
    } else {
      this.setPersistentGoalStage('sweep', now);
      if (!this.searchTargetPos) this.searchTargetPos = this.findSearchPosition(investigation);
      if (this.searchTargetPos) {
        const sd = this.entity.getDistanceTo(this.searchTargetPos.gx, this.searchTargetPos.gy, 'chebyshev');
        if (sd > 1) this.moveToward(this.searchTargetPos.gx, this.searchTargetPos.gy);
        else this.searchTargetPos = this.findSearchPosition(investigation);
      }
    }
  }

  executePatrol(now, situation) {
    if (this.tempMoveTarget && now < this.tempMoveExpiry) {
      const dist = this.entity.getDistanceTo(this.tempMoveTarget.gx, this.tempMoveTarget.gy, 'chebyshev');
      if (dist > 1) { this.moveToward(this.tempMoveTarget.gx, this.tempMoveTarget.gy); return; }
      this.tempMoveTarget = null;
    }

    this.tryUseMedkit(now);

    const poi = this.findBestPOI();
    if (poi) {
      const dist = this.entity.getDistanceTo(poi.gx, poi.gy, 'chebyshev');
      if (dist > 1) { this.moveToward(poi.gx, poi.gy); return; }
      if (poi.type === POI_TYPE.LOOT) {
        this.world.collectPOILoot(poi, this.entity);
      } else if (poi.type === POI_TYPE.ALERT) {
        this.world.poiManager.expire(poi);
      }
      return;
    }

    if (this.patrolRoute.length === 0) { this.generatePatrolRoute(); return; }
    let target = this.patrolRoute[this.patrolIndex];
    if (!target) { this.patrolIndex = 0; return; }
    if (this.combatImprint.shouldAvoid(target.gx, target.gy, now, 3, this.world.currentSectorId)) {
      for (let offset = 1; offset < this.patrolRoute.length; offset++) {
        const candidateIndex = (this.patrolIndex + offset) % this.patrolRoute.length;
        const candidate = this.patrolRoute[candidateIndex];
        if (!this.combatImprint.shouldAvoid(candidate.gx, candidate.gy, now, 3, this.world.currentSectorId)) {
          this.patrolIndex = candidateIndex;
          target = candidate;
          break;
        }
      }
    }
    const dist = this.entity.getDistanceTo(target.gx, target.gy, 'chebyshev');
    if (dist <= 1) {
      if (now > this.patrolPauseUntil) {
        this.patrolPauseUntil = now + AI_CONFIG.PATROL_PAUSE_MIN
          + Math.random() * (AI_CONFIG.PATROL_PAUSE_MAX - AI_CONFIG.PATROL_PAUSE_MIN);
        this.patrolIndex = (this.patrolIndex + 1) % this.patrolRoute.length;
      }
      return;
    }
    this.moveToward(target.gx, target.gy);
  }

  isCoverInvalid() {
    if (!this.coverPosition) return true;
    if (!this.world.grid.isWalkable(this.coverPosition.gx, this.coverPosition.gy, this.entity)) return true;
    const threat = this.getInvestigationContact(this.world.clock.now());
    // Losing contact does not make an otherwise valid physical cover disappear.
    if (!threat) return false;
    return this.getDirectionalCoverValue(
      this.coverPosition.gx, this.coverPosition.gy, threat.gx, threat.gy
    ) < 0.2;
  }

  isFiringPosInvalid(targetGx, targetGy) {
    if (!this.firingPosition) return true;
    if (!this.world.grid.isWalkable(this.firingPosition.gx, this.firingPosition.gy, this.entity)) return true;
    if (this.getAdjacentCoverValue(this.firingPosition.gx, this.firingPosition.gy) < 0.25) return true;
    if (!this.world.losCache.hasLineOfSight(
      this.world.grid, this.firingPosition.gx, this.firingPosition.gy, targetGx, targetGy, this.world.clock.now()
    )) return true;
    return false;
  }

  tryShoot(now, situation) {
    const player = this.world.player;
    if (!player) return;
    const dx = player.gx - this.entity.gx;
    const dy = player.gy - this.entity.gy;
    const angle = Math.atan2(dy, dx);
    let angleDiff = Math.abs(angle - this.entity.facingAngle);
    angleDiff = Math.min(angleDiff, Math.PI * 2 - angleDiff);

    if (angleDiff < 0.2) {
      // Any movement or meaningful turn after aiming began invalidates that
      // aim period. Do not let the timer mature while the bot is repositioning.
      if (!this.isAiming || this.entity.lastMoveOrTurn > this.aimStartTime) {
        this.isAiming = true;
        this.aimStartTime = now;
      }
      if (now - this.aimStartTime >= this.getAimDelay()) {
        this.shootAtPlayer(now);
        this.isAiming = false;
      }
    } else {
      this.isAiming = false;
    }
  }
}