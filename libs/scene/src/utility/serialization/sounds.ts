import type { Nullable, VFS } from '@zephyr3d/base';
import { mimeTypeOf } from '@zephyr3d/base';
import { getEngine } from '../../app/api';
import { isSoundBankPath, parseSoundBank } from '../../audio/sound_bank';

/** What a property for a sound takes: audio files and sound banks */
export const SOUND_MIME_TYPES = [
  '.wav',
  '.mp3',
  '.ogg',
  '.oga',
  '.opus',
  '.m4a',
  '.aac',
  '.flac',
  '.weba',
  '.zsnd'
].map((ext) => mimeTypeOf(ext));

/**
 * Cue names of sound banks, read from their files without decoding their audio, to be offered for
 * properties that take one. Read again when the file system reports a change.
 */
const bankCueNames = new Map<string, { names: readonly string[]; stale: boolean; loading: boolean }>();
let bankCueVFS: Nullable<VFS> = null;

function onBankVFSChanged() {
  // Files are moved as directories as well, so any change may be that of a bank
  for (const entry of bankCueNames.values()) {
    entry.stale = true;
  }
}

async function loadBankCueNames(
  vfs: VFS,
  path: string,
  entry: { names: readonly string[]; loading: boolean }
) {
  entry.loading = true;
  try {
    const text = (await vfs.readFile(path, { encoding: 'utf8' })) as string;
    entry.names = parseSoundBank(JSON.parse(text), path)?.cueNames.sort() ?? [];
  } catch {
    entry.names = [];
  } finally {
    entry.loading = false;
  }
}

/**
 * Gets the names of the cues of a sound bank.
 *
 * @param path - Any sound, one that is not a sound bank has no cues
 * @returns The names known so far: none before the file is read, which this starts
 */
export function getSoundCueNames(path: string): readonly string[] {
  if (!isSoundBankPath(path)) {
    return [];
  }
  const vfs = getEngine().VFS;
  if (vfs !== bankCueVFS) {
    bankCueVFS?.off('changed', onBankVFSChanged);
    bankCueVFS = vfs;
    vfs.on('changed', onBankVFSChanged);
    bankCueNames.clear();
  }
  let entry = bankCueNames.get(path);
  if (!entry) {
    entry = { names: [], stale: true, loading: false };
    bankCueNames.set(path, entry);
  }
  if (entry.stale && !entry.loading) {
    entry.stale = false;
    void loadBankCueNames(vfs, path, entry);
  }
  return entry.names;
}
