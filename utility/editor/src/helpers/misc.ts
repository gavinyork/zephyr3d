import { AABB, DRef } from '@zephyr3d/base';
import type { SceneNode } from '@zephyr3d/scene';
import { isEditorProxyNode } from './proxy';

/**
 * Runs a task that takes several frames, and keeps the nodes it works on from being disposed until it
 * is done, though they may be taken out of the scene. Not for the scene being edited: nothing else
 * holds a reference to it, so letting go of it would dispose of it.
 */
export async function whileHolding<T>(nodes: readonly SceneNode[], task: () => Promise<T>): Promise<T> {
  const held = nodes.map((node) => new DRef(node));
  try {
    return await task();
  } finally {
    held.forEach((ref) => ref.dispose());
  }
}

/**
 * World bounds of a node and its descendants. A terrain gives its own bounds alone; a batch group
 * met on the way gives its own, which hold its meshes, so its many children are not walked.
 */
export function calcHierarchyBoundingBoxWorld(node: SceneNode, bboxOut?: AABB): AABB {
  bboxOut = bboxOut ?? new AABB();
  bboxOut.beginExtend();
  if (node.isClipmapTerrain()) {
    extendWorldBounds(node, bboxOut);
  } else {
    extendHierarchyBounds(node, bboxOut);
  }
  if (!bboxOut.isValid()) {
    const worldPos = node.getWorldPosition();
    bboxOut.minPoint.x = worldPos.x - 1;
    bboxOut.minPoint.y = worldPos.y - 1;
    bboxOut.minPoint.z = worldPos.z - 1;
    bboxOut.maxPoint.x = worldPos.x + 1;
    bboxOut.maxPoint.y = worldPos.y + 1;
    bboxOut.maxPoint.z = worldPos.z + 1;
  }
  return bboxOut;
}

/**
 * The children that count for the bounds of a node with all below it: not the wireframe of a local
 * fog volume or a node for navigation, which follows its size only with the next frame.
 */
export function childrenInBounds(node: SceneNode) {
  return node.isLocalFogVolume() || node.isNavMeshVolume() || node.isNavAreaVolume() || node.isNavLink()
    ? node.children.filter((child) => !isEditorProxyNode(child))
    : node.children;
}

function extendHierarchyBounds(node: SceneNode, bbox: AABB) {
  extendWorldBounds(node, bbox);
  if (!node.isBatchGroup()) {
    for (const child of childrenInBounds(node)) {
      extendHierarchyBounds(child, bbox);
    }
  }
}

function extendWorldBounds(node: SceneNode, bbox: AABB) {
  const bv = node.getWorldBoundingVolume();
  if (bv) {
    const aabb = bv.toAABB();
    bbox.extend(aabb.minPoint);
    bbox.extend(aabb.maxPoint);
  }
}

export async function rgbaToPng(
  name: string,
  width: number,
  height: number,
  rgbaData: Uint8ClampedArray
): Promise<File> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const imageData = new ImageData(new Uint8ClampedArray(rgbaData), width, height);
  ctx.putImageData(imageData, 0, 0);
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      const file = new File([blob], name, {
        type: 'image/png',
        lastModified: Date.now()
      });
      resolve(file);
    }, 'image/png');
  });
}
