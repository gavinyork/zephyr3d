/**
 * What happens when a concurrency group is full and another of its sounds is asked to play:
 *
 * - `preventNew`: the new sound does not play.
 * - `stopOldest`: the sound playing longest stops.
 * - `stopFarthestThenPreventNew`: the sound farthest from the listener stops, if one is farther
 *   than the new sound; otherwise the new sound does not play.
 * - `stopFarthestThenOldest`: the farthest sound stops; among sounds as far as the farthest, the
 *   oldest. The new sound does not play if all are nearer than it.
 * - `stopLowestPriority`: the least important sound stops, the oldest among equals; that may be
 *   the new sound.
 * - `stopLowestPriorityThenPreventNew`: the least important sound stops; among equals the new
 *   sound does not play.
 * - `stopQuietest`: the quietest sound stops, the newest among equally quiet ones.
 *
 * @public
 */
export type ConcurrencyRule =
  | 'preventNew'
  | 'stopOldest'
  | 'stopFarthestThenPreventNew'
  | 'stopFarthestThenOldest'
  | 'stopLowestPriority'
  | 'stopLowestPriorityThenPreventNew'
  | 'stopQuietest';

/**
 * Limits how many sounds of a kind play at once, as footsteps or gunshots, so that a crowd of them
 * does not drown everything else. Defined with {@link AudioSystem.defineConcurrency} and chosen
 * with {@link PlayOptions.concurrency}.
 * @public
 */
export interface ConcurrencySettings {
  /** Most sounds of the group playing at once. Default 16. */
  maxCount?: number;
  /** Which sound gives way when the group is full. Default `stopFarthestThenOldest`. */
  rule?: ConcurrencyRule;
  /** Seconds after a sound of the group started before another may start. Default 0. */
  retriggerTime?: number;
  /**
   * Count the sounds of each node they are attached to separately, so that each character has
   * its own footsteps. Sounds attached to no node count together. Default false.
   */
  limitToOwner?: boolean;
}

/**
 * Concurrency settings with all of them filled in.
 * @internal
 */
export interface ResolvedConcurrency {
  maxCount: number;
  rule: ConcurrencyRule;
  retriggerTime: number;
  limitToOwner: boolean;
}

/**
 * What a concurrency rule weighs about a sound.
 * @internal
 */
export interface ConcurrencyEntry {
  /** Squared distance to the listener */
  distanceSq: number;
  /** Order the sound started in, older first */
  order: number;
  priority: number;
  /** Volume heard, distance included */
  volume: number;
}

/** @internal */
export function resolveConcurrency(s?: ConcurrencySettings): ResolvedConcurrency {
  const o = s ?? {};
  return {
    maxCount: Math.max(1, Math.floor(o.maxCount ?? 16) || 1),
    rule: o.rule ?? 'stopFarthestThenOldest',
    retriggerTime: Math.max(0, o.retriggerTime ?? 0) || 0,
    limitToOwner: !!o.limitToOwner
  };
}

/**
 * Decides whether a sound may join a concurrency group, and which members stop for it.
 *
 * @param settings - Settings of the group
 * @param members - Sounds of the group playing
 * @param incoming - The sound asked to play
 * @param retriggering - Whether the sound played before and comes back, as when it was out of
 *   range; then it does not stop sounds that started after it
 * @returns Whether it joins, and the members to stop
 *
 * @internal
 */
export function decideConcurrency<T extends ConcurrencyEntry>(
  settings: ResolvedConcurrency,
  members: readonly T[],
  incoming: T,
  retriggering: boolean
): { admit: boolean; evict: T[] } {
  if (members.length < settings.maxCount) {
    return { admit: true, evict: [] };
  }
  switch (settings.rule) {
    case 'preventNew':
      return { admit: false, evict: [] };
    case 'stopOldest': {
      let victim: T | null = null;
      for (const m of members) {
        if (!victim || m.order < victim.order) {
          victim = m;
        }
      }
      if (!victim || (retriggering && incoming.order < victim.order)) {
        return { admit: false, evict: [] };
      }
      return { admit: true, evict: [victim] };
    }
    case 'stopFarthestThenPreventNew':
    case 'stopFarthestThenOldest': {
      let farthestSq = incoming.distanceSq;
      let victim: T | null = null;
      for (const m of members) {
        if (m.distanceSq > farthestSq) {
          farthestSq = m.distanceSq;
          victim = m;
          continue;
        }
        if (settings.rule === 'stopFarthestThenOldest' && m.distanceSq === farthestSq) {
          if (!victim || m.order < victim.order) {
            // A sound coming back only stops sounds older than itself
            if (!retriggering || m.order < incoming.order) {
              farthestSq = m.distanceSq;
              victim = m;
            }
          }
        }
      }
      return victim ? { admit: true, evict: [victim] } : { admit: false, evict: [] };
    }
    default: {
      // These rules weigh the new sound with the others, and the least of all gives way
      const all = [...members, incoming];
      const rule = settings.rule;
      all.sort((a, b) => {
        if (rule === 'stopQuietest') {
          if (Math.abs(a.volume - b.volume) <= 1e-4) {
            return b.order - a.order;
          }
          return a.volume - b.volume;
        }
        if (Math.abs(a.priority - b.priority) > 1e-4) {
          return a.priority - b.priority;
        }
        return rule === 'stopLowestPriorityThenPreventNew' ? b.order - a.order : a.order - b.order;
      });
      const culled = all.slice(0, all.length - settings.maxCount);
      const admit = !culled.includes(incoming);
      return { admit, evict: culled.filter((e) => e !== incoming) };
    }
  }
}
