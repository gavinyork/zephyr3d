import type { AssetSession } from './assetsession';
import { AtlasSessions } from './atlassessions';
import { LanguageSessions } from './languagesessions';
import { SoundBankSessions } from './soundbanksessions';
import { UISessions } from './uisessions';

/** All kinds of files that are edited in sessions. Interfaces use the other ones, which are saved first. */
const LISTS = [AtlasSessions, LanguageSessions, SoundBankSessions, UISessions];

/** The sessions with changes that are not saved */
export async function getDirtySessions(): Promise<AssetSession[]> {
  for (const list of LISTS) {
    for (const session of list.all) {
      await session.commit('Edit').catch(() => false);
    }
  }
  return LISTS.flatMap((list): readonly AssetSession[] => list.dirty);
}

export async function saveSessions(sessions: readonly AssetSession[]) {
  for (const session of sessions) {
    await session.save();
  }
}

/** Saves all changes, except those of files that something else changed meanwhile */
export async function saveAllSessions() {
  for (const list of LISTS) {
    await list.saveAll();
  }
}

export function closeAllSessions() {
  LISTS.forEach((list) => list.closeAll());
}
