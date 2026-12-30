/** What the ui_* and atlas_* tools of the editor MCP bridge have in common: they work on edit sessions */
import { currentAssetPath, occupiedPathError } from '../core/services/assetfiles';
import type { AssetSession } from '../core/services/assetsession';
import { ProjectService } from '../core/services/project';

export const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * The path a tool is to work on, as the file is called now
 * @throws If it is no path of a file with one of the extensions that may be edited
 */
export function requireAssetPath(params: any, extensions: readonly string[], example: string, isNew = false) {
  const vfs = ProjectService.VFS;
  const path = typeof params?.path === 'string' ? vfs.normalizePath(params.path.trim()) : '';
  const isKnown = extensions.some((extension) => path.toLowerCase().endsWith(extension));
  if (!path.startsWith('/assets/') || !isKnown) {
    throw new Error(`\`path\` must be a ${extensions.join(' or ')} file under /assets, e.g. ${example}`);
  }
  if (path.startsWith('/assets/@builtins/')) {
    throw new Error('Built-in assets cannot be edited');
  }
  return isNew ? path : currentAssetPath(path);
}

/**
 * Whether there is a file that a new one replaces
 * @throws If nothing may be written there
 */
export async function checkNewPath(path: string, overwrite: boolean, editTool: string) {
  const vfs = ProjectService.VFS;
  const occupied = occupiedPathError(path, vfs);
  if (occupied) {
    throw new Error(occupied);
  }
  const exists = await vfs.exists(path);
  if (exists && !overwrite) {
    throw new Error(`${path} exists; change it with ${editTool}, or pass overwrite: true to replace it`);
  }
  return exists;
}

export function getDescription(params: any, count: number) {
  return typeof params.description === 'string' && params.description.trim()
    ? params.description.trim().slice(0, 80)
    : `${count} change${count > 1 ? 's' : ''}`;
}

/**
 * Whether the file may be written after a change by an assistant. What the user has changed meanwhile and
 * not saved is for them to save.
 */
export async function maySave(session: AssetSession) {
  await session.commit('Edit');
  return !session.conflict && (!session.dirty || session.dirtyByAgentOnly);
}

export async function saveIfAllowed(session: AssetSession, allowed: boolean) {
  if (allowed) {
    await session.save();
    return { saved: true };
  }
  return {
    saved: false,
    note: session.conflict
      ? 'Not saved: the file was changed outside of the editor while the user has changes that are not saved. The user decides in the window which to keep.'
      : 'Not saved: the user has changes in the editor window of the file that are not saved. They see yours there and save them together, with Ctrl+S.'
  };
}

export async function undoSteps(session: AssetSession, params: any) {
  const allowed = await maySave(session);
  const redo = params.redo === true;
  const steps = Math.min(Math.max(Math.round(Number(params.steps) || 1), 1), 200);
  const changed: { desc: string; origin: string }[] = [];
  for (let i = 0; i < steps; i++) {
    const done = session.history.filter(({ done }) => done).length;
    const entry = session.history[redo ? done : done - 1];
    if (!entry || !(await (redo ? session.redo() : session.undo()))) {
      break;
    }
    changed.push({ desc: entry.desc, origin: entry.origin });
  }
  if (changed.length === 0) {
    throw new Error(redo ? 'There is nothing to redo' : 'There is nothing to undo');
  }
  return {
    path: session.path,
    [redo ? 'redone' : 'undone']: changed,
    can_undo: session.canUndo,
    can_redo: session.canRedo,
    ...(await saveIfAllowed(session, allowed))
  };
}
