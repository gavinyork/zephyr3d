/**
 * Scene snapshots the editor's MCP bridge takes so an assistant can roll its edits back
 * (scene_checkpoint / scene_restore). They live in the project's assets only because that is
 * where the editor can write; they are editor state, never part of the project, so a build
 * neither ships them nor reads them for anything else.
 */
export const ASSISTANT_CHECKPOINT_DIR = '/assets/.assistant-checkpoints';

/** Whether a project path is inside the assistant's checkpoint folder */
export function isAssistantCheckpointPath(path: string) {
  return path === ASSISTANT_CHECKPOINT_DIR || path.startsWith(`${ASSISTANT_CHECKPOINT_DIR}/`);
}
