import { VFSError } from '@zephyr3d/base';
import type { Editor } from '../core/editor';
import { ProjectService } from '../core/services/project';
import { AssetReferenceService, type AssetMove } from '../core/services/assetreferences';
import type { SceneController } from '../controllers/scenecontroller';

function failure(err: unknown) {
  return {
    err: err instanceof Error ? err.message : String(err),
    ...(err instanceof VFSError && err.code ? { code: err.code } : {})
  };
}

function paths(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0 || !list.every((path) => typeof path === 'string' && path)) {
    throw new Error('Asset paths must be non-empty strings');
  }
  return list as string[];
}

/** The MCP tools moving, copying and deleting assets and looking after the references to them */
export async function callAssetReferenceTool(editor: Editor, method: string, params: any): Promise<any> {
  if (!(await ProjectService.getCurrentProjectInfo())) {
    return { err: 'No project is currently opened; create or open a project first' };
  }
  try {
    switch (method) {
      case 'asset_move': {
        const moves = params?.moves;
        if (!Array.isArray(moves) || moves.length === 0) {
          throw new Error('asset_move requires `moves`, a list of { from, to }');
        }
        moves.forEach((move) => paths([move?.from, move?.to]));
        const result = await AssetReferenceService.move(
          moves.map(({ from, to }): AssetMove => ({ from, to }))
        );
        return { ...result, err: null };
      }
      case 'asset_copy': {
        paths([params?.from, params?.to]);
        return { copied: await AssetReferenceService.copy(params.from, params.to), err: null };
      }
      case 'asset_delete': {
        const targets = paths(params?.paths);
        const referencers = await AssetReferenceService.findReferencers(targets);
        if (referencers.length > 0 && params?.force !== true) {
          return {
            deleted: [],
            referencers,
            err: 'Nothing was deleted: the referencers still use these assets. Change them first, or pass force: true to delete anyway and leave the references broken'
          };
        }
        return { deleted: await AssetReferenceService.remove(targets), referencers, err: null };
      }
      case 'asset_get_redirects':
        return {
          redirects: (ProjectService.VFS.redirects?.entries() ?? []).map(([from, to]) => ({ from, to })),
          err: AssetReferenceService.loadError || null
        };
      case 'asset_sync_references': {
        const options = { dryRun: params?.dry_run === true, force: params?.force === true };
        const controller = editor.moduleManager.currentModule?.controller as SceneController | undefined;
        const result = controller?.syncAssetReferences
          ? await controller.syncAssetReferences(options)
          : await AssetReferenceService.sync(options);
        return { ...result, err: null };
      }
      case 'asset_check_links':
        return { ...(await AssetReferenceService.checkLinks()), err: null };
      default:
        throw new Error(`Unknown method: ${method}`);
    }
  } catch (err) {
    return failure(err);
  }
}
