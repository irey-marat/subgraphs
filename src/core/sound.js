// src/core/sound.js

import { SOUND_MAX_AGE, SOUND_MAX_RANGE } from './constants.js';

export class SoundManager {
  constructor(world) {
    this.world = world;
    this.soundEvents = [];
    this.nextSoundId = 1;
  }

  emitSound(gx, gy, loudness, type, source) {
    const event = {
      id: this.nextSoundId++,
      gx, gy, loudness, type, source,
      sourceId: source?.id ?? null,
      time: this.world.clock.now()
    };
    this.soundEvents.push(event);
    return event.id;
  }

  getSoundsAt(targetGx, targetGy, now, { excludeSource = null, excludeIds = null } = {}) {
    this.soundEvents = this.soundEvents.filter((s) => now - s.time < SOUND_MAX_AGE);
    const heard = [];

    for (const sound of this.soundEvents) {
      if (sound.source === excludeSource ||
          (excludeSource?.id != null && sound.sourceId === excludeSource.id)) continue;
      if (excludeIds?.has(sound.id)) continue;

      const dx = sound.gx - targetGx;
      const dy = sound.gy - targetGy;
      const distance = Math.hypot(dx, dy);
      if (distance > SOUND_MAX_RANGE) continue;

      let heardLoudness = sound.loudness * (1 - distance / SOUND_MAX_RANGE);
      const attenuation = this.world.grid.getSoundAttenuation(sound.gx, sound.gy, targetGx, targetGy);
      heardLoudness *= attenuation;
      if (heardLoudness <= 0.05) continue;

      heard.push({
        id: sound.id,
        gx: sound.gx,
        gy: sound.gy,
        loudness: sound.loudness,
        heardLoudness,
        type: sound.type,
        source: sound.source,
        sourceId: sound.sourceId,
        time: sound.time
      });
    }

    // Stronger events are evaluated first, with newer events breaking ties.
    heard.sort((a, b) => b.heardLoudness - a.heardLoudness || b.time - a.time);
    return heard;
  }

  getSoundAt(targetGx, targetGy, now, options = {}) {
    return this.getSoundsAt(targetGx, targetGy, now, options)[0] || null;
  }

  getActiveSounds(now = this.world.clock.now()) {
    this.soundEvents = this.soundEvents.filter((s) => now - s.time < 500);
    return this.soundEvents.slice();
  }

  clear() {
    this.soundEvents = [];
  }
}