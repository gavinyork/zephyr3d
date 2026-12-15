import type { Nullable } from '@zephyr3d/base';
import type { Scene, SceneNode } from '@zephyr3d/scene';

/**
 * Node ids as MCP hands them out and takes them back.
 *
 * The nodes inside a prefab instance keep the persistent ids they have in the prefab, so every
 * instance repeats them and only the instance root is unique in the scene; the engine resolves such
 * ids within the instance. A node whose id is not unique is therefore named by the path of ids
 * from the nearest ancestor that tells it apart, `<ancestor id>/<node id>`, with one more segment for
 * each prefab nested in a prefab. Any other node keeps its plain persistent id.
 */
export function mcpNodeId(node: SceneNode): string {
  const id = node.persistentId;
  const scene = node.scene;
  if (!scene || scene.findNodeById(id) === node) {
    return id;
  }
  let scope: Nullable<SceneNode> = null;
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.findNodeById(id) !== node) {
      // From here up an earlier node with the same id is found first
      break;
    }
    scope = ancestor;
    if (scene.findNodeById(ancestor.persistentId) === ancestor) {
      break;
    }
  }
  return scope ? `${mcpNodeId(scope)}/${id}` : id;
}

/** {@link mcpNodeId}, or null for no node */
export function mcpNodeIdOrNull(node: Nullable<SceneNode>): Nullable<string> {
  return node ? mcpNodeId(node) : null;
}

/**
 * Find the node an id from {@link mcpNodeId} names: a plain persistent id, or a path of them, each
 * looked up within the node found for the one before.
 */
export function findMcpNode<T extends SceneNode = SceneNode>(scene: Scene, id: string): Nullable<T> {
  const segments = id.split('/');
  let node: Nullable<SceneNode> = segments[0] ? (scene.findNodeById(segments[0]) ?? null) : null;
  for (let i = 1; node && i < segments.length; i++) {
    node = segments[i] ? (node.findNodeById(segments[i]) ?? null) : null;
  }
  return (node as Nullable<T>) ?? null;
}
