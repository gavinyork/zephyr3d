/**
 * Scene overview tools of the editor MCP bridge: the node tree with what each node is and where it
 * sits in one call (scene_outline), and nodes found by name, class, script or material (node_find).
 *
 * Both leave out the gizmos the editor puts under lights and cameras, which are not part of the
 * scene an agent builds.
 */
import type { Nullable } from '@zephyr3d/base';
import { Quaternion, Vector3, radian2degree } from '@zephyr3d/base';
import type { Mesh, Scene, SceneNode } from '@zephyr3d/scene';
import { getEngine } from '@zephyr3d/scene';
import { findMcpNode, mcpNodeId } from './mcpnodeid';
import { isEditorProxyNode } from './proxy';

type OutlineDetail = 'compact' | 'standard' | 'full';

type OutlineEntry = {
  id: string;
  name: string;
  class: string;
  position?: number[];
  rotation?: number[];
  scale?: number[];
  world_position?: number[];
  direction?: number[];
  bounds?: { min: number[]; max: number[] };
  material?: string;
  primitive?: string;
  prefab?: string;
  scripts?: string[];
  hidden?: boolean;
  children?: OutlineEntry[];
  more_children?: number;
};

const DEFAULT_MAX_NODES = 300;
const DEFAULT_MAX_CHILDREN = 50;
const DEFAULT_DEPTH = 32;

/** Children of a node in the scene, leaving out editor gizmos */
export function sceneChildren(node: SceneNode): SceneNode[] {
  return node.children.filter((child) => child && !isEditorProxyNode(child));
}

function round(value: number, digits = 3) {
  const scale = 10 ** digits;
  const rounded = Math.round(value * scale) / scale;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function vec(v: { x: number; y: number; z: number }, digits = 3) {
  return [round(v.x, digits), round(v.y, digits), round(v.z, digits)];
}

function isNear(values: number[], target: number) {
  return values.every((value) => Math.abs(value - target) < 1e-6);
}

/** Serialization class of a node and the classes it derives from, most derived first */
function nodeClassChain(node: SceneNode): string[] {
  const manager = getEngine().resourceManager;
  const names: string[] = [];
  let cls = manager.getClassByObject(node);
  while (cls && names.length < 16) {
    names.push(cls.name);
    cls = cls.parent ? manager.getClassByConstructor(cls.parent) : null;
  }
  return names.length > 0 ? names : ['SceneNode'];
}

function assetOrClass(object: Nullable<object>): string | undefined {
  if (!object) {
    return undefined;
  }
  const manager = getEngine().resourceManager;
  const assetId = manager.getAssetId(object as any);
  if (assetId) {
    return assetId;
  }
  const cls = manager.getClassByObject(object);
  return `(${cls?.name ?? 'unsaved'})`;
}

/** Union of the world bounding boxes of a node and its subtree, or null when none of them has one */
function subtreeBounds(node: SceneNode, cache: Map<SceneNode, Nullable<{ min: number[]; max: number[] }>>) {
  if (cache.has(node)) {
    return cache.get(node)!;
  }
  let min: number[] | null = null;
  let max: number[] | null = null;
  const merge = (lo: number[], hi: number[]) => {
    min = min ? min.map((value, i) => Math.min(value, lo[i])) : [...lo];
    max = max ? max.map((value, i) => Math.max(value, hi[i])) : [...hi];
  };
  // The bounding volume of a light is the reach of its light, not something in the scene
  const aabb = node.isLight() ? null : node.getWorldBoundingVolume()?.toAABB();
  if (aabb && aabb.isValid()) {
    merge(
      [aabb.minPoint.x, aabb.minPoint.y, aabb.minPoint.z],
      [aabb.maxPoint.x, aabb.maxPoint.y, aabb.maxPoint.z]
    );
  }
  // The bounds of a terrain or a batch group hold everything below it
  if (!node.isClipmapTerrain() && !node.isBatchGroup()) {
    for (const child of sceneChildren(node)) {
      const bounds = subtreeBounds(child, cache);
      if (bounds) {
        merge(bounds.min, bounds.max);
      }
    }
  }
  const result = min && max ? { min: min as number[], max: max as number[] } : null;
  cache.set(node, result);
  return result;
}

function describeNode(
  node: SceneNode,
  detail: OutlineDetail,
  boundsCache: Map<SceneNode, Nullable<{ min: number[]; max: number[] }>>
): OutlineEntry {
  const entry: OutlineEntry = {
    id: mcpNodeId(node),
    name: node.name,
    class: nodeClassChain(node)[0]
  };
  if (detail === 'compact') {
    return entry;
  }
  const position = vec(node.position);
  if (!isNear(position, 0) || detail === 'full') {
    entry.position = position;
  }
  // Euler angles in degrees, ZYX, as the Rotation node property reads and sets them
  const euler = node.rotation.toEulerAngles();
  const rotation = [radian2degree(euler.x), radian2degree(euler.y), radian2degree(euler.z)].map((v) =>
    round(v, 1)
  );
  if (!isNear(rotation, 0) || detail === 'full') {
    entry.rotation = rotation;
  }
  const scale = vec(node.scale);
  if (!isNear(scale, 1) || detail === 'full') {
    entry.scale = scale;
  }
  if (detail === 'full' || node.isLight() || node.isCamera()) {
    const worldScale = new Vector3();
    const worldRotation = new Quaternion();
    const worldPosition = new Vector3();
    node.worldMatrix.decompose(worldScale, worldRotation, worldPosition);
    if (detail === 'full') {
      entry.world_position = vec(worldPosition);
    }
    if (
      node.isCamera() ||
      (node.isLight() && (node.isDirectionLight() || node.isSpotLight() || node.isRectLight()))
    ) {
      // Lights and cameras point along -Z
      entry.direction = vec(worldRotation.transform(new Vector3(0, 0, -1)));
    }
  }
  const bounds = subtreeBounds(node, boundsCache);
  if (bounds) {
    entry.bounds = { min: bounds.min.map((v) => round(v)), max: bounds.max.map((v) => round(v)) };
  }
  if (node.isMesh()) {
    const mesh = node as Mesh;
    entry.material = assetOrClass(mesh.material?.coreMaterial ?? mesh.material);
    entry.primitive = assetOrClass(mesh.primitive);
  }
  const prefab = node.getPrefabNode() === node ? node.prefabId : '';
  if (prefab) {
    entry.prefab = prefab;
  }
  if (node.scripts.length > 0) {
    entry.scripts = node.scripts.map((attachment) => attachment.script);
  }
  if (node.showState === 'hidden') {
    entry.hidden = true;
  }
  return entry;
}

function fmtVec(values: number[]) {
  return `(${values.join(', ')})`;
}

function entryLine(entry: OutlineEntry) {
  const parts = [`${entry.name || '(unnamed)'} [${entry.class}] id=${entry.id}`];
  if (entry.position) {
    parts.push(`pos=${fmtVec(entry.position)}`);
  }
  if (entry.rotation) {
    parts.push(`rot=${fmtVec(entry.rotation)}`);
  }
  if (entry.scale) {
    parts.push(`scale=${fmtVec(entry.scale)}`);
  }
  if (entry.world_position) {
    parts.push(`world_pos=${fmtVec(entry.world_position)}`);
  }
  if (entry.direction) {
    parts.push(`dir=${fmtVec(entry.direction)}`);
  }
  if (entry.bounds) {
    parts.push(`bounds=${fmtVec(entry.bounds.min)}..${fmtVec(entry.bounds.max)}`);
  }
  if (entry.material) {
    parts.push(`material=${entry.material}`);
  }
  if (entry.primitive) {
    parts.push(`primitive=${entry.primitive}`);
  }
  if (entry.prefab) {
    parts.push(`prefab=${entry.prefab}`);
  }
  if (entry.scripts) {
    parts.push(`scripts=[${entry.scripts.join(', ')}]`);
  }
  if (entry.hidden) {
    parts.push('hidden');
  }
  return parts.join(' ');
}

function outlineText(entry: OutlineEntry, indent: string, lines: string[]) {
  lines.push(indent + entryLine(entry));
  for (const child of entry.children ?? []) {
    outlineText(child, indent + '  ', lines);
  }
  if (entry.more_children) {
    lines.push(`${indent}  ... ${entry.more_children} more child node(s) not shown`);
  }
}

function readPositiveInt(value: unknown, fallback: number, max: number) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), max) : fallback;
}

/** scene_outline: the node tree below a node (the scene root by default) */
export function sceneOutline(scene: Nullable<Scene>, scenePath: Nullable<string>, params: any) {
  if (!scene) {
    return { outline: null, err: 'No scene is currently opened; create or open a scene first' };
  }
  const detail: OutlineDetail =
    params?.detail === 'compact' || params?.detail === 'full' ? params.detail : 'standard';
  const format = params?.format === 'json' ? 'json' : 'text';
  const maxDepth = readPositiveInt(params?.depth, DEFAULT_DEPTH, 256);
  const maxNodes = Math.max(1, readPositiveInt(params?.max_nodes, DEFAULT_MAX_NODES, 5000));
  const maxChildren = Math.max(1, readPositiveInt(params?.max_children, DEFAULT_MAX_CHILDREN, 5000));
  let root: SceneNode = scene.rootNode;
  const rootId = typeof params?.root === 'string' ? params.root.trim() : '';
  if (rootId) {
    const node = findMcpNode(scene, rootId);
    if (!node) {
      return { outline: null, err: `Scene node not found by persistent id: ${rootId}` };
    }
    root = node;
  }
  const boundsCache = new Map<SceneNode, Nullable<{ min: number[]; max: number[] }>>();
  let count = 0;
  let truncated = false;
  // Breadth first, so that a cap on the node count keeps the upper levels whole
  const rootEntry = describeNode(root, detail, boundsCache);
  count++;
  let level: { node: SceneNode; entry: OutlineEntry }[] = [{ node: root, entry: rootEntry }];
  for (let depth = 0; level.length > 0; depth++) {
    const next: { node: SceneNode; entry: OutlineEntry }[] = [];
    for (const { node, entry } of level) {
      const children = sceneChildren(node);
      if (children.length === 0) {
        continue;
      }
      if (depth >= maxDepth) {
        entry.more_children = children.length;
        truncated = true;
        continue;
      }
      entry.children = [];
      for (const child of children) {
        if (entry.children.length >= maxChildren || count >= maxNodes) {
          break;
        }
        const childEntry = describeNode(child, detail, boundsCache);
        entry.children.push(childEntry);
        next.push({ node: child, entry: childEntry });
        count++;
      }
      if (entry.children.length < children.length) {
        entry.more_children = children.length - entry.children.length;
        truncated = true;
      }
    }
    level = next;
  }
  const sceneScripts = scene.scripts.map((attachment) => attachment.script);
  if (format === 'json') {
    return {
      scene_path: scenePath ?? null,
      scene_scripts: sceneScripts,
      nodes: rootEntry,
      node_count: count,
      truncated,
      err: null
    };
  }
  const lines = [
    `Scene ${scenePath || '(not saved yet)'}: ${count} node(s) listed${truncated ? ', more not shown (raise depth, max_nodes or max_children, or outline a subtree with root)' : ''}`
  ];
  if (sceneScripts.length > 0) {
    lines.push(`Scene scripts: [${sceneScripts.join(', ')}]`);
  }
  if (detail !== 'compact') {
    lines.push(
      'pos/rot/scale are local (rot: Euler degrees as the Rotation property), omitted at their defaults; bounds: world AABB of the node and its subtree (the reach of lights not included); dir: world facing of lights and cameras'
    );
  }
  outlineText(rootEntry, '', lines);
  return { outline: lines.join('\n'), node_count: count, truncated, err: null };
}

function globToRegExp(pattern: string) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function namePath(node: SceneNode, root: SceneNode) {
  const names: string[] = [];
  for (let n: Nullable<SceneNode> = node; n && n !== root; n = n.parent) {
    names.unshift(n.name || '(unnamed)');
  }
  return names.join('/');
}

/** node_find: nodes below a node (the scene root by default) matching every given criterion */
export function findNodes(scene: Nullable<Scene>, params: any) {
  if (!scene) {
    return { nodes: null, err: 'No scene is currently opened; create or open a scene first' };
  }
  const name = typeof params?.name === 'string' ? params.name.trim() : '';
  const classes: string[] = (
    Array.isArray(params?.class) ? params.class : typeof params?.class === 'string' ? [params.class] : []
  )
    .filter((value: unknown) => typeof value === 'string' && value.trim())
    .map((value: string) => value.trim().toLowerCase());
  const script = typeof params?.script === 'string' ? params.script.trim().toLowerCase() : '';
  const material = typeof params?.material === 'string' ? params.material.trim().toLowerCase() : '';
  const limit = Math.max(1, readPositiveInt(params?.limit, 50, 1000));
  if (!name && classes.length === 0 && !script && !material) {
    return { nodes: null, err: 'node_find needs at least one of name, class, script or material' };
  }
  let root: SceneNode = scene.rootNode;
  const underId = typeof params?.under === 'string' ? params.under.trim() : '';
  if (underId) {
    const node = findMcpNode(scene, underId);
    if (!node) {
      return { nodes: null, err: `Scene node not found by persistent id: ${underId}` };
    }
    root = node;
  }
  // A name with wildcards matches the whole name; a plain name matches any part of it
  const nameMatcher = name
    ? /[*?]/.test(name)
      ? (value: string) => globToRegExp(name).test(value)
      : (value: string) => value.toLowerCase().includes(name.toLowerCase())
    : null;
  const matches = (node: SceneNode) => {
    if (nameMatcher && !nameMatcher(node.name ?? '')) {
      return false;
    }
    if (classes.length > 0) {
      const chain = nodeClassChain(node).map((cls) => cls.toLowerCase());
      if (node.isLight()) {
        chain.push('light');
      }
      if (node.isCamera()) {
        chain.push('camera');
      }
      if (!classes.some((cls) => chain.includes(cls))) {
        return false;
      }
    }
    if (script && !node.scripts.some((attachment) => attachment.script.toLowerCase().includes(script))) {
      return false;
    }
    if (material) {
      if (!node.isMesh()) {
        return false;
      }
      const mesh = node as Mesh;
      const path = assetOrClass(mesh.material?.coreMaterial ?? mesh.material)?.toLowerCase() ?? '';
      if (!path.includes(material)) {
        return false;
      }
    }
    return true;
  };
  const found: SceneNode[] = [];
  let total = 0;
  const visit = (node: SceneNode) => {
    for (const child of sceneChildren(node)) {
      if (matches(child)) {
        total++;
        if (found.length < limit) {
          found.push(child);
        }
      }
      visit(child);
    }
  };
  visit(root);
  return {
    nodes: found.map((node) => ({
      id: mcpNodeId(node),
      name: node.name,
      class: nodeClassChain(node)[0],
      path: namePath(node, scene.rootNode),
      parent_id: node.parent ? mcpNodeId(node.parent) : null
    })),
    total,
    truncated: total > found.length,
    err: null
  };
}
