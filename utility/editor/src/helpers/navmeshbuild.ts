import type { NavLink, NavMeshVolume } from '@zephyr3d/scene';
import { NavMeshService } from '../core/services/navmeshes';
import { DlgMessage } from '../views/dlg/messagedlg';
import { DlgProgress } from '../views/dlg/progressdlg';

/** How the nav mesh of a volume stands, in a line for the user */
export function describeNavMesh(volume: NavMeshVolume) {
  const navMesh = volume.navMesh;
  if (!navMesh) {
    return volume.dynamic ? 'Not built: made when the game starts' : 'Not built';
  }
  if (navMesh.polygonCount === 0) {
    return 'Empty: there is no ground to walk on';
  }
  const state = NavMeshService.getState(volume);
  const size = `${navMesh.polygonCount} polygons, ${Math.max(1, Math.round(navMesh.byteLength / 1024))} KB`;
  if (state === 'outdated') {
    return `Out of date${volume.dynamic ? ' until the game starts' : ''} (${size})`;
  }
  return state === 'current' ? `Up to date (${size})` : size;
}

/** How a link stands, in a line for the user */
export function describeNavLink(link: NavLink) {
  switch (NavMeshService.getLinkState(link)) {
    case 'connected':
      return 'Connected: characters can use it';
    case 'apart':
      return 'Not connected: an end is not near ground characters can walk on, or the ends are too far apart';
    case 'off':
      return 'Not in use: it is turned off or hidden';
    default:
      return 'No nav mesh is built yet';
  }
}

/**
 * Builds nav meshes with a dialog that shows how far it is and stops it, and tells what went wrong.
 */
export async function buildNavMeshes(volumes: readonly NavMeshVolume[]) {
  if (NavMeshService.building) {
    return;
  }
  const controller = new AbortController();
  const progress = new DlgProgress('Build Nav Mesh##NavMeshProgress', 360);
  progress.onCancel = () => controller.abort();
  progress.showModal();
  let message = '';
  try {
    const results = await NavMeshService.build(volumes, {
      force: true,
      signal: controller.signal,
      onProgress: (label, done, total) => {
        progress.setMessage(label);
        progress.setProgress(done, total);
      }
    });
    const lines: string[] = [];
    for (const { volume, navMesh, warnings, error } of results) {
      if (error) {
        lines.push(`${volume.name}: ${error}`);
      } else if (navMesh?.polygonCount === 0) {
        lines.push(
          volume.source === 'colliders'
            ? `${volume.name}: there is no ground to walk on in its box. Ground is taken from colliders that do not move: give the floor one, or set Source to Meshes`
            : `${volume.name}: there is no ground to walk on in its box`
        );
      }
      for (const warning of warnings) {
        console.warn(warning);
      }
      if (warnings.length > 0) {
        lines.push(`${volume.name}: ${warnings.length} left out, see the log. ${warnings[0]}`);
      }
    }
    message = lines.join('\n');
  } catch (err) {
    if (!controller.signal.aborted) {
      message = err instanceof Error ? err.message : String(err);
    }
  } finally {
    progress.close();
  }
  if (message) {
    await DlgMessage.messageBox('Build Nav Mesh', message, 420);
  }
}
