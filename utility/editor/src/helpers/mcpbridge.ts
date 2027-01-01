import {
  applyPropertyUpdates,
  planPropertyUpdates,
  PropertyUpdatesCommand,
  createPropertyValueBuffer,
  getEmbeddedArrayClasses,
  getEmbeddedObjectClasses,
  getObjectEditableProperties
} from './mcppropertyupdates';
import type { Editor } from '../core/editor';
import type { PipelineCacheData, PipelinePrecompilePriority } from '@zephyr3d/device';
import type { Camera } from '@zephyr3d/scene';
import type { Nullable } from '@zephyr3d/base';
import { Vector3 as MeterVector3 } from '@zephyr3d/base';
import type { PropertyValue, Material } from '@zephyr3d/scene';
import type { Primitive } from '@zephyr3d/scene';
import {
  Mesh,
  Scene,
  SceneNode,
  DirectionalLight,
  PointLight,
  SpotLight,
  RectLight,
  ScriptAttachment,
  ClipmapTerrain,
  FoliageSystem,
  RoadSpline,
  River,
  RiverSpline,
  Water,
  LocalFogVolume,
  NavMeshVolume,
  NavAreaVolume,
  NavLink,
  SoundEmitter,
  ParticleSystem,
  ParticleEmitter,
  BatchGroup,
  Sprite,
  TextSprite,
  MSDFText,
  MSDFTextSprite
} from '@zephyr3d/scene';
import { getDevice, getEngine, OrthoCamera, PerspectiveCamera, RenderGraphExecutor } from '@zephyr3d/scene';
import type { RGProfileResult } from '@zephyr3d/scene';
import { BlobReader, BlobWriter, configure, ZipWriter } from '@zip.js/zip.js';
import {
  base64ToUint8Array,
  DRef,
  guessMimeType,
  mimeTypeOf,
  PathUtils,
  Quaternion,
  uint8ArrayToBase64,
  Vector3
} from '@zephyr3d/base';
import { SharedModel } from '@zephyr3d/scene';
import { ProjectService } from '../core/services/project';
import {
  ASSISTANT_CHECKPOINT_DIR,
  CHECKPOINT_ID,
  CheckpointJournal,
  checkpointMetaPath,
  listCheckpoints
} from '../core/services/checkpoints';
import type { CheckpointInfo } from '../core/services/checkpoints';
import { isDesktopApp } from '../core/services/desktop';
import { fileListFileName, libDir, templateScript } from '../core/build/templates';
import { SceneController } from '../controllers/scenecontroller';
import {
  AddShapeCommand,
  NodeCreateCommand,
  NodeReparentCommand,
  NodeTransformCommand,
  SnapshotCommand,
  nodeResolver
} from '../commands/scenecommands';
import type { Command } from '../core/command';
import { ensureNodeDefaultName, getDefaultNodeNameFromCtor } from './defaultnodename';
import { eventBus } from '../core/eventbus';
import { EditorCameraController } from './editorcontroller';
import { shapePrimitivePaths, type ShapePrimitiveType } from './shapeprimitives';
import { buildPrimitiveGlbFromZmshContent } from './primitiveglb';
import { createGeneratedAssetPrimitive } from './generatedprimitive';
import { abortToolScript, resumeToolScript, startToolScript } from './mcpscript';
import { getAssetInfo, searchAssets } from './mcpassetquery';
import { callAssetReferenceTool } from './mcpassetreferences';
import { AssetReferenceService } from '../core/services/assetreferences';
import { generateTexture } from './mcptexture';
import { callAudioTool } from './mcpaudio';
import { callUITool } from './mcpui';
import { saveAllSessions } from '../core/services/editedassets';
import { LanguageSessions } from '../core/services/languagesessions';
import { buildProjectTool, getProjectSettingsTool, setProjectSettingsTool } from './mcpproject';
import { captureOnNextFrame } from './capture';
import {
  generateTerrainField,
  getTerrainInfo,
  removeTerrainGrassLayer,
  sampleTerrainHeight,
  setTerrainDetailLayers,
  setTerrainGrassLayers
} from './mcpterrain';
import { importModelAsset, saveNodeAsPrefab } from './mcpassets';
import {
  beginHistoryGroup,
  closeHistoryGroupOnDisconnect,
  duplicateNode,
  endHistoryGroup,
  focusNodes,
  listHistory,
  selectNodes,
  stepHistory
} from './mcpedit';
import { editWaterInteraction } from './mcpwater';
import {
  bakeMeshSDFs,
  getGIStats,
  getSceneSDFStats,
  queryGIProbes,
  queryGIVoxels,
  queryMeshSDF,
  sampleGlobalSDF,
  setSDFDebugSlice,
  setSDFDebugView
} from './mcpsdf';
import { getNodePhysics, listPhysicsPresets, removeNodePhysics, setNodePhysics } from './mcpphysics';
import {
  deleteNodeAnimation,
  listNodeAnimations,
  previewNodeAnimation,
  setNodeAnimation
} from './mcpanimation';
import {
  eraseFoliage,
  getFoliageInfo,
  paintFoliage,
  regenerateFoliage,
  scatterFoliage,
  setFoliageLayers
} from './mcpfoliage';
import { createRoad, fitRoadProfile, getRoadInfo, updateRoad } from './mcproad';
import { createRiver, fitRiverProfileTool, getRiverInfo, updateRiver } from './mcpriver';
import { findTerrainDepressions, traceRiver } from './riverdrainage';
import { applyRiverTerrain } from './riverterrain';
import { applyRoadTerrain } from './roadterrain';
import { findMcpNode, mcpNodeId, mcpNodeIdOrNull } from './mcpnodeid';
import { findNodes, sceneChildren, sceneOutline } from './mcpoutline';
import { captureSceneViews } from './mcpcapture';
import { childrenInBounds } from './misc';
import { buildSceneNavMeshes, queryNavigation } from './mcpnavigation';
import {
  AssetFile,
  copyAssetFile,
  currentAssetPath,
  occupiedPathError,
  writeAsset
} from '../core/services/assetfiles';
import { deleteProjectSkill, readProjectSkills, writeProjectSkill } from './mcpskills';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type TreeData = { files: { name: string; size: number }[]; subDirs: { [name: string]: TreeData } };
type ScriptToolTarget = 'selected' | 'scene' | 'node';
type ScriptAttachMode = 'replace_same_path' | 'append' | 'replace_all';
type ScriptHostObject = Scene | SceneNode;
type NodeClass =
  | 'SceneNode'
  | 'Mesh'
  | 'Water'
  | 'LocalFogVolume'
  | 'NavMeshVolume'
  | 'NavAreaVolume'
  | 'NavLink'
  | 'SoundEmitter'
  | 'BatchGroup'
  | 'ClipmapTerrain'
  | 'FoliageSystem'
  | 'Camera'
  | 'PerspectiveCamera'
  | 'OrthoCamera'
  | 'DirectionalLight'
  | 'PointLight'
  | 'SpotLight'
  | 'RectLight'
  | 'ParticleSystem'
  | 'ParticleEmitter'
  | 'Sprite';
type MaterialClass =
  | 'UnlitMaterial'
  | 'LambertMaterial'
  | 'BlinnMaterial'
  | 'HairMaterial'
  | 'PBRMetallicRoughnessMaterial'
  | 'PBRSpecularGlossinessMaterial'
  | 'OpenPBRMaterial'
  | 'StandardSpriteMaterial';

const builtinMaterials: Record<MaterialClass, string> = {
  UnlitMaterial: '/assets/@builtins/materials/unlit.zmtl',
  LambertMaterial: '/assets/@builtins/materials/lambert.zmtl',
  BlinnMaterial: '/assets/@builtins/materials/blinnphong.zmtl',
  HairMaterial: '/assets/@builtins/materials/hair.zmtl',
  StandardSpriteMaterial: '/assets/@builtins/materials/sprite_std.zmtl',
  PBRMetallicRoughnessMaterial: '/assets/@builtins/materials/pbr_metallic_roughness.zmtl',
  PBRSpecularGlossinessMaterial: '/assets/@builtins/materials/pbr_specular_glossiness.zmtl',
  OpenPBRMaterial: '/assets/@builtins/materials/openpbr.zmtl'
};

interface BridgeRequest {
  id: number | string;
  method: string;
  params?: any;
}

interface ConsoleEntry {
  level: string;
  message: string;
  time: number;
}

const MAX_LOGS = 400;
const MAX_SERIALIZE_DEPTH = 10;
const MAX_SERIALIZE_ARRAY = 1000;
const MAX_SERIALIZE_KEYS = 100;
/** Longest array in a tool result: the largest batch a tool takes (points to sample or query) */
const MAX_RESULT_ARRAY = 10000;
const DEFAULT_MCP_PORT = '47231';
const DEFAULT_GENERATED_MODEL_TIMEOUT_MS = 60000;

/**
 * JSON data a tool returns whole, such as a file it exports: it goes over the bridge as it is,
 * without the depth, key and array limits of tool results and with its keys unchanged
 */
class VerbatimJson {
  constructor(readonly value: JsonValue) {}
}

type GeneratedModelJobStatus =
  | 'running'
  | 'writing'
  | 'creating_node'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed_out';

type GeneratedModelJob = {
  id: string;
  status: GeneratedModelJobStatus;
  progress: number;
  createdAt: number;
  updatedAt: number;
  timeoutMs: number;
  destPath: string;
  nodeName: string;
  createNode: boolean;
  worker: Worker | null;
  timer: number;
  error: string | null;
  result: {
    primitivePath: string;
    node: { id: string; name: string; nodeClass: 'Mesh' } | null;
    vertexCount: number;
    indexCount: number;
    boxMin: number[];
    boxMax: number[];
    uvMin?: number[];
    uvMax?: number[];
    hasTangents?: boolean;
  } | null;
};

let consoleInstalled = false;
const consoleEntries: ConsoleEntry[] = [];
const generatedModelJobs = new Map<string, GeneratedModelJob>();

function installConsoleCapture(): void {
  if (consoleInstalled) {
    return;
  }
  consoleInstalled = true;
  // The play preview window has no bridge of its own; its console arrives here
  window.zephyrEditorDesktop?.preview?.onLog((entry) => {
    pushConsoleEntry(entry.level, `[preview] ${entry.message}`);
  });
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: any[]) => {
      pushConsoleEntry(level, args.map((arg) => formatValue(arg)).join(' '));
      original(...args);
    };
  }
}

function pushConsoleEntry(level: string, message: string) {
  consoleEntries.push({ level, message, time: Date.now() });
  if (consoleEntries.length > MAX_LOGS) {
    consoleEntries.splice(0, consoleEntries.length - MAX_LOGS);
  }
}

function formatValue(value: any): string {
  if (value instanceof Error) {
    return `${value.name}: ${value.message}`;
  }
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(toJson(value, 2));
  } catch {
    return String(value);
  }
}

/**
 * Compact property metadata for the *_get_property_list tools: what a caller needs to read and set
 * a property, without class references or editor-only flags, and its value on `target` when given.
 * The declared defaults are left out: they are what a saved file assumes for a missing field, which
 * is often not what a new object starts with (a new directional light is brighter than that).
 */
function describeEditableProperties(props: any[], target: Nullable<object>) {
  return props.map((prop) => {
    const info: Record<string, unknown> = { name: prop.name, type: prop.type };
    if (prop.description) {
      info.description = prop.description;
    }
    if (target) {
      try {
        // Not applicable as the object is (the shadow settings of a light that casts none, the
        // sampler of an empty texture slot), and the getter may have nothing to read
        if (prop.isValid && !prop.isValid.call(target)) {
          info.inactive = true;
        } else {
          const current = serializeEditablePropertyValue(prop, target);
          if (!current.err) {
            info.value = current.value;
          }
        }
      } catch {
        // Unreadable in the object's current state; leave it out
      }
    }
    if (prop.readonly) {
      info.readonly = true;
    }
    const options = prop.options ?? {};
    const values = options.enum?.values;
    if (Array.isArray(values)) {
      info.enum = values;
      const labels = options.enum.labels;
      if (Array.isArray(labels) && labels.some((label: unknown, i: number) => label !== values[i])) {
        info.enum_labels = labels;
      }
    }
    if (options.minValue !== undefined) {
      info.min = options.minValue;
    }
    if (options.maxValue !== undefined) {
      info.max = options.maxValue;
    }
    if (Array.isArray(options.mimeTypes) && options.mimeTypes.length > 0) {
      info.mime_types = options.mimeTypes;
    }
    if (options.sceneNode) {
      // The value is a node_id, '' for none
      info.node_reference = true;
    }
    if (options.group) {
      info.group = options.group;
    }
    if (prop.type === 'object_array') {
      info.note = 'object_array properties cannot be read or set through MCP';
    }
    const classes = getEmbeddedObjectClasses(prop);
    if (classes) {
      info.object_types = classes.map((cls) => cls.name);
      info.object_type_properties = classes.map((cls) => ({
        class: cls.name,
        properties: describeEmbeddedClassProperties(
          getEngine().resourceManager.getAllPropertiesByClass(cls),
          new Set([cls])
        )
      }));
      info.note =
        'Embeds an object of one of object_types: reads as null or { class, properties }; set it with ' +
        '{ class?, properties? } (class creates a new object of that type, properties edits fields of ' +
        'the current or new one, as listed per class in object_type_properties) or null to remove it';
    }
    const elementClasses = getEmbeddedArrayClasses(prop);
    if (elementClasses) {
      info.object_types = elementClasses.map((cls) => cls.name);
      info.object_type_properties = elementClasses.map((cls) => ({
        class: cls.name,
        properties: describeEmbeddedClassProperties(
          getEngine().resourceManager.getAllPropertiesByClass(cls),
          new Set([cls])
        )
      }));
      info.note = EMBEDDED_ARRAY_NOTE;
    }
    return info;
  });
}

/**
 * Fields a compact property list keeps: enough to set a property, without its documentation. The
 * value of an embedded object or array is left out as well, it can be large
 */
const COMPACT_PROPERTY_FIELDS = [
  'name',
  'type',
  'value',
  'inactive',
  'readonly',
  'enum',
  'min',
  'max',
  'group',
  'object_types'
];

/**
 * A *_get_property_list result: the properties the filters in `params` select (`names`, a `group`
 * with its subgroups, `query` keywords that must all appear in the name, label, group or
 * description), described in full or, with `compact`, by name, type, value and limits only, with
 * their values on `target` when given. Lists the groups and the unfiltered count so that a caller
 * can narrow a long list step by step.
 */
function listEditableProperties(props: any[], params: any, target: Nullable<object>) {
  const groups = [...new Set(props.map((prop) => prop.options?.group).filter((group) => !!group))];
  let selected = props;
  const result: Record<string, unknown> = {};
  const names: string[] = Array.isArray(params?.names)
    ? params.names
        .filter((name: unknown) => typeof name === 'string' && name.trim())
        .map((name: string) => name.trim())
    : [];
  if (names.length > 0) {
    const wanted = new Set(names.map((name) => name.toLowerCase()));
    selected = selected.filter((prop) => wanted.has(String(prop.name).toLowerCase()));
    const known = new Set(props.map((prop) => String(prop.name).toLowerCase()));
    const unknown = names.filter((name) => !known.has(name.toLowerCase()));
    if (unknown.length > 0) {
      result.unknownNames = unknown;
    }
  }
  const group = typeof params?.group === 'string' ? params.group.trim().toLowerCase() : '';
  if (group) {
    selected = selected.filter((prop) => {
      const value = String(prop.options?.group ?? '').toLowerCase();
      return value === group || value.startsWith(`${group}/`);
    });
  }
  const words =
    typeof params?.query === 'string'
      ? params.query
          .toLowerCase()
          .split(/\s+/)
          .filter((word: string) => word)
      : [];
  if (words.length > 0) {
    selected = selected.filter((prop) => {
      const text = [prop.name, prop.options?.label, prop.options?.group, prop.description]
        .filter((value) => typeof value === 'string')
        .join(' ')
        .toLowerCase();
      return words.every((word: string) => text.includes(word));
    });
  }
  let list: Record<string, unknown>[] = describeEditableProperties(selected, target);
  if (params?.compact === true) {
    list = list.map((info) => {
      const compact: Record<string, unknown> = {};
      for (const key of COMPACT_PROPERTY_FIELDS) {
        if (info[key] !== undefined && !(key === 'value' && info.object_types)) {
          compact[key] = info[key];
        }
      }
      return compact;
    });
  }
  return { propertyList: list, total: props.length, groups, ...result, err: null };
}

/** How an object_array of embedded objects is read and set, for the property lists */
const EMBEDDED_ARRAY_NOTE =
  'Array of objects of object_types: reads as [{ class, properties }]; set it with an array of ' +
  '{ class?, properties? } (class defaults to the first of object_types, properties as listed per ' +
  'class in object_type_properties), which replaces the whole array, or with { index?, properties } ' +
  'to set fields of the elements it holds in place (index: one element or a list, all when omitted), ' +
  'the only way for a read-only array';

/**
 * Property metadata of an embedded object's class, one level deep, plus the element fields of its
 * object arrays. `ancestors` holds the classes being described further up: a class whose arrays can
 * hold itself (JSONArray, which a node's metadata embeds) is listed by name but not expanded again.
 */
function describeEmbeddedClassProperties(props: any[], ancestors: Set<unknown>) {
  return props
    .filter((prop) => prop.type !== 'object_array' || !!getEmbeddedArrayClasses(prop))
    .map((prop) => {
      const info: Record<string, unknown> = { name: prop.name, type: prop.type };
      if (prop.description) {
        info.description = prop.description;
      }
      const options = prop.options ?? {};
      if (Array.isArray(options.enum?.values)) {
        info.enum = options.enum.values;
      }
      if (options.minValue !== undefined) {
        info.min = options.minValue;
      }
      if (options.maxValue !== undefined) {
        info.max = options.maxValue;
      }
      if (options.sceneNode) {
        info.node_reference = true;
      }
      const classes = getEmbeddedObjectClasses(prop);
      if (classes) {
        info.object_types = classes.map((cls) => cls.name);
      }
      const elementClasses = getEmbeddedArrayClasses(prop);
      if (elementClasses) {
        info.object_types = elementClasses.map((cls) => cls.name);
        info.object_type_properties = elementClasses
          .filter((cls) => !ancestors.has(cls))
          .map((cls) => ({
            class: cls.name,
            properties: describeEmbeddedClassProperties(
              getEngine().resourceManager.getAllPropertiesByClass(cls),
              new Set([...ancestors, cls])
            ).filter((item) => !item.object_types)
          }));
        info.note = EMBEDDED_ARRAY_NOTE;
      }
      return info;
    });
}

/** An embedded object as { class, properties } with every readable property, nested objects included */
function serializeEmbeddedObject(obj: unknown, depth: number): unknown {
  if (!obj || typeof obj !== 'object') {
    return null;
  }
  const cls = getEngine().resourceManager.getClassByObject(obj);
  if (!cls) {
    return null;
  }
  const properties: Record<string, unknown> = {};
  for (const prop of getEngine().resourceManager.getAllPropertiesByClass(cls)) {
    if (!prop.get || (prop.type === 'object_array' && !getEmbeddedArrayClasses(prop))) {
      continue;
    }
    if ((getEmbeddedObjectClasses(prop) || getEmbeddedArrayClasses(prop)) && depth >= 3) {
      continue;
    }
    try {
      const serialized = serializeEditablePropertyValue(prop, obj, depth + 1);
      if (!serialized.err) {
        properties[prop.name] = serialized.value;
      }
    } catch {
      // Unreadable in the object's current state; leave it out
    }
  }
  return { class: cls.name, properties };
}

function toSnakeCase(value: string): string {
  return String(value)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toLowerCase();
}

/**
 * Result fields holding user or serialized data - script configs, property
 * values, physics data - whose keys are names the caller sends back (script
 * property names, serialized fields), so they pass through unchanged.
 */
// Keys whose contents are names or data of their own, kept as they are: property names (values,
// properties), node class names (node_classes), the import settings of an asset as saved
const VERBATIM_RESULT_KEYS = new Set([
  'config',
  'values',
  'value',
  'data',
  'properties',
  'node_classes',
  'import_settings'
]);

export function normalizeResultKeysToSnakeCase(value: any): any {
  if (value instanceof VerbatimJson) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeResultKeysToSnakeCase(item));
  }
  if (value && typeof value === 'object') {
    const normalized: Record<string, any> = {};
    for (const [key, childValue] of Object.entries(value)) {
      const name = toSnakeCase(key);
      normalized[name] = VERBATIM_RESULT_KEYS.has(name)
        ? childValue
        : normalizeResultKeysToSnakeCase(childValue);
    }
    return normalized;
  }
  return value;
}

function globPatternToRegExp(pattern: string): RegExp {
  const source = String(pattern)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\0');
  return new RegExp(`^${source.replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0/g, '.*')}$`);
}

function matchesGlobPattern(path: string, pattern: string): boolean {
  const matcher = globPatternToRegExp(pattern);
  const relativePath = path.startsWith('/') ? path.slice(1) : path;
  const name = PathUtils.basename(path);
  return matcher.test(name) || matcher.test(relativePath);
}

function toJson(
  value: any,
  depth = MAX_SERIALIZE_DEPTH,
  seen = new WeakSet<object>(),
  maxArray = MAX_SERIALIZE_ARRAY,
  truncations?: string[]
): JsonValue {
  if (value === null || value === undefined) {
    return null;
  }
  const t = typeof value;
  if (t === 'string' || t === 'boolean') {
    return value;
  }
  if (t === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (t === 'bigint') {
    return value.toString();
  }
  if (t === 'function') {
    return `[Function ${value.name || 'anonymous'}]`;
  }
  if (value instanceof VerbatimJson) {
    return value.value;
  }
  if (depth <= 0) {
    const note = `Values nested deeper than ${MAX_SERIALIZE_DEPTH} levels were replaced by their type names`;
    if (truncations && !truncations.includes(note)) {
      truncations.push(note);
    }
    return `[${value?.constructor?.name ?? 'Object'}]`;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    if (Array.isArray(value)) {
      const items: JsonValue[] = value
        .slice(0, maxArray)
        .map((item) => toJson(item, depth - 1, seen, maxArray, truncations));
      if (value.length > maxArray) {
        // A tool result keeps its arrays of one kind of item and says what was left out beside them
        if (truncations) {
          truncations.push(`An array of ${value.length} items was cut to its first ${maxArray}`);
        } else {
          items.push(`[${value.length - maxArray} more items truncated]`);
        }
      }
      return items;
    }
    if (value instanceof Error) {
      return {
        name: value.name,
        message: value.message,
        stack: value.stack ?? null
      };
    }
    if (value instanceof ArrayBuffer) {
      return { type: 'ArrayBuffer', byteLength: value.byteLength };
    }
    if (ArrayBuffer.isView(value)) {
      const values =
        typeof (value as { length?: number }).length === 'number'
          ? Array.from(value as unknown as ArrayLike<unknown>)
              .slice(0, 64)
              .map((item) => toJson(item, 0))
          : [];
      return {
        type: value.constructor.name,
        byteLength: value.byteLength,
        values
      };
    }
    const out: { [key: string]: JsonValue } = {};
    const keys = Object.keys(value);
    if (keys.length > MAX_SERIALIZE_KEYS) {
      truncations?.push(`An object of ${keys.length} keys was cut to its first ${MAX_SERIALIZE_KEYS}`);
    }
    for (const key of keys.slice(0, MAX_SERIALIZE_KEYS)) {
      if (key.startsWith('_')) {
        continue;
      }
      try {
        out[key] = toJson(value[key], depth - 1, seen, maxArray, truncations);
      } catch (err) {
        out[key] = `[Unserializable: ${err instanceof Error ? err.message : String(err)}]`;
      }
    }
    return out;
  }
  return String(value);
}

/** Node classes node_create can instantiate, the same set as the editor Add menu */
const creatableNodeClasses: Record<string, new (scene: Scene) => SceneNode> = {
  SceneNode,
  DirectionalLight,
  PointLight,
  SpotLight,
  RectLight,
  PerspectiveCamera,
  OrthoCamera,
  ClipmapTerrain,
  FoliageSystem,
  RoadSpline,
  River,
  RiverSpline,
  Water,
  LocalFogVolume,
  NavMeshVolume,
  NavAreaVolume,
  NavLink,
  SoundEmitter,
  ParticleSystem,
  ParticleEmitter,
  BatchGroup,
  Sprite,
  TextSprite,
  MSDFText,
  MSDFTextSprite
};

function getSceneController(editor: Editor) {
  let controller = editor.moduleManager.currentModule?.controller ?? null;
  if (!(controller instanceof SceneController)) {
    controller = null;
  }
  return controller as SceneController;
}

function getNode<T extends SceneNode>(editor: Editor, id: string): { node: T; err: string | null } {
  const scene = getScene(editor);
  if (!scene) {
    return {
      node: null,
      err: 'No scene is currently opened; create or open a scene first'
    };
  }
  const node = findMcpNode<T>(scene, id);
  if (!node) {
    return {
      node: null,
      err: `Scene node not found by persistent id: ${id}`
    };
  }
  return {
    node,
    err: null
  };
}

function getScene(editor: Editor): Scene {
  return getSceneController(editor)?.model?.scene ?? null;
}

/**
 * Runs a command through the scene view's undo history, the one Edit > Undo and editor_undo
 * walk, so an edit made over MCP can be undone like one made in the editor
 */
async function executeSceneCommand<T>(editor: Editor, command: Command<T>): Promise<T> {
  const controller = getSceneController(editor);
  if (!controller?.view) {
    throw new Error('Scene module is not active');
  }
  return await controller.view.cmdManager.execute(command);
}

/** The undo history entry of a property edit: what was set, on what */
function describePropertyEdit(owner: string, names: string[]) {
  const list =
    names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
  return `Set ${owner} ${list}`;
}

function cloneScriptValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneScriptValue(item)) as T;
  }
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = cloneScriptValue(item);
    }
    return result as T;
  }
  return value;
}

function normalizeScriptToolTarget(value: unknown): ScriptToolTarget {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return normalized === 'scene' || normalized === 'node' ? (normalized as ScriptToolTarget) : 'selected';
}

function normalizeScriptAttachMode(value: unknown): ScriptAttachMode {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return normalized === 'append' || normalized === 'replace_all'
    ? (normalized as ScriptAttachMode)
    : 'replace_same_path';
}

function guessScriptLanguage(path: string): 'typescript' | 'javascript' {
  return PathUtils.extname(path).toLowerCase() === '.js' ? 'javascript' : 'typescript';
}

function normalizeScriptConfigInput(value: unknown): {
  value: Record<string, unknown> | unknown[] | null;
  err: string | null;
} {
  if (value == null) {
    return { value: null, err: null };
  }
  if (Array.isArray(value)) {
    return { value: cloneScriptValue(value), err: null };
  }
  if (typeof value === 'object') {
    return { value: cloneScriptValue(value as Record<string, unknown>), err: null };
  }
  return {
    value: null,
    err: 'Script config must be an object, array, or null'
  };
}

function normalizeScriptAssetPath(
  rawPath: unknown,
  options: { requireWritable?: boolean } = {}
): { path: string | null; err: string | null } {
  const text = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!text) {
    return { path: null, err: 'Script path is required' };
  }
  const normalized = ProjectService.VFS.normalizePath(text.startsWith('/') ? text : `/${text}`);
  if (!(normalized === '/assets' || normalized.startsWith('/assets/'))) {
    return {
      path: null,
      err: `Script path must stay under /assets, got ${normalized}`
    };
  }
  const ext = PathUtils.extname(normalized).toLowerCase();
  if (ext !== '.ts' && ext !== '.js') {
    return {
      path: null,
      err: `Script path must end with .ts or .js, got ${normalized}`
    };
  }
  if (options.requireWritable && normalized.startsWith('/assets/@builtins/')) {
    return {
      path: null,
      err: `Script path must be writable and cannot be under /assets/@builtins: ${normalized}`
    };
  }
  return { path: normalized, err: null };
}

function getSelectedSceneNodes(editor: Editor): SceneNode[] {
  const controller = getSceneController(editor);
  const view = controller?.getView?.();
  if (!view || typeof view.getSelectedSceneNodes !== 'function') {
    return [];
  }
  const nodes = view.getSelectedSceneNodes();
  return Array.isArray(nodes) ? nodes.filter((node): node is SceneNode => node instanceof SceneNode) : [];
}

function serializeSelectedScriptNodes(scene: Scene, nodes: SceneNode[]) {
  return nodes.map((node) => ({
    id: mcpNodeId(node),
    name: node.name,
    node_class: getNodeClassName(node),
    is_root: node === scene.rootNode
  }));
}

function serializeScriptHost(editor: Editor, hostType: 'scene' | 'node', host: ScriptHostObject) {
  if (hostType === 'scene') {
    const scene = host as Scene;
    return {
      type: 'scene' as const,
      name: scene.name,
      scene_path: getCurrentScenePath(editor) || null,
      root_node_id: scene.rootNode.persistentId
    };
  }
  const node = host as SceneNode;
  return {
    type: 'node' as const,
    node_id: mcpNodeId(node),
    name: node.name,
    node_class: getNodeClassName(node),
    is_root: node.scene ? node === node.scene.rootNode : false
  };
}

function serializeScriptAttachments(host: ScriptHostObject) {
  return host.scripts.map((attachment, index) => ({
    index,
    script_path: attachment.script,
    language: guessScriptLanguage(attachment.script),
    config: cloneScriptValue(attachment.config ?? null)
  }));
}

function cloneScriptAttachments(host: ScriptHostObject) {
  return cloneScriptAttachmentList(host.scripts);
}

function cloneScriptAttachmentList(attachments: readonly ScriptAttachment[]) {
  return attachments.map(
    (attachment) =>
      new ScriptAttachment(attachment.script, cloneScriptValue(attachment.config ?? null) as any)
  );
}

/** Replaces the scripts attached to a node or the scene in one undoable step */
async function setHostScripts(
  editor: Editor,
  host: ScriptHostObject,
  attachments: ScriptAttachment[],
  desc: string
) {
  const resolve: () => ScriptHostObject = host instanceof SceneNode ? nodeResolver(host) : () => host;
  await executeSceneCommand(
    editor,
    new SnapshotCommand({
      desc,
      resolve,
      capture: (h: ScriptHostObject) => cloneScriptAttachments(h),
      restore: (h: ScriptHostObject, list: ScriptAttachment[]) => {
        h.scripts = cloneScriptAttachmentList(list);
      },
      change: (h: ScriptHostObject) => {
        h.scripts = attachments;
      }
    })
  );
}

function resolveScriptHost(
  editor: Editor,
  target: ScriptToolTarget,
  nodeId?: string
): {
  host: ScriptHostObject | null;
  hostType: 'scene' | 'node' | null;
  selectedNodes: SceneNode[];
  err: string | null;
} {
  const scene = getScene(editor);
  if (!scene) {
    return {
      host: null,
      hostType: null,
      selectedNodes: [],
      err: 'No scene is currently opened; create or open a scene first'
    };
  }
  const selectedNodes = getSelectedSceneNodes(editor);
  if (target === 'scene') {
    return {
      host: scene,
      hostType: 'scene',
      selectedNodes,
      err: null
    };
  }
  if (target === 'node') {
    if (!nodeId) {
      return {
        host: null,
        hostType: null,
        selectedNodes,
        err: 'script target `node` requires node_id'
      };
    }
    const node = getNode(editor, nodeId);
    return {
      host: node.err ? null : node.node,
      hostType: node.err ? null : 'node',
      selectedNodes,
      err: node.err
    };
  }
  if (selectedNodes.length === 0) {
    return {
      host: scene,
      hostType: 'scene',
      selectedNodes,
      err: null
    };
  }
  if (selectedNodes.length > 1) {
    return {
      host: null,
      hostType: null,
      selectedNodes,
      err: 'Multiple scene nodes are selected; narrow the selection or pass target=`node` with node_id'
    };
  }
  const selected = selectedNodes[0];
  if (selected === scene.rootNode) {
    return {
      host: scene,
      hostType: 'scene',
      selectedNodes,
      err: null
    };
  }
  return {
    host: selected,
    hostType: 'node',
    selectedNodes,
    err: null
  };
}

function createScriptAttachment(scriptPath: string, config: Record<string, unknown> | unknown[] | null) {
  return new ScriptAttachment(scriptPath, cloneScriptValue(config) as any);
}

/** The scripts of a host after attaching one, as attachScriptToNode/attachScriptToScene describe */
function attachScriptToList(
  host: ScriptHostObject,
  scriptPath: string,
  mode: ScriptAttachMode,
  config: Record<string, unknown> | unknown[] | null,
  hasConfig: boolean
) {
  let attachments = cloneScriptAttachments(host);
  const existingIndex = attachments.findIndex((item) => item.script === scriptPath);
  const existingConfig =
    existingIndex >= 0 ? cloneScriptValue(attachments[existingIndex].config ?? null) : null;
  const nextAttachment = (fallbackConfig: Record<string, unknown> | unknown[] | null) =>
    createScriptAttachment(scriptPath, hasConfig ? config : fallbackConfig);
  if (mode === 'replace_all') {
    attachments = [nextAttachment(existingConfig)];
  } else if (mode === 'append') {
    attachments.push(nextAttachment(null));
  } else if (existingIndex >= 0) {
    attachments[existingIndex] = nextAttachment(existingConfig);
  } else {
    attachments.push(nextAttachment(null));
  }
  return attachments;
}

function notifyScriptPropertiesChanged(sceneChanged: boolean) {
  eventBus.dispatchEvent('refresh_properties');
  if (sceneChanged) {
    eventBus.dispatchEvent('scene_changed');
  }
}

export function serializeEditablePropertyValue(prop: any, target: object, depth = 0) {
  if (!prop.get) {
    return {
      value: null,
      err: `No getter for property ${prop.name}`
    };
  }
  if (prop.type === 'object_array') {
    if (!getEmbeddedArrayClasses(prop)) {
      return {
        value: null,
        err: `Property "${prop.name}" of type object_array is not supported`
      };
    }
    const array = createPropertyValueBuffer();
    prop.get.call(target, array as any);
    return {
      value: (array.object ?? []).map((item: unknown) => serializeEmbeddedObject(item ?? null, depth)),
      err: null
    };
  }
  const value = createPropertyValueBuffer();
  prop.get.call(target, value as any);
  if (getEmbeddedObjectClasses(prop)) {
    return { value: serializeEmbeddedObject(value.object[0] ?? null, depth), err: null };
  }
  if (prop.type === 'bool') {
    return { value: value.bool[0], err: null };
  }
  if (prop.type === 'object' || prop.type === 'string') {
    return { value: value.str[0], err: null };
  }
  if (prop.type === 'float' || prop.type === 'int') {
    return { value: value.num[0], err: null };
  }
  if (prop.type === 'vec2' || prop.type === 'int2') {
    return { value: value.num.slice(0, 2), err: null };
  }
  if (prop.type === 'vec3' || prop.type === 'int3' || prop.type === 'rgb') {
    return { value: value.num.slice(0, 3), err: null };
  }
  if (prop.type === 'vec4' || prop.type === 'int4' || prop.type === 'rgba') {
    return { value: value.num.slice(0, 4), err: null };
  }
  return {
    value: null,
    err: `Property "${prop.name}" of type ${prop.type} is not supported`
  };
}

function findEditableProperty(
  props: any[],
  propertyName: string,
  ownerLabel: string,
  propertyListToolName: string
) {
  const prop = props.find((item) => item.name === propertyName);
  if (prop) {
    return { prop, err: null };
  }
  return {
    prop: null,
    err: `Unknown ${ownerLabel} property "${propertyName}". Use ${propertyListToolName} first and pass one of its property_name/name values.`
  };
}

function buildScriptContextPayload(
  editor: Editor,
  scene: Scene,
  host: ScriptHostObject | null,
  hostType: 'scene' | 'node' | null,
  selectedNodes: SceneNode[]
) {
  return {
    project: editor.currentProject
      ? {
          id: editor.currentProject.uuid,
          name: editor.currentProject.name,
          path: editor.currentProject.path ?? null
        }
      : null,
    scene: {
      name: scene.name,
      path: getCurrentScenePath(editor) || null,
      root_node_id: scene.rootNode.persistentId
    },
    selected_nodes: serializeSelectedScriptNodes(scene, selectedNodes),
    host: host && hostType ? serializeScriptHost(editor, hostType, host) : null,
    attachments: host ? serializeScriptAttachments(host) : null,
    recommended_script_directory: '/assets/scripts',
    lifecycle: [
      'onCreated',
      'onAttached',
      'onUpdate',
      'onFixedUpdate',
      'onLateUpdate',
      'onDetached',
      'onDestroy'
    ],
    script_base_class: 'RuntimeScript',
    script_prop_decorator: 'scriptProp',
    script_template_source: templateScript,
    preferred_imports: ['@zephyr3d/scene', '@zephyr3d/base']
  };
}

export function getNodeClassName(node: SceneNode): NodeClass {
  return node.isMesh()
    ? 'Mesh'
    : node.isBatchGroup()
      ? 'BatchGroup'
      : node.isClipmapTerrain()
        ? 'ClipmapTerrain'
        : node instanceof FoliageSystem
          ? 'FoliageSystem'
          : node.isLight() && node.isDirectionLight()
            ? 'DirectionalLight'
            : node.isLight() && node.isPointLight()
              ? 'PointLight'
              : node.isLight() && node.isSpotLight()
                ? 'SpotLight'
                : node.isLight() && node.isRectLight()
                  ? 'RectLight'
                  : node.isParticleSystem()
                    ? 'ParticleSystem'
                    : node.isParticleEmitter()
                      ? 'ParticleEmitter'
                      : node.isWater()
                        ? 'Water'
                        : node.isLocalFogVolume()
                          ? 'LocalFogVolume'
                          : node.isNavMeshVolume()
                            ? 'NavMeshVolume'
                            : node.isNavAreaVolume()
                              ? 'NavAreaVolume'
                              : node.isNavLink()
                                ? 'NavLink'
                                : node instanceof SoundEmitter
                                  ? 'SoundEmitter'
                                  : node instanceof PerspectiveCamera
                                    ? 'PerspectiveCamera'
                                    : node instanceof OrthoCamera
                                      ? 'OrthoCamera'
                                      : node.isCamera()
                                        ? 'Camera'
                                        : 'SceneNode';
}

function vec3ToArray(vec: { x: number; y: number; z: number }): [number, number, number] {
  return [vec.x, vec.y, vec.z];
}

function quatToArray(quat: { x: number; y: number; z: number; w: number }): [number, number, number, number] {
  return [quat.x, quat.y, quat.z, quat.w];
}

function cloneVector3(vec: { x: number; y: number; z: number }): Vector3 {
  return new Vector3(vec.x, vec.y, vec.z);
}

function getActiveCamera(editor: Editor): { camera: Camera | null; err: string | null } {
  const scene = getScene(editor);
  if (!scene) {
    return {
      camera: null,
      err: 'No scene is currently opened; create or open a scene first'
    };
  }
  if (!scene.mainCamera) {
    return {
      camera: null,
      err: 'No active camera is available in the current scene'
    };
  }
  return {
    camera: scene.mainCamera,
    err: null
  };
}

function getCameraNode(editor: Editor, id?: string): { camera: Camera | null; err: string | null } {
  const scene = getScene(editor);
  if (!scene) {
    return {
      camera: null,
      err: 'No scene is currently opened; create or open a scene first'
    };
  }
  const cameraId = typeof id === 'string' ? id.trim() : '';
  if (!cameraId) {
    return getActiveCamera(editor);
  }
  const node = getNode(editor, cameraId);
  if (node.err) {
    return {
      camera: null,
      err: node.err
    };
  }
  if (!node.node.isCamera()) {
    return {
      camera: null,
      err: `Scene node is not a camera: ${cameraId}`
    };
  }
  return {
    camera: node.node as Camera,
    err: null
  };
}

function serializeCameraState(
  editor: Editor,
  camera: Camera,
  lookTarget?: Vector3
): {
  camera: {
    id: string;
    name: string;
    node_class: NodeClass;
    is_active: boolean;
  };
  transform: {
    position: [number, number, number];
    rotation: [number, number, number, number];
    scale: [number, number, number];
  };
  direction: {
    forward: [number, number, number];
    up: [number, number, number];
    right: [number, number, number];
  };
  view_center: [number, number, number] | null;
  look_target?: [number, number, number];
  err: null;
} {
  const scene = getScene(editor);
  const worldPosition = new Vector3();
  const worldScale = new Vector3();
  const worldRotation = new Quaternion();
  camera.worldMatrix.decompose(worldScale, worldRotation, worldPosition);
  const right = camera.worldMatrix.getRow(0).xyz().inplaceNormalize();
  const up = camera.worldMatrix.getRow(1).xyz().inplaceNormalize();
  const forward = camera.worldMatrix.getRow(2).xyz().inplaceNormalize().scaleBy(-1);
  const controller = camera.controller instanceof EditorCameraController ? camera.controller : null;
  const viewCenter = controller?.getViewCenter?.() ?? null;
  const result = {
    camera: {
      id: mcpNodeId(camera),
      name: camera.name,
      node_class: getNodeClassName(camera),
      is_active: camera === scene?.mainCamera
    },
    transform: {
      position: vec3ToArray(worldPosition),
      rotation: quatToArray(worldRotation),
      scale: vec3ToArray(worldScale)
    },
    direction: {
      forward: vec3ToArray(forward),
      up: vec3ToArray(up),
      right: vec3ToArray(right)
    },
    view_center: viewCenter ? vec3ToArray(viewCenter) : null,
    err: null as null
  };
  if (lookTarget) {
    return {
      ...result,
      look_target: vec3ToArray(lookTarget)
    };
  }
  return result;
}

function setSceneMainCamera(editor: Editor, camera: Camera): string | null {
  const controller = getSceneController(editor);
  const scene = controller?.model?.scene ?? null;
  if (!controller || !scene) {
    return 'No scene is currently opened; create or open a scene first';
  }
  const view: any = controller.view;
  if (typeof view.handleSetMainCamera === 'function') {
    view.handleSetMainCamera(camera);
    return null;
  }
  if (camera !== scene.mainCamera) {
    view._proxy?.showProxy?.(scene.mainCamera);
    scene.mainCamera.controller = null;
    view._proxy?.hideProxy?.(camera);
    scene.mainCamera = camera;
    scene.mainCamera.controller = new EditorCameraController();
    if (view._postGizmoRenderer) {
      view._postGizmoRenderer.camera = camera;
      view._postGizmoRenderer.node = null;
    }
    scene.env.sky.notifyCameraCut();
    eventBus.dispatchEvent('scene_changed');
  } else if (!(scene.mainCamera.controller instanceof EditorCameraController)) {
    scene.mainCamera.controller = new EditorCameraController();
  }
  return null;
}

function applyCameraWorldLookAt(
  editor: Editor,
  camera: Camera,
  eyeWorld: Vector3,
  targetWorld: Vector3,
  upWorld: Vector3,
  markSceneChanged = true
): void {
  const localEye = camera.parent
    ? camera.parent.invWorldMatrix.transformPointAffine(eyeWorld, new Vector3())
    : cloneVector3(eyeWorld);
  const localTarget = camera.parent
    ? camera.parent.invWorldMatrix.transformPointAffine(targetWorld, new Vector3())
    : cloneVector3(targetWorld);
  const localUp = camera.parent
    ? camera.parent.invWorldMatrix.transformVectorAffine(upWorld, new Vector3()).inplaceNormalize()
    : cloneVector3(upWorld).inplaceNormalize();
  const controller = camera.controller instanceof EditorCameraController ? camera.controller : null;
  if (controller?.setViewCenter) {
    controller.setViewCenter(targetWorld);
  }
  if (controller) {
    controller.lookAt(localEye, localTarget, localUp);
    controller.syncCameraDistanceToViewCenter?.();
  } else {
    camera.lookAt(localEye, localTarget, localUp);
  }
  // A screenshot may follow at once: the clouds must not still be catching up with the jump
  camera.scene?.env.sky.notifyCameraCut();
  if (markSceneChanged) {
    eventBus.dispatchEvent('scene_changed');
  }
}

type ViewPose = { eye: Vector3; target: Vector3; up: Vector3 };

/**
 * World pose of the active camera, for opening or creating a scene without moving the view. The
 * target is put on the view ray at the orbit pivot's distance, so restoring it does not turn the
 * camera even when the pivot was off the ray.
 */
function captureViewPose(editor: Editor): Nullable<ViewPose> {
  const camera = getScene(editor)?.mainCamera;
  if (!camera) {
    return null;
  }
  const eye = camera.getWorldPosition();
  const up = camera.worldMatrix.getRow(1).xyz().inplaceNormalize();
  const forward = camera.worldMatrix.getRow(2).xyz().inplaceNormalize().scaleBy(-1);
  const controller = camera.controller instanceof EditorCameraController ? camera.controller : null;
  const center = controller?.getViewCenter?.() ?? null;
  const distance = center ? Math.max(Vector3.distance(eye, center), 1) : 10;
  return { eye, target: Vector3.add(eye, Vector3.scale(forward, distance)), up };
}

/**
 * Puts the active camera of the scene now open at a pose taken by captureViewPose. Navigating does
 * not make a scene unsaved, so neither does this.
 */
function restoreViewPose(editor: Editor, pose: Nullable<ViewPose>) {
  const camera = getScene(editor)?.mainCamera;
  if (pose && camera) {
    applyCameraWorldLookAt(editor, camera, pose.eye, pose.target, pose.up, false);
  }
}

function getCurrentScenePath(editor: Editor): string {
  return getSceneController(editor)?.scenePath ?? '';
}

async function prepareProjectChange(editor: Editor, params: any): Promise<string | null> {
  const controller = getSceneController(editor);
  if (!controller?.sceneChanged) {
    return null;
  }
  if (params?.save_scene_changes) {
    const scenePath = getCurrentScenePath(editor);
    if (!scenePath) {
      return 'Current scene has unsaved changes and no path; cannot save without prompting';
    }
    await controller.saveScene?.();
    return controller.sceneChanged ? 'Current scene could not be saved' : null;
  }
  if (params?.discard_scene_changes) {
    controller.discardSceneChanges();
    return null;
  }
  return 'Current scene has unsaved changes; pass save_scene_changes or discard_scene_changes';
}

async function saveCurrentScene(editor: Editor): Promise<any> {
  if (!editor.currentProject) {
    return {
      ...getStatus(editor),
      err: 'No project is currently opened; create or open a project before saving a scene'
    };
  }
  const controller = getSceneController(editor);
  if (!controller?.saveScene) {
    await editor.moduleManager.activate('Scene', '');
  }
  const sceneController = getSceneController(editor);
  if (!sceneController?.saveScene) {
    return {
      ...getStatus(editor),
      err: 'Scene module is not active or does not support saving scenes'
    };
  }
  if (!sceneController.scenePath) {
    return {
      ...getStatus(editor),
      err: 'Current scene has no path; create the scene with `path` or save it through the editor UI first'
    };
  }
  await sceneController.saveScene();
  return getStatus(editor);
}

/** Frames, and at least this long, the viewport draws without asking for a new pipeline before it counts as settled */
const SETTLE_QUIET_FRAMES = 10;
const SETTLE_QUIET_MS = 500;

/**
 * Waits until the editor viewport has stopped compiling pipelines: it draws a run of frames
 * without asking for a pipeline it lacks, and the GPU then finishes everything submitted, which
 * includes the compiles. A scene just opened compiles its shaders over its first frames, which
 * can take seconds; a play window started meanwhile has hung the GPU.
 */
async function waitForViewportSettled(
  editor: Editor,
  timeoutMs: number
): Promise<{ settled: boolean; waited_ms: number; frames: number; pipelines_compiled: number }> {
  const device = getDevice();
  const start = performance.now();
  const first = device.getPipelineCacheStats().onDemand;
  let frames = 0;
  let settled = false;
  const view =
    editor.moduleManager.currentModule?.name === 'Scene' ? getSceneController(editor)?.getView() : null;
  if (view) {
    settled = await new Promise<boolean>((resolve) => {
      let last = first;
      let quietFrames = 0;
      let quietSince = start;
      const timer = window.setTimeout(() => resolve(false), timeoutMs);
      view.addFrameRenderHook(() => {
        if (performance.now() - start >= timeoutMs) {
          return true;
        }
        frames++;
        const now = performance.now();
        const compiled = device.getPipelineCacheStats().onDemand;
        if (compiled !== last) {
          last = compiled;
          quietFrames = 0;
          quietSince = now;
          return false;
        }
        quietFrames++;
        if (quietFrames >= SETTLE_QUIET_FRAMES && now - quietSince >= SETTLE_QUIET_MS) {
          window.clearTimeout(timer);
          resolve(true);
          return true;
        }
        return false;
      });
    });
  }
  // The compiles asked for so far finish before the work submitted after them
  const left = Math.max(0, timeoutMs - (performance.now() - start));
  const drained = await Promise.race([
    new Promise<boolean>((resolve) => device.nextFrame(() => resolve(true))),
    new Promise<boolean>((resolve) => window.setTimeout(() => resolve(false), left))
  ]);
  return {
    settled: (settled || !view) && drained,
    waited_ms: Math.round(performance.now() - start),
    frames,
    pipelines_compiled: device.getPipelineCacheStats().onDemand - first
  };
}

/**
 * Opens the play window for the play_start tool: saves the scene to play when it has unsaved
 * changes (the preview loads it from disk), then has the desktop host open a preview page in play
 * mode that connects back to the bridge with the given session token.
 */
async function openPlayWindow(editor: Editor, params: any): Promise<any> {
  const play = window.zephyrEditorDesktop?.play;
  if (!play) {
    return { err: 'Play sessions need the desktop editor' };
  }
  const project = editor.currentProject;
  if (!project?.uuid) {
    return { err: 'No project is open; open or create a project first' };
  }
  const controller = getSceneController(editor);
  const currentPath = controller?.scenePath ?? '';
  let scene = typeof params.scene === 'string' ? params.scene.trim() : '';
  if (!scene) {
    scene = currentPath || ((await ProjectService.getCurrentProjectSettings())?.startupScene ?? '');
  }
  if (!scene) {
    return {
      err: 'No scene to play: the current scene has no path and the project has no startup scene. Save the scene with a path first.'
    };
  }
  let saved = false;
  if (scene === currentPath && editor.sceneChanged) {
    const status = await saveCurrentScene(editor);
    if (status?.err) {
      return { err: `Saving the scene before playing failed: ${status.err}` };
    }
    saved = true;
  }
  if (!(await ProjectService.VFS.exists(scene))) {
    return { err: `Scene file not found: ${scene}` };
  }
  try {
    await saveAllSessions();
  } catch (err) {
    return { err: `Saving the user interfaces before playing failed: ${err}` };
  }
  await LanguageSessions.settle();
  const language = typeof params.language === 'string' ? params.language.trim() : '';
  if (language && !getEngine().locale.findLanguage(language)) {
    const known = getEngine().locale.languages.map(({ language }) => language);
    return {
      err: `The project has no language like '${language}', ${known.length > 0 ? `it has ${known.join(', ')}` : 'it has none'}`
    };
  }
  const mode = params.mode === 'realtime' ? 'realtime' : 'step';
  const fixedDt = Number(params.fixed_dt_ms) > 0 ? Number(params.fixed_dt_ms) : 1000 / 60;
  const width = Math.round(Math.min(2560, Math.max(320, Number(params.width) || 960)));
  const height = Math.round(Math.min(1600, Math.max(240, Number(params.height) || 540)));
  const current = new URL(window.location.href);
  const url = new URL(window.location.href);
  url.search = '';
  url.searchParams.set('desktop', 'electron');
  url.searchParams.set('project', project.uuid);
  url.searchParams.set('scene', scene);
  url.searchParams.set('play', mode);
  url.searchParams.set('playPort', String(params.play_port ?? ''));
  url.searchParams.set('playToken', String(params.play_token ?? ''));
  url.searchParams.set('fixedDt', String(fixedDt));
  url.searchParams.set('dpr', '1');
  if (language) {
    url.searchParams.set('language', language);
  }
  url.searchParams.set(
    'device',
    params.device === 'webgl2' || params.device === 'webgpu' ? params.device : getDevice().type
  );
  for (const flag of ['standardZ', 'reverseZ']) {
    const value = current.searchParams.get(flag);
    if (value !== null) {
      url.searchParams.set(flag, value);
    }
  }
  const hidden = current.searchParams.has('headless');
  if (hidden) {
    // A window that is never shown gets rAF about once a second
    url.searchParams.set('timers', '1');
  }
  const settleTimeout = Number(params.settle_timeout_ms) > 0 ? Number(params.settle_timeout_ms) : 30000;
  // Still unsettled when the time is up, the play window opens anyway: a scene that keeps
  // compiling would otherwise never play
  const settle = await waitForViewportSettled(editor, settleTimeout);
  const opened = await play.open({
    url: url.toString(),
    width,
    height,
    show: !hidden,
    audible: params.audible === true
  });
  if (!opened.ok) {
    return { err: opened.err ?? 'The play window could not be opened' };
  }
  return { scene, mode, savedScene: saved, width, height, settle, err: null };
}

const MAX_SCENE_CHECKPOINTS = 3;

/**
 * Where a checkpoint keeps its own copies of the scene's embedded files (terrain maps, foliage
 * instances). Written to their own paths, those files are the saved scene's too: a checkpoint would
 * overwrite them with unsaved edits, and a restore would read whatever they hold by then.
 */
function sceneCheckpointEmbeddedDir(id: string) {
  return `${ASSISTANT_CHECKPOINT_DIR}/${id}.embedded`;
}

/** Deletes a checkpoint: its scene snapshot, sidecar, embedded files and file journal */
async function deleteSceneCheckpoint(id: string) {
  for (const stale of [`${ASSISTANT_CHECKPOINT_DIR}/${id}.zscn`, checkpointMetaPath(id)]) {
    try {
      if (await ProjectService.VFS.exists(stale)) {
        // eslint-disable-next-line no-restricted-syntax -- checkpoint data
        await ProjectService.VFS.deleteFile(stale);
      }
    } catch {
      // best-effort cleanup; a stale snapshot file is harmless
    }
  }
  try {
    // eslint-disable-next-line no-restricted-syntax -- checkpoint data
    await ProjectService.VFS.deleteDirectory(sceneCheckpointEmbeddedDir(id), true);
  } catch {
    // as above
  }
  await CheckpointJournal.drop(id);
}

async function checkpointCurrentScene(editor: Editor, params: any): Promise<any> {
  if (!editor.currentProject) {
    return { checkpoint: null, err: 'No project is currently opened' };
  }
  const controller = getSceneController(editor);
  const scene = getScene(editor);
  if (!controller || !scene) {
    return { checkpoint: null, err: 'Scene module is not active' };
  }
  if (ProjectService.VFS.readOnly) {
    return { checkpoint: null, err: 'Project VFS is read-only; cannot write a scene checkpoint' };
  }
  const id = `ckpt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const path = `${ASSISTANT_CHECKPOINT_DIR}/${id}.zscn`;
  if (!(await ProjectService.VFS.exists(ASSISTANT_CHECKPOINT_DIR))) {
    await ProjectService.VFS.makeDirectory(ASSISTANT_CHECKPOINT_DIR, true);
  }
  await getEngine().resourceManager.saveScene(scene, path, { embeddedDir: sceneCheckpointEmbeddedDir(id) });
  const entry: CheckpointInfo = {
    id,
    path,
    scenePath: controller.scenePath ?? '',
    label: typeof params?.label === 'string' ? params.label.trim() : '',
    createdAt: new Date().toISOString()
  };
  // The sidecar lists the checkpoint and orders it; without it the snapshot is restorable by id only
  try {
    // eslint-disable-next-line no-restricted-syntax -- checkpoint data
    await ProjectService.VFS.writeFile(checkpointMetaPath(id), JSON.stringify(entry, null, 2), {
      encoding: 'utf8',
      create: true
    });
  } catch {
    // as said
  }
  // From now on the first write of each project file saves what it held, for scene_restore
  await CheckpointJournal.begin(id);
  const checkpoints = await listCheckpoints(ProjectService.VFS);
  while (checkpoints.length > MAX_SCENE_CHECKPOINTS) {
    await deleteSceneCheckpoint(checkpoints.shift()!.id);
  }
  return {
    checkpoint: { ...entry },
    checkpoints: checkpoints.map((checkpoint) => ({ ...checkpoint })),
    err: null
  };
}

async function restoreSceneCheckpoint(editor: Editor, params: any): Promise<any> {
  const id = typeof params?.id === 'string' && params.id.trim() ? params.id.trim() : '';
  if (!editor.currentProject) {
    return { restored: null, err: 'No project is currently opened' };
  }
  const controller = getSceneController(editor);
  if (!controller) {
    return { restored: null, err: 'Scene module is not active' };
  }
  const checkpoints = await listCheckpoints(ProjectService.VFS);
  let entry: CheckpointInfo | null = id
    ? (checkpoints.find((checkpoint) => checkpoint.id === id) ?? null)
    : (checkpoints.at(-1) ?? null);
  // A snapshot without a sidecar, from before sidecars were written, is found by its id alone
  if (
    !entry &&
    CHECKPOINT_ID.test(id) &&
    (await ProjectService.VFS.exists(`${ASSISTANT_CHECKPOINT_DIR}/${id}.zscn`))
  ) {
    entry = { id, path: `${ASSISTANT_CHECKPOINT_DIR}/${id}.zscn`, scenePath: '', label: '', createdAt: '' };
  }
  if (!entry) {
    return {
      restored: null,
      err: id
        ? `Unknown scene checkpoint id: ${id}`
        : 'There is no scene checkpoint; take one with scene_checkpoint'
    };
  }
  // The restored scene is saved to the open scene's path, so a snapshot of another scene would
  // overwrite this one.
  const openScenePath = controller.scenePath ?? '';
  // The scene may have been moved since, and goes back to where it was
  if (entry.scenePath && openScenePath && currentAssetPath(entry.scenePath) !== openScenePath) {
    return {
      restored: null,
      err: `Checkpoint ${entry.id} was taken of ${entry.scenePath}, but ${openScenePath} is open; open that scene first`
    };
  }
  const index = checkpoints.findIndex((checkpoint) => checkpoint.id === entry.id);
  const later = index >= 0 ? checkpoints.slice(index + 1) : [];
  // Project files go back to the moment of the checkpoint first, so the scene loads what it
  // referenced then (a material edited since, a prefab deleted since)
  const files = await CheckpointJournal.restore([entry.id, ...later.map((checkpoint) => checkpoint.id)]);
  await AssetReferenceService.reload();
  if (entry.scenePath) {
    controller.scenePath = entry.scenePath;
  }
  // A snapshot taken before checkpoints kept their own embedded files has none, and reads the
  // scene's as it always did.
  const embeddedDir = sceneCheckpointEmbeddedDir(entry.id);
  const scene = await getEngine().resourceManager.loadScene(
    entry.path,
    (await ProjectService.VFS.exists(embeddedDir)) ? { embeddedDir } : undefined
  );
  if (!scene) {
    return {
      restored: null,
      files_restored: files,
      err: `Failed to load scene checkpoint from ${entry.path}`
    };
  }
  // Swap the live scene without going through openScene(), which would
  // repoint scenePath/lastEditScene at the checkpoint file. The restored
  // state is marked unsaved so a regular save persists it to the original
  // scene path.
  controller.reset(scene);
  (controller as any)._sceneChanged = true;
  eventBus.dispatchEvent('scene_changed');
  // Later checkpoints describe a state that no longer exists
  for (const checkpoint of later) {
    await deleteSceneCheckpoint(checkpoint.id);
  }
  await CheckpointJournal.drop(entry.id);
  await CheckpointJournal.begin(entry.id);
  return {
    restored: { ...entry },
    files_restored: files,
    discarded_checkpoints: later.map((checkpoint) => checkpoint.id),
    err: null
  };
}

async function closeCurrentProject(editor: Editor, params: any): Promise<string | null> {
  const err = await prepareProjectChange(editor, params);
  if (err) {
    return err;
  }
  return await editor.closeProject(getCurrentScenePath(editor));
}

async function exportCurrentProjectToMemory(editor: Editor): Promise<{
  err: string | null;
  filename?: string;
  bytes?: number;
}> {
  if (!editor.currentProject) {
    return { err: 'No project is currently opened; create or open a project before exporting' };
  }
  const treeData: TreeData = {
    files: [],
    subDirs: {}
  };
  function addDirectory(path: string): TreeData {
    const entries = path.split('/').filter((val) => !!val);
    let data = treeData;
    while (entries.length > 0) {
      const name = entries.shift()!;
      let subdir = data.subDirs[name];
      if (!subdir) {
        subdir = { files: [], subDirs: {} };
        data.subDirs[name] = subdir;
      }
      data = subdir;
    }
    return data;
  }
  function addFile(path: string, size: number) {
    const dir = PathUtils.dirname(path);
    const name = PathUtils.basename(path);
    const data = addDirectory(dir);
    data.files.push({ name, size });
  }

  configure({ useWebWorkers: false });
  const zipWriter = new ZipWriter(new BlobWriter());
  const fileList = await ProjectService.VFS.glob('/**/*', {
    includeHidden: true,
    includeDirs: true,
    includeFiles: true,
    recursive: true
  });
  const files = fileList.filter(
    (path) =>
      path.type === 'file' &&
      !path.path.startsWith('/dist/') &&
      !path.path.startsWith('/assets/@builtins/') &&
      !path.path.startsWith(`/${libDir}/`) &&
      path.path !== `/${fileListFileName}`
  );
  let directories = fileList.filter(
    (path) =>
      path.type === 'directory' &&
      path.path !== '/dist' &&
      path.path !== '/assets/@builtins' &&
      path.path !== `/${libDir}` &&
      !path.path.startsWith('/dist/') &&
      !path.path.startsWith('/assets/@builtins/') &&
      !path.path.startsWith(`/${libDir}/`)
  );
  for (const file of files) {
    const content = (await ProjectService.VFS.readFile(file.path, { encoding: 'binary' })) as ArrayBuffer;
    const path = ProjectService.VFS.relative(file.path, '/');
    await zipWriter.add(path, new BlobReader(new Blob([content])));
    directories = directories.filter((dir) => !file.path.startsWith(`${dir.path}/`));
    addFile(file.path, file.size);
  }
  for (const dir of directories) {
    await zipWriter.add(`${ProjectService.VFS.relative(dir.path, '/')}/`);
    addDirectory(dir.path);
  }
  await zipWriter.add(fileListFileName, new BlobReader(new Blob([JSON.stringify(treeData, null, 2)])));
  const blob = await zipWriter.close();
  return {
    err: null,
    filename: `${editor.currentProject.name}.zip`,
    bytes: blob.size
  };
}

function getSceneStats(scene: Scene): JsonValue {
  if (!scene) {
    return null;
  }
  let nodeCount = 0;
  let meshCount = 0;
  let lightCount = 0;
  scene.rootNode?.iterate((target) => {
    nodeCount++;
    if (target.isMesh()) {
      meshCount++;
    }
    if (target.isLight()) {
      lightCount++;
    }
    return false;
  });
  return {
    nodeCount,
    meshCount,
    lightCount,
    sunLightNodeId: mcpNodeIdOrNull(DirectionalLight.getSunLight(scene)),
    mainCameraNodeId: mcpNodeIdOrNull(scene.mainCamera),
    envLightType: scene.env?.light?.type ?? null
  };
}

function parseNumberArray(
  value: unknown,
  name: string,
  length: number,
  defaultValue?: number[]
): { value: number[] | null; err: string | null } {
  if (value === undefined) {
    return {
      value: defaultValue ? [...defaultValue] : null,
      err: defaultValue ? null : `Parameter \`${name}\` is required`
    };
  }
  if (!Array.isArray(value) || value.length !== length || value.some((val) => typeof val !== 'number')) {
    return {
      value: null,
      err: `Parameter \`${name}\` must be an array of exactly ${length} numbers`
    };
  }
  return {
    value: value as number[],
    err: null
  };
}

export function installEditorMCPBridge(editor: Editor): void {
  const url = new URL(window.location.href);
  const mcpEnabled =
    url.searchParams.get('desktop') === 'electron' &&
    isDesktopApp() &&
    (url.searchParams.has('mcp') || url.searchParams.has('mcpPort'));

  let ws: WebSocket | null = null;
  let reconnectTimer = 0;
  let closed = false;

  if (!mcpEnabled) {
    return;
  }

  (window as any).__zephyrEditor = editor;
  (window as any).__zephyrEditorMCP = {
    get editor() {
      return editor;
    },
    get scene() {
      return getScene(editor);
    },
    get controller() {
      return getSceneController(editor);
    }
  };

  const port = url.searchParams.get('mcp') || url.searchParams.get('mcpPort') || DEFAULT_MCP_PORT;
  const token = url.searchParams.get('mcpToken') ?? '';
  installConsoleCapture();

  // The MCP service lists the toolsets and skills of plugins with its own: tell it what they are
  // when connecting and whenever plugins add or remove some
  let sentCatalog = '';
  const sendPluginCatalog = () => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const catalog = JSON.stringify(editor.plugins.getMcpCatalog());
    if (catalog !== sentCatalog) {
      sentCatalog = catalog;
      ws.send(`{"type":"plugin_catalog","catalog":${catalog}}`);
    }
  };
  editor.plugins.on('pluginContributionsChanged', sendPluginCatalog);

  const connect = () => {
    if (closed) {
      return;
    }
    ws = new WebSocket(`ws://127.0.0.1:${port}/editor-mcp`);
    ws.addEventListener('open', () => {
      ws?.send(
        JSON.stringify({
          type: 'hello',
          token,
          href: window.location.href,
          userAgent: navigator.userAgent
        })
      );
      sentCatalog = '';
      sendPluginCatalog();
    });
    ws.addEventListener('message', (event) => {
      void handleMessage(editor, ws!, event.data);
    });
    ws.addEventListener('close', () => {
      ws = null;
      abortToolScript('The MCP server disconnected');
      closeHistoryGroupOnDisconnect();
      window.clearTimeout(reconnectTimer);
      reconnectTimer = window.setTimeout(connect, 1000);
    });
  };

  window.addEventListener('beforeunload', () => {
    closed = true;
    ws?.close();
  });

  connect();
}

/** A tool result as it goes over the bridge: snake_case keys, JSON-safe values */
export function encodeBridgeResult(result: unknown): JsonValue {
  const truncations: string[] = [];
  const json = toJson(
    normalizeResultKeysToSnakeCase(result),
    MAX_SERIALIZE_DEPTH,
    new WeakSet(),
    MAX_RESULT_ARRAY,
    truncations
  );
  if (truncations.length > 0 && json && typeof json === 'object' && !Array.isArray(json)) {
    (json as Record<string, JsonValue>).result_truncated = truncations;
  }
  return json;
}

/**
 * Runs a tool a plugin registered for an agent. Its result goes back as JSON text, so its keys
 * stay as the plugin wrote them rather than being snake-cased as editor results are.
 */
async function callPluginTool(editor: Editor, params: any) {
  const name = typeof params?.name === 'string' ? params.name : '';
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(typeof params?.arguments_json === 'string' ? params.arguments_json : '{}') ?? {};
  } catch (err) {
    return { ok: false, error: `The arguments are not JSON: ${err}`, rolled_back: false };
  }
  const outcome = await editor.plugins.callMcpTool(name, args);
  let resultJson: string | undefined;
  try {
    resultJson = outcome.result === undefined ? undefined : JSON.stringify(outcome.result);
  } catch (err) {
    return {
      ok: false,
      error: outcome.ok ? `${name} returned a result that cannot be stored as JSON: ${err}` : outcome.error,
      rolled_back: outcome.rolledBack
    };
  }
  return outcome.ok
    ? { ok: true, result_json: resultJson ?? 'null', rolled_back: false }
    : { ok: false, error: outcome.error, result_json: resultJson, rolled_back: outcome.rolledBack };
}

/** Logs the plugin toolsets and skills the MCP service left out, for the plugin's author */
function reportRejectedPluginContributions(params: any) {
  for (const item of Array.isArray(params?.rejected) ? params.rejected : []) {
    const what = item?.toolset ? `toolset '${item.toolset}'` : `skill '${item?.skill ?? ''}'`;
    console.error(
      `[editor-plugin:${item?.plugin_id ?? ''}] The MCP service left out ${what}: ${item?.reason}`
    );
  }
  return { err: null };
}

/**
 * Bridge methods that edit the open scene. Whether the scene has unsaved changes decides whether
 * play sessions save it before loading it and whether closing the project asks about it, so a
 * successful call of one marks the scene changed, as the edits made in the editor UI do.
 */
const SCENE_EDIT_METHODS = new Set([
  'node_duplicate',
  'setNodeLocalTransform',
  'removeNode',
  'setParentNode',
  'mesh_create',
  'mesh_load_from_asset',
  'mesh_set_material',
  'mesh_set_primitive',
  'attachScriptToNode',
  'attachScriptToScene',
  'detachScriptAttachment',
  'node_set_physics',
  'node_remove_physics',
  'node_animation_set',
  'node_animation_delete',
  'road_create',
  'road_update',
  'road_fit_profile',
  'road_apply_terrain',
  'river_create',
  'river_update',
  'river_fit_profile',
  'river_apply_terrain',
  'river_trace',
  'foliage_set_layers',
  'foliage_scatter',
  'foliage_erase',
  'foliage_paint',
  'foliage_regenerate',
  'terrain_generate',
  'terrain_set_detail_layers',
  'terrain_set_grass_layers',
  'terrain_remove_grass_layer',
  'water_interaction'
]);

function isFailedResult(result: unknown) {
  return !!result && typeof result === 'object' && !!(result as { err?: unknown }).err;
}

async function handleMessage(editor: Editor, ws: WebSocket, data: any): Promise<void> {
  let req: BridgeRequest;
  try {
    req = JSON.parse(String(data));
  } catch (err) {
    console.error('Invalid MCP bridge message', err);
    return;
  }
  try {
    // Commands the call runs are marked as the agent's in the undo history
    const commands = getSceneController(editor)?.view?.cmdManager ?? null;
    const run = () => dispatch(editor, req.method, req.params ?? {});
    const result = commands ? await commands.runAsAgent(run) : await run();
    if (SCENE_EDIT_METHODS.has(req.method) && !isFailedResult(result) && getScene(editor)) {
      eventBus.dispatchEvent('scene_changed');
    }
    ws.send(JSON.stringify({ id: req.id, result: encodeBridgeResult(result) }));
  } catch (err) {
    ws.send(
      JSON.stringify({
        id: req.id,
        error: {
          message: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined
        }
      })
    );
  }
}

async function startGeneratedModelJob(
  editor: Editor,
  params: any
): Promise<
  { jobId: string; status: GeneratedModelJobStatus; err: null } | { jobId: null; status: null; err: string }
> {
  const info = await ProjectService.getCurrentProjectInfo();
  if (!info) {
    return {
      jobId: null,
      status: null,
      err: 'No project is currently opened; create or open a project first'
    };
  }
  const controller = getSceneController(editor);
  const scene = controller?.model?.scene ?? null;
  if (!controller || !scene) {
    return {
      jobId: null,
      status: null,
      err: 'No scene is currently opened; create or open a scene first'
    };
  }
  const spec = params.spec;
  if (!spec || typeof spec !== 'object') {
    return {
      jobId: null,
      status: null,
      err: 'model_generate_begin requires `spec` to be a procedural model JSON object'
    };
  }
  let destPath = typeof params.dest_path === 'string' ? params.dest_path.trim() : '';
  if (!destPath) {
    return {
      jobId: null,
      status: null,
      err: 'model_generate_begin requires `dest_path`, for example /assets/generated/model.zmsh'
    };
  }
  if (!destPath.endsWith('.zmsh')) {
    destPath += '.zmsh';
  }
  destPath = ProjectService.VFS.normalizePath(destPath);
  if (destPath !== '/assets' && !destPath.startsWith('/assets/')) {
    return {
      jobId: null,
      status: null,
      err: `dest_path must be under /assets: ${destPath}`
    };
  }
  // Before generating anything
  const occupied = occupiedPathError(destPath);
  if (occupied) {
    return { jobId: null, status: null, err: occupied };
  }
  if (destPath.startsWith('/assets/@builtins/')) {
    return {
      jobId: null,
      status: null,
      err: `Cannot write generated model to read-only built-in asset directory: ${destPath}`
    };
  }
  const timeoutMs = Math.max(
    1000,
    Math.min(10 * 60 * 1000, Number(params.generation_timeout_ms ?? DEFAULT_GENERATED_MODEL_TIMEOUT_MS))
  );
  const jobId = `gm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const job: GeneratedModelJob = {
    id: jobId,
    status: 'running',
    progress: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    timeoutMs,
    destPath,
    nodeName:
      typeof params.name === 'string' && params.name.trim()
        ? params.name.trim()
        : PathUtils.basename(destPath, '.zmsh'),
    createNode: params.create_node !== false,
    worker: null,
    timer: 0,
    error: null,
    result: null
  };
  generatedModelJobs.set(jobId, job);
  const worker = new Worker(new URL('../workers/generated_model.ts', import.meta.url), { type: 'module' });
  job.worker = worker;
  job.timer = window.setTimeout(() => {
    failGeneratedModelJob(job, 'timed_out', `Generated model job timed out after ${timeoutMs}ms`);
  }, timeoutMs);
  worker.onmessage = (event: MessageEvent<any>) => {
    const message = event.data;
    if (!message || typeof message !== 'object') {
      return;
    }
    if (message.type === 'progress') {
      if (isGeneratedModelJobActive(job)) {
        job.progress = Math.max(job.progress, Math.max(0, Math.min(0.95, Number(message.progress) || 0)));
        job.updatedAt = Date.now();
      }
      return;
    }
    if (message.type === 'error') {
      failGeneratedModelJob(job, 'failed', String(message.error || 'Generated model worker failed'));
      return;
    }
    if (message.type === 'success') {
      void finishGeneratedModelJob(editor, job, message);
    }
  };
  worker.onerror = (event) => {
    const location = event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : '';
    failGeneratedModelJob(job, 'failed', `${event.message || 'Generated model worker failed'}${location}`);
  };
  worker.onmessageerror = () => {
    failGeneratedModelJob(job, 'failed', 'Generated model worker returned an unserializable message');
  };
  worker.postMessage({
    type: 'generate',
    spec,
    deadlineAt: Date.now() + timeoutMs
  });
  return {
    jobId,
    status: job.status,
    err: null
  };
}

async function finishGeneratedModelJob(editor: Editor, job: GeneratedModelJob, message: any): Promise<void> {
  if (!isGeneratedModelJobActive(job)) {
    return;
  }
  try {
    job.status = 'writing';
    job.progress = 0.96;
    job.updatedAt = Date.now();
    const dir = ProjectService.VFS.dirname(job.destPath);
    if (!(await ProjectService.VFS.exists(dir))) {
      await ProjectService.VFS.makeDirectory(dir, true);
    }
    await SharedModel.writePrimitive(
      ProjectService.VFS,
      createGeneratedAssetPrimitive(message),
      job.destPath
    );
    let createdNode: GeneratedModelJob['result']['node'] = null;
    if (job.createNode) {
      job.status = 'creating_node';
      job.progress = 0.98;
      job.updatedAt = Date.now();
      const controller = getSceneController(editor);
      const scene = controller?.model?.scene ?? null;
      if (!scene) {
        throw new Error('No scene is currently opened; cannot create a mesh node for the generated model');
      }
      const primitive = await getEngine().resourceManager.fetchPrimitive(job.destPath);
      if (!primitive) {
        throw new Error(
          `Generated .zmsh was written but could not be loaded as a primitive: ${job.destPath}`
        );
      }
      const material = await getEngine().resourceManager.fetchMaterial(
        '/assets/@builtins/materials/pbr_metallic_roughness.zmtl'
      );
      if (!material) {
        throw new Error(
          'Cannot load default PBR material: /assets/@builtins/materials/pbr_metallic_roughness.zmtl'
        );
      }
      // The job finishes after the call that started it returned, so mark the step as the agent's here
      const mesh = await controller.view.cmdManager.runAsAgent(() =>
        executeSceneCommand(
          editor,
          new NodeCreateCommand(scene, `Add ${job.nodeName || 'generated model'}`, async () => {
            const mesh = new Mesh(scene, primitive, material);
            mesh.name = job.nodeName;
            mesh.parent = scene.rootNode;
            return mesh;
          })
        )
      );
      createdNode = {
        id: mcpNodeId(mesh),
        name: mesh.name,
        nodeClass: 'Mesh'
      };
      eventBus.dispatchEvent('scene_changed');
    }
    completeGeneratedModelJob(job, {
      primitivePath: job.destPath,
      node: createdNode,
      vertexCount: Number(message.vertexCount ?? 0),
      indexCount: Number(message.indexCount ?? 0),
      boxMin: Array.isArray(message.boxMin) ? message.boxMin : [],
      boxMax: Array.isArray(message.boxMax) ? message.boxMax : [],
      uvMin: Array.isArray(message.uvMin) ? message.uvMin : [],
      uvMax: Array.isArray(message.uvMax) ? message.uvMax : [],
      hasTangents: message.hasTangents === true
    });
  } catch (err) {
    failGeneratedModelJob(job, 'failed', err instanceof Error ? err.message : String(err));
  }
}

async function exportPrimitiveGlb(
  params: any
): Promise<{ path: string | null; bytes: number; err: string | null }> {
  try {
    const info = await ProjectService.getCurrentProjectInfo();
    if (!info) {
      return {
        path: null,
        bytes: 0,
        err: 'No project is currently opened; create or open a project first'
      };
    }
    let srcPath = typeof params.src_path === 'string' ? params.src_path.trim() : '';
    if (!srcPath) {
      return {
        path: null,
        bytes: 0,
        err: 'primitive_export_glb requires `src_path`, the source .zmsh primitive path under /assets'
      };
    }
    srcPath = ProjectService.VFS.normalizePath(srcPath);
    if (srcPath !== '/assets' && !srcPath.startsWith('/assets/')) {
      return {
        path: null,
        bytes: 0,
        err: `src_path must be under /assets: ${srcPath}`
      };
    }
    if (!srcPath.endsWith('.zmsh')) {
      return {
        path: null,
        bytes: 0,
        err: `src_path must point to a .zmsh primitive asset: ${srcPath}`
      };
    }
    let destPath = typeof params.dest_path === 'string' ? params.dest_path.trim() : '';
    if (!destPath) {
      destPath = `${srcPath.slice(0, -'.zmsh'.length)}.glb`;
    }
    if (!destPath.endsWith('.glb')) {
      destPath += '.glb';
    }
    destPath = ProjectService.VFS.normalizePath(destPath);
    if (destPath !== '/assets' && !destPath.startsWith('/assets/')) {
      return {
        path: null,
        bytes: 0,
        err: `dest_path must be under /assets: ${destPath}`
      };
    }
    if (destPath.startsWith('/assets/@builtins/')) {
      return {
        path: null,
        bytes: 0,
        err: `Cannot write GLB to read-only built-in asset directory: ${destPath}`
      };
    }
    const srcStat = await ProjectService.VFS.stat(srcPath);
    if (!srcStat?.isFile) {
      return {
        path: null,
        bytes: 0,
        err: `Primitive asset not found: ${srcPath}`
      };
    }
    const content = (await ProjectService.VFS.readFile(srcPath, { encoding: 'utf8' })) as string;
    const glb = await buildPrimitiveGlbFromZmshContent(
      content,
      PathUtils.basename(destPath, '.glb'),
      srcPath
    );
    const dir = ProjectService.VFS.dirname(destPath);
    if (!(await ProjectService.VFS.exists(dir))) {
      await ProjectService.VFS.makeDirectory(dir, true);
    }
    await writeAsset(destPath, glb);
    return {
      path: destPath,
      bytes: glb.byteLength,
      err: null
    };
  } catch (err) {
    return {
      path: null,
      bytes: 0,
      err: err instanceof Error ? err.message : String(err)
    };
  }
}

function completeGeneratedModelJob(
  job: GeneratedModelJob,
  result: NonNullable<GeneratedModelJob['result']>
): void {
  cleanupGeneratedModelJob(job);
  job.status = 'completed';
  job.progress = 1;
  job.updatedAt = Date.now();
  job.result = result;
  job.error = null;
}

function cancelGeneratedModelJob(jobId: string): {
  jobId: string | null;
  status: GeneratedModelJobStatus | null;
  err: string | null;
} {
  const job = generatedModelJobs.get(jobId);
  if (!job) {
    return {
      jobId: null,
      status: null,
      err: `Generated model job not found: ${jobId}`
    };
  }
  if (
    job.status === 'completed' ||
    job.status === 'failed' ||
    job.status === 'cancelled' ||
    job.status === 'timed_out'
  ) {
    return {
      jobId: job.id,
      status: job.status,
      err: null
    };
  }
  failGeneratedModelJob(job, 'cancelled', 'Generated model job was cancelled');
  return {
    jobId: job.id,
    status: job.status,
    err: null
  };
}

function failGeneratedModelJob(
  job: GeneratedModelJob,
  status: Exclude<GeneratedModelJobStatus, 'running' | 'writing' | 'creating_node' | 'completed'>,
  error: string
): void {
  cleanupGeneratedModelJob(job);
  job.status = status;
  job.progress = status === 'cancelled' ? job.progress : Math.min(job.progress, 0.99);
  job.updatedAt = Date.now();
  job.error = error;
}

function cleanupGeneratedModelJob(job: GeneratedModelJob): void {
  if (job.timer) {
    window.clearTimeout(job.timer);
    job.timer = 0;
  }
  if (job.worker) {
    job.worker.terminate();
    job.worker = null;
  }
}

function isGeneratedModelJobActive(job: GeneratedModelJob): boolean {
  return job.status === 'running' || job.status === 'writing' || job.status === 'creating_node';
}

function serializeGeneratedModelJob(job: GeneratedModelJob | undefined) {
  if (!job) {
    return {
      job: null,
      err: 'Generated model job not found; pass a job_id returned by model_generate_begin'
    };
  }
  return {
    job: {
      id: job.id,
      status: job.status,
      progress: job.progress,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      timeoutMs: job.timeoutMs,
      destPath: job.destPath,
      error: job.error,
      result: job.result
    },
    err: null
  };
}

async function dispatch(editor: Editor, method: string, params: any): Promise<any> {
  switch (method) {
    case 'status':
      return getStatus(editor);
    case 'model_generate_begin':
      return startGeneratedModelJob(editor, params);
    case 'asset_import_model':
      try {
        return await importModelAsset(editor, params);
      } catch (err) {
        return { prefab_path: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'node_save_prefab':
      try {
        return await saveNodeAsPrefab(getSceneController(editor), params);
      } catch (err) {
        return { prefab_path: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'physics_list_presets':
      return listPhysicsPresets();
    case 'node_set_physics':
      try {
        return await setNodePhysics(getSceneController(editor), params);
      } catch (err) {
        return { err: `${err instanceof Error ? err.message : err}` };
      }
    case 'node_get_physics':
      try {
        return await getNodePhysics(getSceneController(editor), params);
      } catch (err) {
        return { physics: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'node_remove_physics':
      try {
        return await removeNodePhysics(getSceneController(editor), params);
      } catch (err) {
        return { err: `${err instanceof Error ? err.message : err}` };
      }
    case 'node_animation_list':
      return listNodeAnimations(getSceneController(editor), params);
    case 'node_animation_set':
      try {
        return await setNodeAnimation(getSceneController(editor), params);
      } catch (err) {
        return { clip: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'node_animation_delete':
      try {
        return await deleteNodeAnimation(getSceneController(editor), params);
      } catch (err) {
        return { err: `${err instanceof Error ? err.message : err}` };
      }
    case 'node_animation_preview':
      return previewNodeAnimation(getSceneController(editor), params);
    case 'road_create':
      try {
        return await createRoad(getSceneController(editor), params);
      } catch (err) {
        return { node_id: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'road_update':
      try {
        return await updateRoad(getSceneController(editor), params);
      } catch (err) {
        return { info: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'road_get_info':
      return getRoadInfo(getSceneController(editor), params);
    case 'road_fit_profile':
      try {
        return await fitRoadProfile(getSceneController(editor), params);
      } catch (err) {
        return { info: null, err: String(err instanceof Error ? err.message : err) };
      }
    case 'road_apply_terrain':
      try {
        return await applyRoadTerrain(getSceneController(editor), params);
      } catch (err) {
        return { result: null, err: String(err instanceof Error ? err.message : err) };
      }
    case 'river_create':
      try {
        return await createRiver(getSceneController(editor), params);
      } catch (err) {
        return { node_id: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'river_update':
      try {
        return await updateRiver(getSceneController(editor), params);
      } catch (err) {
        return { info: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'river_get_info':
      return getRiverInfo(getSceneController(editor), params);
    case 'river_fit_profile':
      try {
        return await fitRiverProfileTool(getSceneController(editor), params);
      } catch (err) {
        return { info: null, err: String(err instanceof Error ? err.message : err) };
      }
    case 'river_apply_terrain':
      try {
        return await applyRiverTerrain(getSceneController(editor), params);
      } catch (err) {
        return { result: null, err: String(err instanceof Error ? err.message : err) };
      }
    case 'river_trace':
      try {
        return await traceRiver(getSceneController(editor), params);
      } catch (err) {
        return { course_id: null, err: String(err instanceof Error ? err.message : err) };
      }
    case 'terrain_find_depressions':
      try {
        return await findTerrainDepressions(getSceneController(editor), params);
      } catch (err) {
        return { depressions: null, err: String(err instanceof Error ? err.message : err) };
      }
    case 'foliage_get_info':
      return getFoliageInfo(getSceneController(editor), params);
    case 'foliage_set_layers':
      return setFoliageLayers(getSceneController(editor), params);
    case 'foliage_scatter':
      try {
        return await scatterFoliage(getSceneController(editor), params);
      } catch (err) {
        return { result: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'foliage_erase':
      return eraseFoliage(getSceneController(editor), params);
    case 'foliage_paint':
      try {
        return await paintFoliage(getSceneController(editor), params);
      } catch (err) {
        return { result: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'foliage_regenerate':
      try {
        return await regenerateFoliage(getSceneController(editor), params);
      } catch (err) {
        return { result: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'terrain_get_info':
      return getTerrainInfo(getSceneController(editor), params);
    case 'terrain_generate':
      try {
        return await generateTerrainField(editor, getSceneController(editor), params);
      } catch (err) {
        return { result: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'terrain_sample_height':
      return sampleTerrainHeight(getSceneController(editor), params);
    case 'nav_build':
      try {
        return await buildSceneNavMeshes(getSceneController(editor), params);
      } catch (err) {
        return { results: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'nav_query':
      try {
        return await queryNavigation(getSceneController(editor), params);
      } catch (err) {
        return { err: `${err instanceof Error ? err.message : err}` };
      }
    case 'sdf_bake':
      try {
        return await bakeMeshSDFs(getSceneController(editor), params);
      } catch (err) {
        return { results: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'sdf_sample':
      try {
        return await sampleGlobalSDF(getSceneController(editor), params);
      } catch (err) {
        return { distances: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'gi_probe_query':
      try {
        return await queryGIProbes(getSceneController(editor), params);
      } catch (err) {
        return { probes: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'water_interaction':
      return await editWaterInteraction(getSceneController(editor), params);
    case 'editor_frame_timing':
      return await measureFrameTiming(params);
    case 'scene_visibility_stats':
      return await measureSceneVisibility(editor);
    case 'camera_exposure_meter':
      return await meterCameraExposure(editor, params);
    case 'shadow_cache_stats':
      return await measureShadowCache(editor, params);
    case 'sdf_debug_slice':
      try {
        return setSDFDebugSlice(getSceneController(editor), params);
      } catch (err) {
        return {
          node_id: null,
          err:
            err instanceof Error
              ? `${err.message}
${err.stack}`
              : `${err}`
        };
      }
    case 'sdf_stats':
      return getSceneSDFStats(getSceneController(editor), params);
    case 'sdf_debug_view':
      return setSDFDebugView(getSceneController(editor), params);
    case 'gi_stats':
      return getGIStats(getSceneController(editor), params);
    case 'pipeline_recorder':
      return runPipelineRecorder(params);
    case 'pipeline_cache':
      return runPipelineCache(params);
    case 'gi_voxel_query':
      try {
        return await queryGIVoxels(getSceneController(editor), params);
      } catch (err) {
        return { samples: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'sdf_query':
      try {
        return await queryMeshSDF(getSceneController(editor), params);
      } catch (err) {
        return { distances: null, err: `${err instanceof Error ? err.message : err}` };
      }
    case 'terrain_set_detail_layers':
      return setTerrainDetailLayers(getSceneController(editor), params);
    case 'terrain_set_grass_layers':
      return setTerrainGrassLayers(getSceneController(editor), params);
    case 'terrain_remove_grass_layer':
      return removeTerrainGrassLayer(getSceneController(editor), params);
    case 'primitive_export_glb':
      return exportPrimitiveGlb(params);
    case 'model_generate_status': {
      const jobId = typeof params.job_id === 'string' ? params.job_id.trim() : '';
      if (!jobId) {
        return {
          job: null,
          err: 'model_generate_status requires `job_id`, returned by model_generate_begin'
        };
      }
      return serializeGeneratedModelJob(generatedModelJobs.get(jobId));
    }
    case 'model_generate_cancel': {
      const jobId = typeof params.job_id === 'string' ? params.job_id.trim() : '';
      if (!jobId) {
        return {
          jobId: null,
          status: null,
          err: 'model_generate_cancel requires `job_id`, returned by model_generate_begin'
        };
      }
      return cancelGeneratedModelJob(jobId);
    }
    case 'mesh_load_from_asset': {
      try {
        const info = await ProjectService.getCurrentProjectInfo();
        if (!info) {
          return {
            node_id: null,
            err: 'No project is currently opened; create or open a project first'
          };
        }
        const scene = getScene(editor);
        if (!scene) {
          return {
            node_id: null,
            err: 'No scene is currently opened; create or open a scene before loading a mesh'
          };
        }
        if (typeof params.path !== 'string' || !params.path) {
          return {
            node_id: null,
            err: 'mesh_load_from_asset requires `path`, the asset file VFS path under /assets'
          };
        }
        const stat = await ProjectService.VFS.stat(params.path);
        if (!stat) {
          return {
            node_id: null,
            err: `Asset file not found: ${params.path}`
          };
        }
        if (!stat.isFile) {
          return {
            node_id: null,
            err: `Asset path is not a file: ${params.path}`
          };
        }
        if (guessMimeType(params.path) !== mimeTypeOf('.zprefab')) {
          return {
            node_id: null,
            err: `Unsupported asset type for mesh_load_from_asset, expected a .zprefab prefab JSON file: ${params.path}`
          };
        }
        const prefabPath = params.path as string;
        const node = await executeSceneCommand(
          editor,
          new NodeCreateCommand(scene, `Add ${PathUtils.basename(prefabPath)}`, () =>
            getEngine().resourceManager.instantiatePrefab(scene.rootNode, prefabPath)
          )
        );
        return {
          node_id: mcpNodeId(node),
          err: null
        };
      } catch (err) {
        return {
          node_id: null,
          err: `${err}`
        };
      }
    }
    case 'node_create': {
      try {
        const controller = getSceneController(editor);
        const scene = controller?.model?.scene ?? null;
        if (!controller || !scene) {
          return {
            node_id: null,
            err: 'No scene is currently opened; create or open a scene before creating a node'
          };
        }
        let parentId: string = params.parent_id;
        if (parentId !== undefined) {
          if (typeof parentId !== 'string' || !parentId.trim()) {
            return {
              node_id: null,
              err: 'node_create `parent_id` must be a non-empty scene node id when provided'
            };
          }
          parentId = parentId.trim();
        }
        const parent = parentId ? getNode(editor, parentId) : { node: scene.rootNode, err: null };
        if (parent.err) {
          return {
            node_id: null,
            err: parent.err
          };
        }
        const nodeClass =
          typeof params.class === 'string' && params.class.trim() ? params.class.trim() : 'SceneNode';
        const ctor = creatableNodeClasses[nodeClass];
        if (!ctor) {
          return {
            node_id: null,
            err: `node_create \`class\` must be one of ${Object.keys(creatableNodeClasses).join(', ')}`
          };
        }
        let position: Vector3 | undefined;
        if (params.position !== undefined) {
          const parsed = parseNumberArray(params.position, 'position', 3, [0, 0, 0]);
          if (parsed.err) {
            return {
              node_id: null,
              err: parsed.err
            };
          }
          position = new Vector3(parsed.value![0], parsed.value![1], parsed.value![2]);
        }
        const name = typeof params.name === 'string' ? params.name.trim() : '';
        // Built as the Add menu builds it, default name included, in one undoable step with the
        // sun flag, so that comes back on redo too
        const node = await executeSceneCommand(
          editor,
          new NodeCreateCommand(scene, `Add ${nodeClass}`, async () => {
            const node = new ctor(scene);
            node.parent = parent.node;
            if (position) {
              node.position.set(position);
            }
            if (name) {
              node.name = name;
            } else {
              ensureNodeDefaultName(node, getDefaultNodeNameFromCtor(ctor));
            }
            if (node instanceof DirectionalLight) {
              // Like the Add menu, but keep an existing sun light as the sun
              let hasSun = false;
              scene.rootNode.iterate((n) => {
                hasSun ||= n !== node && n instanceof DirectionalLight && n.sunLight;
                return false;
              });
              if (!hasSun) {
                node.sunLight = true;
              }
            }
            return node;
          })
        );
        // Its editor proxy (light/camera gizmo) right away, like a node placed by hand
        controller.view.createEditorProxy().createProxy(node);
        eventBus.dispatchEvent('scene_changed');
        return {
          node_id: mcpNodeId(node),
          name: node.name,
          err: null
        };
      } catch (err) {
        return {
          node_id: null,
          err: `${err}`
        };
      }
    }
    case 'mesh_create': {
      const primitiveRef = new DRef<Primitive>();
      const materialRef = new DRef<Material>();
      try {
        const scene = getScene(editor);
        if (!scene) {
          return {
            mesh_id: null,
            err: 'No scene is currently opened; create or open a scene before creating a mesh'
          };
        }
        let parentId: string = params.parent_id;
        if (parentId !== undefined) {
          if (typeof parentId !== 'string' || !parentId.trim()) {
            return {
              mesh_id: null,
              err: 'mesh_create `parent_id` must be a non-empty scene node id when provided'
            };
          }
          parentId = parentId.trim();
        }
        const parent = parentId ? getNode(editor, parentId) : { node: scene.rootNode, err: null };
        if (parent.err) {
          return {
            mesh_id: null,
            err: parent.err
          };
        }
        let primitivePath: string = params.primitive_path;
        if (typeof primitivePath !== 'string' || !primitivePath.trim()) {
          return {
            mesh_id: null,
            err: 'mesh_create requires `primitive_path`, for example /assets/generated/model.zmsh'
          };
        }
        primitivePath = primitivePath.trim();
        const primitive = await getEngine().resourceManager.fetchPrimitive(primitivePath);
        if (!primitive) {
          return {
            mesh_id: null,
            err: `Cannot load primitive asset for mesh_create: ${primitivePath}`
          };
        }
        primitiveRef.set(primitive);
        let materialPath: string = params.material_path;
        if (typeof materialPath !== 'string' || !materialPath.trim()) {
          return {
            mesh_id: null,
            err: 'mesh_create requires `material_path`, for example /assets/materials/mat.zmtl'
          };
        }
        materialPath = materialPath.trim();
        const material = await getEngine().resourceManager.fetchMaterial(materialPath);
        if (!material) {
          return {
            mesh_id: null,
            err: `Cannot load material asset for mesh_create: ${materialPath}`
          };
        }
        materialRef.set(material);
        const mesh = await executeSceneCommand(
          editor,
          new NodeCreateCommand(scene, 'Create mesh', async () => {
            const mesh = new Mesh(scene, primitive, material);
            mesh.parent = parent.node;
            return mesh;
          })
        );
        return {
          mesh_id: mcpNodeId(mesh),
          err: null
        };
      } catch (err) {
        return {
          mesh_id: null,
          err: `${err}`
        };
      } finally {
        primitiveRef.dispose();
        materialRef.dispose();
      }
    }
    case 'mesh_get_material': {
      try {
        let meshId: string = params.mesh_id;
        if (typeof meshId !== 'string' || !meshId.trim()) {
          return {
            material_path: null,
            err: 'mesh_get_material requires `mesh_id`, the persistent id of a Mesh node'
          };
        }
        const node = getNode<Mesh>(editor, meshId.trim());
        if (node.err) {
          return {
            material_path: null,
            err: node.err
          };
        }
        const materialPath = getEngine().resourceManager.getAssetId(node.node.material?.coreMaterial);
        return {
          material_path: materialPath,
          err: null
        };
      } catch (err) {
        return {
          err: `${err}`
        };
      }
    }
    case 'mesh_set_material': {
      try {
        let meshId: string = params.mesh_id;
        if (typeof meshId !== 'string' || !meshId.trim()) {
          return {
            err: 'mesh_set_material requires `mesh_id`, the persistent id of a Mesh node'
          };
        }
        const node = getNode<Mesh>(editor, meshId.trim());
        if (node.err) {
          return {
            err: node.err
          };
        }
        let materialPath: string = params.material_path;
        if (typeof materialPath !== 'string' || !materialPath.trim()) {
          return {
            err: 'mesh_set_material requires `material_path`, for example /assets/materials/mat.zmtl'
          };
        }
        materialPath = ProjectService.VFS.normalizePath(materialPath);
        const material = await getEngine().resourceManager.fetchMaterial(materialPath);
        if (!material) {
          return {
            err: `Cannot load material asset for mesh_set_material: ${materialPath}`
          };
        }
        await executeSceneCommand(
          editor,
          new SnapshotCommand({
            desc: `Set material of ${node.node.name || 'mesh'}`,
            resolve: nodeResolver(node.node),
            capture: (mesh: Mesh) => new DRef(mesh.material),
            restore: (mesh: Mesh, ref) => {
              mesh.material = ref.get();
            },
            change: (mesh: Mesh) => {
              mesh.material = material;
            },
            release: (ref) => ref.dispose()
          })
        );
        return {
          err: null
        };
      } catch (err) {
        return {
          err: `${err}`
        };
      }
    }
    case 'mesh_get_primitive': {
      try {
        let meshId: string = params.mesh_id;
        if (typeof meshId !== 'string' || !meshId.trim()) {
          return {
            primitive_path: null,
            err: 'mesh_get_primitive requires `mesh_id`, the persistent id of a Mesh node'
          };
        }
        const node = getNode<Mesh>(editor, meshId.trim());
        if (node.err) {
          return {
            primitive_path: null,
            err: node.err
          };
        }
        const primitivePath = getEngine().resourceManager.getAssetId(node.node.primitive);
        return {
          primitive_path: primitivePath,
          err: null
        };
      } catch (err) {
        return {
          err: `${err}`
        };
      }
    }
    case 'mesh_set_primitive': {
      try {
        let meshId: string = params.mesh_id;
        if (typeof meshId !== 'string' || !meshId.trim()) {
          return {
            err: 'mesh_set_primitive requires `mesh_id`, the persistent id of a Mesh node'
          };
        }
        const node = getNode<Mesh>(editor, meshId.trim());
        if (node.err) {
          return {
            err: node.err
          };
        }
        let primitivePath: string = params.primitive_path;
        if (typeof primitivePath !== 'string' || !primitivePath.trim()) {
          return {
            err: 'mesh_set_primitive requires `primitive_path`, for example /assets/generated/model.zmsh'
          };
        }
        primitivePath = ProjectService.VFS.normalizePath(primitivePath);
        const primitive = await getEngine().resourceManager.fetchPrimitive(primitivePath);
        if (!primitive) {
          return {
            err: `Cannot load primitive asset for mesh_set_primitive: ${primitivePath}`
          };
        }
        await executeSceneCommand(
          editor,
          new SnapshotCommand({
            desc: `Set primitive of ${node.node.name || 'mesh'}`,
            resolve: nodeResolver(node.node),
            capture: (mesh: Mesh) => new DRef(mesh.primitive),
            restore: (mesh: Mesh, ref) => {
              mesh.primitive = ref.get();
            },
            change: (mesh: Mesh) => {
              mesh.primitive = primitive;
            },
            release: (ref) => ref.dispose()
          })
        );
        return {
          err: null
        };
      } catch (err) {
        return {
          err: `${err}`
        };
      }
    }
    case 'asset_get_root_directory': {
      try {
        const info = await ProjectService.getCurrentProjectInfo();
        if (!info) {
          return {
            root: null,
            err: 'No project is currently opened; create or open a project first'
          };
        }
        return {
          root: '/assets',
          err: null
        };
      } catch (err) {
        return {
          root: null,
          err: `${err}`
        };
      }
    }
    case 'asset_get_builtin_materials': {
      try {
        const info = await ProjectService.getCurrentProjectInfo();
        if (!info) {
          return {
            material_list: null,
            err: 'No project is currently opened; create or open a project first'
          };
        }
        return {
          material_list: [
            {
              path: '/assets/@builtins/materials/blinnphong.zmtl',
              type: 'blinnphong',
              immutable: true
            },
            {
              path: '/assets/@builtins/materials/lambert.zmtl',
              type: 'lambert',
              immutable: true
            },
            {
              path: '/assets/@builtins/materials/pbr_metallic_roughness.zmtl',
              type: 'pbr_metallic_roughness',
              immutable: true
            },
            {
              path: '/assets/@builtins/materials/pbr_specular_glossiness.zmtl',
              type: 'pbr_specular_glossiness',
              immutable: true
            },
            {
              path: '/assets/@builtins/materials/openpbr.zmtl',
              type: 'openpbr',
              immutable: true
            },
            {
              path: '/assets/@builtins/materials/openpbr_glass.zmtl',
              type: 'openpbr_glass',
              immutable: true
            },
            {
              path: '/assets/@builtins/materials/sprite_std.zmtl',
              type: 'sprite_standard',
              immutable: true
            },
            {
              path: '/assets/@builtins/materials/unlit.zmtl',
              type: 'unlit',
              immutable: true
            },
            {
              path: '/assets/@builtins/materials/hair.zmtl',
              type: 'hair',
              immutable: true
            }
          ],
          err: null
        };
      } catch (err) {
        return {
          material_list: null,
          err: `${err}`
        };
      }
    }
    case 'asset_get_builtin_primitives': {
      try {
        const info = await ProjectService.getCurrentProjectInfo();
        if (!info) {
          return {
            primitive_list: null,
            err: 'No project is currently opened; create or open a project first'
          };
        }
        return {
          primitive_list: [
            {
              path: '/assets/@builtins/primitives/box.zmsh',
              type: 'box'
            },
            {
              path: '/assets/@builtins/primitives/sphere.zmsh',
              type: 'sphere'
            },
            {
              path: '/assets/@builtins/primitives/capsule.zmsh',
              type: 'capsule'
            },
            {
              path: '/assets/@builtins/primitives/cylinder.zmsh',
              type: 'cylinder'
            },
            {
              path: '/assets/@builtins/primitives/plane.zmsh',
              type: 'plane'
            },
            {
              path: '/assets/@builtins/primitives/tetrahedron.zmsh',
              type: 'tetrahedron'
            },
            {
              path: '/assets/@builtins/primitives/torus.zmsh',
              type: 'torus'
            }
          ],
          err: null
        };
      } catch (err) {
        return {
          primitive_list: null,
          err: `${err}`
        };
      }
    }
    case 'material_create': {
      try {
        const info = await ProjectService.getCurrentProjectInfo();
        if (!info) {
          return {
            path: null,
            err: 'No project is currently opened; create or open a project first'
          };
        }
        let path: string = params.directory;
        if (typeof path !== 'string' || !path) {
          return {
            path: null,
            err: 'material_create requires `directory`, for example /assets/materials'
          };
        }
        path = ProjectService.VFS.normalizePath(path);
        if (path !== '/assets' && !path.startsWith('/assets/')) {
          return {
            path: null,
            err: `material_create directory must be under /assets: ${path}`
          };
        }
        if (path.startsWith('/assets/@builtins/')) {
          return {
            path: null,
            err: `Cannot create material in read-only built-in asset directory: ${path}`
          };
        }
        if (typeof params.class !== 'string' || !params.class) {
          return {
            path: null,
            err: 'material_create requires `class`, for example PBRMetallicRoughnessMaterial'
          };
        }
        if (!builtinMaterials[params.class]) {
          return {
            path: null,
            err: `Unsupported material class: ${params.class}. Valid classes: ${Object.keys(builtinMaterials).join(', ')}`
          };
        }
        if (typeof params.name !== 'string' || !params.name.trim()) {
          return {
            path: null,
            err: 'material_create requires `name`, for example car_body.zmtl'
          };
        }
        if (params.overwrite !== undefined && typeof params.overwrite !== 'boolean') {
          return {
            path: null,
            err: 'material_create `overwrite` must be a boolean when provided'
          };
        }
        let filename = params.name.trim() as string;
        if (!filename.endsWith('.zmtl')) {
          filename = filename.endsWith('.') ? `${filename}zmtl` : `${filename}.zmtl`;
        }
        const srcPath = builtinMaterials[params.class];
        const dstPath = await ProjectService.VFS.join(path, filename);
        if (!(await ProjectService.VFS.exists(path))) {
          await ProjectService.VFS.makeDirectory(path, true);
        }
        const occupied = occupiedPathError(dstPath);
        if (occupied) {
          return { path: null, err: occupied };
        }
        const stat = (await ProjectService.VFS.exists(dstPath))
          ? await ProjectService.VFS.stat(dstPath)
          : null;
        if (stat?.isDirectory) {
          return {
            path: null,
            err: `${dstPath} is a directory and cannot be overwritten`
          };
        }
        if (stat?.isFile && !params.overwrite) {
          return {
            path: null,
            err: `${dstPath} already exists`
          };
        }
        await copyAssetFile(srcPath, dstPath, { overwrite: true });
        return {
          path: dstPath,
          err: null
        };
      } catch (err) {
        return {
          path: null,
          err: `${err}`
        };
      }
    }
    case 'material_clone': {
      try {
        const info = await ProjectService.getCurrentProjectInfo();
        if (!info) {
          return {
            err: 'No project is currently opened; create or open a project first'
          };
        }
        let srcPath: string = params.src_path;
        if (typeof srcPath !== 'string' || !srcPath) {
          return {
            err: 'material_clone requires `src_path`, for example /assets/@builtins/unlit.zmtl'
          };
        }
        srcPath = ProjectService.VFS.normalizePath(srcPath);
        let dstPath: string = params.dst_path;
        if (typeof dstPath !== 'string' || !dstPath) {
          return {
            err: 'material_clone requires `dst_path`, for example /assets/new_material.zmtl'
          };
        }
        await copyAssetFile(srcPath, dstPath, { overwrite: true });
        return {
          err: null
        };
      } catch (err) {
        return {
          path: null,
          err: `${err}`
        };
      }
    }
    case 'asset_read_file': {
      try {
        const info = await ProjectService.getCurrentProjectInfo();
        if (!info) {
          return {
            result: null,
            err: 'No project is currently opened; create or open a project first'
          };
        }
        if (typeof params.path !== 'string' || !params.path) {
          return {
            result: null,
            err: 'asset_read_file requires `path`, the asset file VFS path under /assets'
          };
        }
        const encoding = params.encoding ?? 'utf8';
        if (encoding !== 'utf8' && encoding !== 'binary') {
          return {
            result: null,
            err: 'asset_read_file `encoding` must be `utf8` or `binary`'
          };
        }
        const stat = await ProjectService.VFS.stat(params.path);
        if (!stat) {
          return {
            result: null,
            err: `Asset file not found: ${params.path}`
          };
        }
        if (!stat.isFile) {
          return {
            result: null,
            err: `Asset path is not a file: ${params.path}`
          };
        }
        const content = await ProjectService.VFS.readFile(params.path, { encoding });
        return {
          result:
            encoding === 'utf8'
              ? (content as string)
              : uint8ArrayToBase64(new Uint8Array(content as ArrayBuffer)),
          err: null
        };
      } catch (err) {
        return {
          result: null,
          err: `${err}`
        };
      }
    }
    case 'asset_write_file': {
      try {
        const info = await ProjectService.getCurrentProjectInfo();
        if (!info) {
          return {
            err: 'No project is currently opened; create or open a project first'
          };
        }
        if (typeof params.path !== 'string' || !params.path) {
          return {
            err: 'asset_write_file requires `path`, the asset file VFS path under /assets'
          };
        }
        const encoding = params.encoding ?? 'utf8';
        if (encoding !== 'utf8' && encoding !== 'binary') {
          return {
            err: 'asset_write_file `encoding` must be `utf8` or `binary`'
          };
        }
        if (typeof params.content !== 'string') {
          return {
            err: 'asset_write_file requires `content` as a string; use base64 text when encoding is binary'
          };
        }
        const content = encoding === 'utf8' ? params.content : base64ToUint8Array(params.content).buffer;
        await writeAsset(params.path, content);
        return {
          err: null
        };
      } catch (err) {
        return {
          result: null,
          err: `${err}`
        };
      }
    }
    case 'asset_move':
    case 'asset_copy':
    case 'asset_delete':
    case 'asset_get_redirects':
    case 'asset_sync_references':
    case 'asset_check_links':
      return await callAssetReferenceTool(editor, method, params);
    case 'asset_search':
      return await searchAssets(params);
    case 'asset_info':
      return await getAssetInfo(params);
    case 'texture_generate':
      return await generateTexture(params);
    case 'audio_get_info':
    case 'audio_pack_bank':
    case 'audio_set_compression':
      // Cue fields are given as they are in the file
      return new VerbatimJson((await callAudioTool(method, params)) as JsonValue);
    case 'ui_create':
    case 'ui_get_tree':
    case 'ui_edit':
    case 'ui_undo':
    case 'ui_get_classes':
    case 'ui_screenshot':
    case 'ui_check':
    case 'atlas_create':
    case 'atlas_get':
    case 'atlas_edit':
    case 'language_get':
    case 'language_edit':
      // Names of properties are given as the tools take them
      return new VerbatimJson((await callUITool(method, params)) as JsonValue);
    case 'asset_read_directory': {
      try {
        const info = await ProjectService.getCurrentProjectInfo();
        if (!info) {
          return {
            result: null,
            err: 'No project is currently opened; create or open a project first'
          };
        }
        if (typeof params.path !== 'string' || !params.path) {
          return {
            result: null,
            err: 'asset_read_directory requires `path`, the asset directory VFS path under /assets'
          };
        }
        if (params.recursive !== undefined && typeof params.recursive !== 'boolean') {
          return {
            result: null,
            err: 'asset_read_directory `recursive` must be a boolean when provided'
          };
        }
        if (params.pattern !== undefined && typeof params.pattern !== 'string') {
          return {
            result: null,
            err: 'asset_read_directory `pattern` must be a string when provided'
          };
        }
        const stat = await ProjectService.VFS.stat(params.path);
        if (!stat) {
          return {
            result: null,
            err: `Asset directory not found: ${params.path}`
          };
        }
        if (!stat.isDirectory) {
          return {
            result: null,
            err: `Asset path is not a directory: ${params.path}`
          };
        }
        const entries = await ProjectService.VFS.readDirectory(params.path, {
          recursive: params.recursive,
          pattern: params.pattern
        });
        return {
          result:
            typeof params.pattern === 'string'
              ? entries.filter((entry) => matchesGlobPattern(entry.path, params.pattern))
              : entries,
          err: null
        };
      } catch (err) {
        return {
          result: null,
          err: `${err}`
        };
      }
    }
    case 'material_get_properties': {
      const info = await ProjectService.getCurrentProjectInfo();
      if (!info) {
        return {
          values: null,
          err: 'No project is currently opened; create or open a project first'
        };
      }
      const materialRef = new DRef<Material>();
      try {
        let path = params.path as string;
        if (typeof path !== 'string' || !path.trim()) {
          return {
            values: null,
            err: 'material_get_properties requires `path`, the material asset VFS path'
          };
        }
        path = path.trim();
        const properties = params.properties as string[];
        if (!Array.isArray(properties) || properties.some((val) => typeof val !== 'string')) {
          return {
            values: null,
            err: 'material_get_properties requires `properties` as an array of material property names'
          };
        }
        const material = await getEngine().resourceManager.fetchMaterial(path);
        if (!material) {
          return {
            values: null,
            err: `Cannot load material asset for material_get_properties: ${path}`
          };
        }
        materialRef.set(material);
        const materialClass = getEngine().resourceManager.getClassByObject(material);
        if (!materialClass) {
          return {
            values: null,
            err: `Cannot resolve material class for asset: ${path}`
          };
        }
        const values: (number[] | number | boolean | string | null)[] = [];
        const props = getEngine().resourceManager.getAllPropertiesByClass(materialClass);
        for (const p of properties) {
          let propertyName = p as string;
          const prop = props.find((prop) => prop.name === propertyName);
          if (!prop) {
            return {
              values: null,
              err: `Unknown material property "${propertyName}" for ${path}. Use material_get_property_list first and pass one of its property_name/name values.`
            };
          }
          if (!prop.get) {
            return {
              values: null,
              err: `No getter for property ${prop.name}`
            };
          }
          if (prop.type === 'object_array') {
            return {
              values: null,
              err: `material_get_properties does not support object_array property "${prop.name}"`
            };
          }
          // Not applicable as the material is, such as the sampler settings of an
          // empty texture slot, whose getter has no texture to read them from
          if (prop.isValid && !prop.isValid.call(material)) {
            values.push(null);
            continue;
          }
          const value: PropertyValue = {
            num: [0, 0, 0, 0],
            str: ['', '', '', ''],
            bool: [false, false, false, false],
            object: []
          };
          prop.get.call(material, value as any);
          if (prop.type === 'bool') {
            values.push(value.bool[0]);
          } else if (prop.type === 'object' || prop.type === 'string') {
            values.push(value.str[0]);
          } else if (prop.type === 'float' || prop.type === 'int') {
            values.push(value.num[0]);
          } else if (prop.type === 'vec2' || prop.type === 'int2') {
            values.push(value.num.slice(0, 2));
          } else if (prop.type === 'vec3' || prop.type === 'int3' || prop.type === 'rgb') {
            values.push(value.num.slice(0, 3));
          } else if (prop.type === 'vec4' || prop.type === 'int4' || prop.type === 'rgba') {
            values.push(value.num);
          } else {
            return {
              values: null,
              err: `material_get_properties does not support property "${prop.name}" of type ${prop.type}`
            };
          }
        }
        return {
          values,
          err: null
        };
      } catch (err) {
        return {
          values: null,
          err: `${err}`
        };
      } finally {
        materialRef.dispose();
      }
    }
    case 'material_set_properties': {
      let file: AssetFile | null = null;
      const materialRef = new DRef<Material>();
      try {
        const info = await ProjectService.getCurrentProjectInfo();
        if (!info) {
          return {
            err: 'No project is currently opened; create or open a project first'
          };
        }
        let path = params.path as string;
        if (typeof path !== 'string' || !path.trim()) {
          return {
            err: 'material_set_properties requires `path`, the material asset VFS path'
          };
        }
        path = ProjectService.VFS.normalizePath(path.trim());
        if (path.startsWith('/assets/@builtins')) {
          return {
            err: 'Builtin materials are not modifierable, use `material_clone` first'
          };
        }
        const properties = params.properties as { property_name: string; value: unknown }[];
        if (!Array.isArray(properties)) {
          return {
            err: 'material_set_properties requires `properties` as an array of { property_name, value } objects'
          };
        }
        const material = await getEngine().resourceManager.fetchMaterial(path);
        if (!material) {
          return {
            err: `Cannot load material asset for material_set_properties: ${path}`
          };
        }
        materialRef.set(material);
        file = AssetFile.open(path);
        const json = JSON.parse(await file.readText());
        const materialClass = getEngine().resourceManager.getClassByObject(material);
        if (!materialClass) {
          return {
            err: `Cannot resolve material class for asset: ${path}`
          };
        }
        const err = await applyPropertyUpdates(material, 'material', properties, async () => {
          json.data = await getEngine().resourceManager.serializeObject(material);
          await file!.write(JSON.stringify(json, null, 2));
        });
        if (!err) {
          // The scene may draw other copies of this asset (loaded through another VFS scope, or
          // before a reload); the material editors push their edits to them the same way
          getEngine().resourceManager.syncMaterialReferences(material);
        }
        return { err };
      } catch (err) {
        return {
          err: `${err}`
        };
      } finally {
        file?.dispose();
        materialRef.dispose();
      }
    }
    case 'getScenePropertyList': {
      try {
        const props = getEngine().resourceManager.getAllPropertiesByClass(
          getEngine().resourceManager.getClassByConstructor(Scene)
        );
        return listEditableProperties(props, params, getScene(editor));
      } catch (err) {
        return {
          propertyList: null,
          err: `${err}`
        };
      }
    }
    case 'scene_get_properties': {
      try {
        const scene = getScene(editor);
        if (!scene) {
          return {
            values: null,
            err: 'No scene is currently opened; create or open a scene first'
          };
        }
        const properties = params.properties as string[];
        if (!Array.isArray(properties)) {
          return {
            values: null,
            err: 'scene_get_properties requires `properties` as an array of scene property names'
          };
        }
        const values: (number[] | number | boolean | string)[] = [];
        const props = getObjectEditableProperties(scene);
        for (const propertyName of properties) {
          const resolved = findEditableProperty(props, propertyName, 'scene', 'scene_get_property_list');
          if (resolved.err) {
            return {
              values: null,
              err: resolved.err
            };
          }
          const serialized = serializeEditablePropertyValue(resolved.prop, scene);
          if (serialized.err) {
            return {
              values: null,
              err: serialized.err
            };
          }
          values.push(serialized.value as number[] | number | boolean | string);
        }
        return {
          values,
          err: null
        };
      } catch (err) {
        return {
          values: null,
          err: `${err}`
        };
      }
    }
    case 'scene_set_properties': {
      try {
        const scene = getScene(editor);
        if (!scene) {
          return {
            err: 'No scene is currently opened; create or open a scene first'
          };
        }
        const properties = params.properties as { property_name: string; value: unknown }[];
        if (!Array.isArray(properties)) {
          return {
            err: 'scene_set_properties requires `properties` as an array of { property_name, value } objects'
          };
        }
        const { planned, err } = planPropertyUpdates(scene, 'scene', properties);
        if (!planned) {
          return { err };
        }
        await executeSceneCommand(
          editor,
          new PropertyUpdatesCommand(() => scene, planned, describePropertyEdit('scene', planned.names))
        );
        eventBus.dispatchEvent('refresh_properties');
        eventBus.dispatchEvent('scene_changed');
        return {
          err: null
        };
      } catch (err) {
        return {
          err: `${err}`
        };
      }
    }
    case 'getMaterialPropertyList': {
      const materialRef = new DRef<Material>();
      let path = params.path as string;
      if (typeof path !== 'string' || !path.trim()) {
        return {
          propertyList: null,
          err: 'getMaterialPropertyList requires `path`, the material asset VFS path'
        };
      }
      path = path.trim();
      try {
        const info = await ProjectService.getCurrentProjectInfo();
        if (!info) {
          return {
            propertyList: null,
            err: 'No project is currently opened; create or open a project first'
          };
        }
        if (!(await ProjectService.VFS.exists(path))) {
          return {
            propertyList: null,
            err: `Material asset file not found: ${path}`
          };
        }
        const content = (await ProjectService.VFS.readFile(path, { encoding: 'utf8' })) as string;
        const json = JSON.parse(content);
        const classname = json.data?.['ClassName'];
        const cls = getEngine()
          .resourceManager.getClasses()
          .find((val) => val.name === classname);
        if (!cls) {
          return {
            propertyList: null,
            err: `Invalid material asset file: expected json.data.ClassName to name a registered material class, got ${String(classname)} at ${path}; root keys: ${Object.keys(json ?? {}).join(', ')}`
          };
        }
        try {
          materialRef.set(await getEngine().resourceManager.fetchMaterial(path));
        } catch {
          // Listed without values
        }
        return listEditableProperties(
          getEngine().resourceManager.getAllPropertiesByClass(cls),
          params,
          materialRef.get()
        );
      } catch (err) {
        return {
          propertyList: null,
          err: `${err}`
        };
      } finally {
        materialRef.dispose();
      }
    }
    case 'getNodePropertyList': {
      const id = params.id as string;
      if (typeof id !== 'string' || !id.trim()) {
        return {
          propertyList: null,
          err: 'getNodePropertyList requires `id`, the persistent id of a scene node'
        };
      }
      const node = getNode(editor, id.trim());
      if (node.err) {
        return {
          propertyList: null,
          err: node.err
        };
      }
      const cls = getEngine().resourceManager.getClassByObject(node.node);
      if (!cls) {
        return {
          propertyList: [],
          err: null
        };
      }
      return listEditableProperties(
        getEngine().resourceManager.getAllPropertiesByClass(cls),
        params,
        node.node
      );
    }
    case 'node_get_properties': {
      try {
        const id = params.id as string;
        if (typeof id !== 'string' || !id.trim()) {
          return {
            values: null,
            err: 'node_get_properties requires `id`, the persistent id of a scene node'
          };
        }
        const node = getNode(editor, id.trim());
        if (node.err) {
          return {
            values: null,
            err: node.err
          };
        }
        const properties = params.properties as string[];
        if (!Array.isArray(properties)) {
          return {
            values: null,
            err: 'node_get_properties requires `properties` as an array of node property names'
          };
        }
        const values: (number[] | number | boolean | string)[] = [];
        const props = getObjectEditableProperties(node.node);
        for (const propertyName of properties) {
          const resolved = findEditableProperty(props, propertyName, 'node', 'node_get_property_list');
          if (resolved.err) {
            return {
              values: null,
              err: resolved.err
            };
          }
          const serialized = serializeEditablePropertyValue(resolved.prop, node.node);
          if (serialized.err) {
            return {
              values: null,
              err: serialized.err
            };
          }
          values.push(serialized.value as number[] | number | boolean | string);
        }
        return {
          values,
          err: null
        };
      } catch (err) {
        return {
          values: null,
          err: `${err}`
        };
      }
    }
    case 'node_set_properties': {
      try {
        const id = params.id as string;
        if (typeof id !== 'string' || !id.trim()) {
          return {
            err: 'node_set_properties requires `id`, the persistent id of a scene node'
          };
        }
        const node = getNode(editor, id.trim());
        if (node.err) {
          return {
            err: node.err
          };
        }
        const properties = params.properties as { property_name: string; value: unknown }[];
        if (!Array.isArray(properties)) {
          return {
            err: 'node_set_properties requires `properties` as an array of { property_name, value } objects'
          };
        }
        const { planned, err } = planPropertyUpdates(node.node, 'node', properties);
        if (!planned) {
          return { err };
        }
        await executeSceneCommand(
          editor,
          new PropertyUpdatesCommand(
            nodeResolver(node.node),
            planned,
            describePropertyEdit(node.node.name || node.node.constructor.name, planned.names)
          )
        );
        eventBus.dispatchEvent('refresh_properties');
        eventBus.dispatchEvent('scene_changed');
        return {
          err: null
        };
      } catch (err) {
        return {
          err: `${err}`
        };
      }
    }
    case 'getScriptContext': {
      const project = await ProjectService.getCurrentProjectInfo();
      if (!project) {
        return {
          project: null,
          scene: null,
          selected_nodes: [],
          host: null,
          attachments: null,
          recommended_script_directory: '/assets/scripts',
          lifecycle: [
            'onCreated',
            'onAttached',
            'onUpdate',
            'onFixedUpdate',
            'onLateUpdate',
            'onDetached',
            'onDestroy'
          ],
          script_base_class: 'RuntimeScript',
          script_prop_decorator: 'scriptProp',
          preferred_imports: ['@zephyr3d/scene', '@zephyr3d/base'],
          err: 'No project is currently opened; create or open a project first'
        };
      }
      const scene = getScene(editor);
      if (!scene) {
        return {
          project: {
            id: project.uuid,
            name: project.name,
            path: project.path ?? null
          },
          scene: null,
          selected_nodes: [],
          host: null,
          attachments: null,
          recommended_script_directory: '/assets/scripts',
          lifecycle: [
            'onCreated',
            'onAttached',
            'onUpdate',
            'onFixedUpdate',
            'onLateUpdate',
            'onDetached',
            'onDestroy'
          ],
          script_base_class: 'RuntimeScript',
          script_prop_decorator: 'scriptProp',
          preferred_imports: ['@zephyr3d/scene', '@zephyr3d/base'],
          err: 'No scene is currently opened; create or open a scene first'
        };
      }
      const target = normalizeScriptToolTarget(params.target);
      const nodeId = typeof params.node_id === 'string' ? params.node_id.trim() : '';
      const resolved = resolveScriptHost(editor, target, nodeId);
      return {
        ...buildScriptContextPayload(editor, scene, resolved.host, resolved.hostType, resolved.selectedNodes),
        err: resolved.err
      };
    }
    case 'listScriptAttachments': {
      const project = await ProjectService.getCurrentProjectInfo();
      if (!project) {
        return {
          host: null,
          attachments: null,
          selected_nodes: [],
          err: 'No project is currently opened; create or open a project first'
        };
      }
      const scene = getScene(editor);
      if (!scene) {
        return {
          host: null,
          attachments: null,
          selected_nodes: [],
          err: 'No scene is currently opened; create or open a scene first'
        };
      }
      const target = normalizeScriptToolTarget(params.target);
      const nodeId = typeof params.node_id === 'string' ? params.node_id.trim() : '';
      const resolved = resolveScriptHost(editor, target, nodeId);
      return {
        host:
          resolved.host && resolved.hostType
            ? serializeScriptHost(editor, resolved.hostType, resolved.host)
            : null,
        attachments: resolved.host ? serializeScriptAttachments(resolved.host) : null,
        selected_nodes: serializeSelectedScriptNodes(scene, resolved.selectedNodes),
        err: resolved.err
      };
    }
    case 'readScriptSource': {
      const info = await ProjectService.getCurrentProjectInfo();
      if (!info) {
        return {
          path: null,
          language: null,
          content: null,
          err: 'No project is currently opened; create or open a project first'
        };
      }
      const normalizedPath = normalizeScriptAssetPath(params.path);
      if (normalizedPath.err) {
        return {
          path: null,
          language: null,
          content: null,
          err: normalizedPath.err
        };
      }
      if (!(await ProjectService.VFS.exists(normalizedPath.path!))) {
        return {
          path: normalizedPath.path,
          language: guessScriptLanguage(normalizedPath.path!),
          content: null,
          err: `Script asset file not found: ${normalizedPath.path}`
        };
      }
      const content = (await ProjectService.VFS.readFile(normalizedPath.path!, {
        encoding: 'utf8'
      })) as string;
      return {
        path: normalizedPath.path,
        language: guessScriptLanguage(normalizedPath.path!),
        content,
        err: null
      };
    }
    case 'writeScriptSource': {
      const info = await ProjectService.getCurrentProjectInfo();
      if (!info) {
        return {
          path: null,
          language: null,
          created: null,
          bytes: null,
          err: 'No project is currently opened; create or open a project first'
        };
      }
      const normalizedPath = normalizeScriptAssetPath(params.path, { requireWritable: true });
      if (normalizedPath.err) {
        return {
          path: null,
          language: null,
          created: null,
          bytes: null,
          err: normalizedPath.err
        };
      }
      if (typeof params.content !== 'string') {
        return {
          path: normalizedPath.path,
          language: guessScriptLanguage(normalizedPath.path!),
          created: null,
          bytes: null,
          err: 'writeScriptSource requires `content` as a string'
        };
      }
      const overwrite = params.overwrite !== false;
      const exists = await ProjectService.VFS.exists(normalizedPath.path!);
      if (exists && !overwrite) {
        return {
          path: normalizedPath.path,
          language: guessScriptLanguage(normalizedPath.path!),
          created: false,
          bytes: null,
          err: `Script asset already exists and overwrite is false: ${normalizedPath.path}`
        };
      }
      const dir = PathUtils.dirname(normalizedPath.path!);
      if (dir && dir !== '.' && dir !== '/') {
        await ProjectService.VFS.makeDirectory(dir, true);
      }
      await writeAsset(normalizedPath.path!, params.content);
      await editor.syncCodeModelToFile(
        normalizedPath.path!,
        params.content,
        guessScriptLanguage(normalizedPath.path!)
      );
      (
        getEngine().scriptingSystem.registry as {
          invalidate?: (moduleId?: string) => void;
        }
      ).invalidate?.();
      notifyScriptPropertiesChanged(false);
      return {
        path: normalizedPath.path,
        language: guessScriptLanguage(normalizedPath.path!),
        created: !exists,
        bytes: new TextEncoder().encode(params.content).byteLength,
        err: null
      };
    }
    case 'diagnoseScriptSource': {
      const info = await ProjectService.getCurrentProjectInfo();
      if (!info) {
        return {
          path: null,
          language: null,
          diagnostics: null,
          summary: null,
          err: 'No project is currently opened; create or open a project first'
        };
      }
      const normalizedPath = normalizeScriptAssetPath(params.path);
      if (normalizedPath.err) {
        return {
          path: null,
          language: null,
          diagnostics: null,
          summary: null,
          err: normalizedPath.err
        };
      }
      const diagnostics = await editor.runScriptDiagnostics(normalizedPath.path!);
      return {
        path: normalizedPath.path,
        ...diagnostics
      };
    }
    case 'attachScriptToNode': {
      const info = await ProjectService.getCurrentProjectInfo();
      if (!info) {
        return {
          host: null,
          attachments: null,
          err: 'No project is currently opened; create or open a project first'
        };
      }
      const nodeId = typeof params.node_id === 'string' ? params.node_id.trim() : '';
      if (!nodeId) {
        return {
          host: null,
          attachments: null,
          err: 'attachScriptToNode requires `node_id`, the persistent id of a scene node'
        };
      }
      const node = getNode(editor, nodeId);
      if (node.err) {
        return {
          host: null,
          attachments: null,
          err: node.err
        };
      }
      const normalizedPath = normalizeScriptAssetPath(params.script_path, { requireWritable: true });
      if (normalizedPath.err) {
        return {
          host: serializeScriptHost(editor, 'node', node.node),
          attachments: serializeScriptAttachments(node.node),
          err: normalizedPath.err
        };
      }
      if (!(await ProjectService.VFS.exists(normalizedPath.path!))) {
        return {
          host: serializeScriptHost(editor, 'node', node.node),
          attachments: serializeScriptAttachments(node.node),
          err: `Script asset file not found: ${normalizedPath.path}`
        };
      }
      const config = normalizeScriptConfigInput(params.config);
      if (config.err) {
        return {
          host: serializeScriptHost(editor, 'node', node.node),
          attachments: serializeScriptAttachments(node.node),
          err: config.err
        };
      }
      await setHostScripts(
        editor,
        node.node,
        attachScriptToList(
          node.node,
          normalizedPath.path!,
          normalizeScriptAttachMode(params.mode),
          config.value,
          Object.prototype.hasOwnProperty.call(params, 'config')
        ),
        `Attach ${PathUtils.basename(normalizedPath.path!)} to ${node.node.name || 'node'}`
      );
      notifyScriptPropertiesChanged(true);
      return {
        host: serializeScriptHost(editor, 'node', node.node),
        attachments: serializeScriptAttachments(node.node),
        err: null
      };
    }
    case 'attachScriptToScene': {
      const info = await ProjectService.getCurrentProjectInfo();
      if (!info) {
        return {
          host: null,
          attachments: null,
          err: 'No project is currently opened; create or open a project first'
        };
      }
      const scene = getScene(editor);
      if (!scene) {
        return {
          host: null,
          attachments: null,
          err: 'No scene is currently opened; create or open a scene first'
        };
      }
      const normalizedPath = normalizeScriptAssetPath(params.script_path, { requireWritable: true });
      if (normalizedPath.err) {
        return {
          host: serializeScriptHost(editor, 'scene', scene),
          attachments: serializeScriptAttachments(scene),
          err: normalizedPath.err
        };
      }
      if (!(await ProjectService.VFS.exists(normalizedPath.path!))) {
        return {
          host: serializeScriptHost(editor, 'scene', scene),
          attachments: serializeScriptAttachments(scene),
          err: `Script asset file not found: ${normalizedPath.path}`
        };
      }
      const config = normalizeScriptConfigInput(params.config);
      if (config.err) {
        return {
          host: serializeScriptHost(editor, 'scene', scene),
          attachments: serializeScriptAttachments(scene),
          err: config.err
        };
      }
      await setHostScripts(
        editor,
        scene,
        attachScriptToList(
          scene,
          normalizedPath.path!,
          normalizeScriptAttachMode(params.mode),
          config.value,
          Object.prototype.hasOwnProperty.call(params, 'config')
        ),
        `Attach ${PathUtils.basename(normalizedPath.path!)} to the scene`
      );
      notifyScriptPropertiesChanged(true);
      return {
        host: serializeScriptHost(editor, 'scene', scene),
        attachments: serializeScriptAttachments(scene),
        err: null
      };
    }
    case 'detachScriptAttachment': {
      const info = await ProjectService.getCurrentProjectInfo();
      if (!info) {
        return {
          host: null,
          attachments: null,
          removed_count: 0,
          err: 'No project is currently opened; create or open a project first'
        };
      }
      const scene = getScene(editor);
      if (!scene) {
        return {
          host: null,
          attachments: null,
          removed_count: 0,
          err: 'No scene is currently opened; create or open a scene first'
        };
      }
      const target = normalizeScriptToolTarget(params.target);
      const nodeId = typeof params.node_id === 'string' ? params.node_id.trim() : '';
      const resolved = resolveScriptHost(editor, target, nodeId);
      if (resolved.err || !resolved.host || !resolved.hostType) {
        return {
          host: null,
          attachments: null,
          removed_count: 0,
          err: resolved.err
        };
      }
      const attachments = cloneScriptAttachments(resolved.host);
      let removedCount = 0;
      let nextAttachments: ScriptAttachment[];
      if (params.all === true && !Object.prototype.hasOwnProperty.call(params, 'script_path')) {
        removedCount = attachments.length;
        nextAttachments = [];
      } else if (Number.isInteger(params.index)) {
        const index = Number(params.index);
        if (index < 0 || index >= attachments.length) {
          return {
            host: serializeScriptHost(editor, resolved.hostType, resolved.host),
            attachments: serializeScriptAttachments(resolved.host),
            removed_count: 0,
            err: `Script attachment index is out of range: ${index}`
          };
        }
        attachments.splice(index, 1);
        removedCount = 1;
        nextAttachments = attachments;
      } else {
        const normalizedPath = normalizeScriptAssetPath(params.script_path);
        if (normalizedPath.err) {
          return {
            host: serializeScriptHost(editor, resolved.hostType, resolved.host),
            attachments: serializeScriptAttachments(resolved.host),
            removed_count: 0,
            err:
              typeof params.script_path === 'string' && params.script_path.trim()
                ? normalizedPath.err
                : 'detachScriptAttachment requires index, script_path, or all=true'
          };
        }
        if (params.all === true) {
          nextAttachments = attachments.filter((attachment) => attachment.script !== normalizedPath.path);
          removedCount = attachments.length - nextAttachments.length;
        } else {
          const index = attachments.findIndex((attachment) => attachment.script === normalizedPath.path);
          if (index < 0) {
            return {
              host: serializeScriptHost(editor, resolved.hostType, resolved.host),
              attachments: serializeScriptAttachments(resolved.host),
              removed_count: 0,
              err: `Script attachment not found for path: ${normalizedPath.path}`
            };
          }
          attachments.splice(index, 1);
          removedCount = 1;
          nextAttachments = attachments;
        }
      }
      if (removedCount > 0) {
        await setHostScripts(
          editor,
          resolved.host,
          nextAttachments,
          removedCount === 1 ? 'Detach script' : `Detach ${removedCount} scripts`
        );
      }
      notifyScriptPropertiesChanged(true);
      return {
        host: serializeScriptHost(editor, resolved.hostType, resolved.host),
        attachments: serializeScriptAttachments(resolved.host),
        removed_count: removedCount,
        err: null
      };
    }
    case 'getProjectList': {
      try {
        const list = await ProjectService.listProjects();
        return {
          projects: list.map((val) => ({ name: val.name, id: val.uuid, path: val.path ?? null })),
          err: null
        };
      } catch (err) {
        return {
          projects: null,
          err: `${err}`
        };
      }
    }
    case 'getCurrentProject': {
      return new Promise<{
        projectInfo: {
          name: string;
          id: string;
          path?: string | null;
        } | null;
        err: string | null;
      }>((resolve) => {
        ProjectService.getCurrentProjectInfo()
          .then((info) => {
            if (info) {
              resolve({
                projectInfo: {
                  name: info.name,
                  id: info.uuid,
                  path: info.path ?? null
                },
                err: null
              });
            } else {
              resolve({
                projectInfo: null,
                err: 'No project is currently opened'
              });
            }
          })
          .catch((err) => {
            resolve({
              projectInfo: null,
              err: `${err}`
            });
          });
      });
    }
    case 'createProject': {
      try {
        const name = params?.name as string;
        const path = params?.path as string;
        if (!name) {
          return {
            id: null,
            err: 'createProject requires `name`, the new project display name'
          };
        }
        if (editor.currentProject) {
          const err = await closeCurrentProject(editor, params);
          if (err) {
            return { id: null, err };
          }
        }
        const template =
          typeof params?.template === 'string' && params.template !== 'empty' ? params.template : '';
        const id = await editor.newProject(name, path, { showErrorDialog: false, template });
        if (!id) {
          return { id: null, err: 'Project was not created' };
        }
        const settings = await ProjectService.getCurrentProjectSettings();
        return {
          id,
          template: template || 'empty',
          startupScene: settings?.startupScene ?? null,
          scenePath: getCurrentScenePath(editor) || null,
          err: null
        };
      } catch (err) {
        return {
          id: null,
          err: `${err}`
        };
      }
    }
    case 'openProject': {
      try {
        const id = params?.id as string;
        if (!id) {
          return {
            id: null,
            err: 'openProject requires `id`, the project id returned by project_list'
          };
        }
        if (editor.currentProject) {
          const err = await closeCurrentProject(editor, params);
          if (err) {
            return { id: null, err };
          }
        }
        return await editor.openProject(id);
      } catch (err) {
        return {
          id: null,
          err: `${err}`
        };
      }
    }
    case 'closeProject': {
      try {
        return { err: await closeCurrentProject(editor, params) };
      } catch (err) {
        return {
          err: `${err}`
        };
      }
    }
    case 'exportProject': {
      try {
        const err = await prepareProjectChange(editor, params);
        if (err) {
          return { err };
        }
        return await exportCurrentProjectToMemory(editor);
      } catch (err) {
        return {
          err: `${err}`
        };
      }
    }
    case 'project_get_settings':
      return await getProjectSettingsTool(editor);
    case 'project_set_settings':
      return await setProjectSettingsTool(editor, params);
    case 'project_build': {
      if (!editor.currentProject) {
        return { err: 'No project is open; open or create a project first' };
      }
      // The build reads the saved scene files: the open scene goes in with its changes
      let savedScene: string | null = null;
      const scenePath = getCurrentScenePath(editor);
      if (scenePath && editor.sceneChanged) {
        const status = await saveCurrentScene(editor);
        if (status?.err) {
          return { err: `Saving the scene before building failed: ${status.err}` };
        }
        savedScene = scenePath;
      }
      try {
        await saveAllSessions();
      } catch (err) {
        return { err: `Saving the user interfaces before building failed: ${err}` };
      }
      return await buildProjectTool(editor, params, savedScene);
    }
    case 'deleteProject': {
      try {
        if (!editor.currentProject) {
          return { err: 'No project is currently opened; cannot delete a project' };
        }
        const id = editor.currentProject.uuid;
        const closeErr = await closeCurrentProject(editor, params);
        if (closeErr) {
          return { err: closeErr };
        }
        await editor.deleteProject(id);
        return { err: null };
      } catch (err) {
        return {
          err: `${err}`
        };
      }
    }
    case 'getMaterialClasses': {
      const classes: MaterialClass[] = [
        'UnlitMaterial',
        'LambertMaterial',
        'BlinnMaterial',
        'HairMaterial',
        'StandardSpriteMaterial',
        'PBRMetallicRoughnessMaterial',
        'PBRSpecularGlossinessMaterial',
        'OpenPBRMaterial'
      ];
      return classes;
    }
    case 'getNodeClasses': {
      const classes: NodeClass[] = [
        'SceneNode',
        'Mesh',
        'Water',
        'LocalFogVolume',
        'NavMeshVolume',
        'NavAreaVolume',
        'NavLink',
        'SoundEmitter',
        'BatchGroup',
        'ClipmapTerrain',
        'FoliageSystem',
        'Camera',
        'PerspectiveCamera',
        'OrthoCamera',
        'DirectionalLight',
        'PointLight',
        'SpotLight',
        'RectLight',
        'ParticleSystem',
        'ParticleEmitter',
        'Sprite'
      ];
      return classes;
    }
    case 'camera_get_active': {
      const camera = getActiveCamera(editor);
      if (camera.err) {
        return {
          camera: null,
          transform: null,
          direction: null,
          view_center: null,
          err: camera.err
        };
      }
      return serializeCameraState(editor, camera.camera!);
    }
    case 'camera_set_active': {
      const cameraId = typeof params.camera_id === 'string' ? params.camera_id.trim() : '';
      if (!cameraId) {
        return {
          camera: null,
          transform: null,
          direction: null,
          view_center: null,
          err: 'camera_set_active requires `camera_id`, the persistent id of a camera node'
        };
      }
      const camera = getCameraNode(editor, cameraId);
      if (camera.err) {
        return {
          camera: null,
          transform: null,
          direction: null,
          view_center: null,
          err: camera.err
        };
      }
      const scene = getScene(editor);
      if (camera.camera !== scene.mainCamera) {
        // The cameras by path, so undo finds them after a deletion was undone
        const cameraOf = (node: SceneNode): (() => SceneNode) =>
          node.attached ? nodeResolver(node) : () => node;
        await executeSceneCommand(
          editor,
          new SnapshotCommand({
            desc: `Set active camera ${camera.camera!.name || ''}`.trim(),
            resolve: () => scene,
            capture: (s: Scene) => cameraOf(s.mainCamera),
            restore: (_s: Scene, find) => {
              const err = setSceneMainCamera(editor, find() as Camera);
              if (err) {
                throw new Error(err);
              }
            },
            change: () => {
              const err = setSceneMainCamera(editor, camera.camera!);
              if (err) {
                throw new Error(err);
              }
            }
          })
        );
      } else {
        const err = setSceneMainCamera(editor, camera.camera!);
        if (err) {
          return {
            camera: null,
            transform: null,
            direction: null,
            view_center: null,
            err
          };
        }
      }
      return serializeCameraState(editor, camera.camera!);
    }
    case 'camera_look_at': {
      const cameraId = typeof params.camera_id === 'string' ? params.camera_id.trim() : '';
      const camera = getCameraNode(editor, cameraId);
      if (camera.err) {
        return {
          camera: null,
          transform: null,
          direction: null,
          view_center: null,
          err: camera.err
        };
      }
      const currentWorldPosition = camera.camera!.getWorldPosition();
      const position = parseNumberArray(params.position, 'position', 3, vec3ToArray(currentWorldPosition));
      if (position.err) {
        return {
          camera: null,
          transform: null,
          direction: null,
          view_center: null,
          err: position.err
        };
      }
      const target = parseNumberArray(params.target, 'target', 3);
      if (target.err) {
        return {
          camera: null,
          transform: null,
          direction: null,
          view_center: null,
          err: target.err
        };
      }
      const up = parseNumberArray(params.up, 'up', 3, [0, 1, 0]);
      if (up.err) {
        return {
          camera: null,
          transform: null,
          direction: null,
          view_center: null,
          err: up.err
        };
      }
      const eyeWorld = new Vector3(position.value![0], position.value![1], position.value![2]);
      const targetWorld = new Vector3(target.value![0], target.value![1], target.value![2]);
      const upWorld = new Vector3(up.value![0], up.value![1], up.value![2]);
      if (Vector3.distance(eyeWorld, targetWorld) < 1e-6) {
        return {
          camera: null,
          transform: null,
          direction: null,
          view_center: null,
          err: 'camera_look_at requires `position` and `target` to be different world-space points'
        };
      }
      if (upWorld.magnitude < 1e-6) {
        return {
          camera: null,
          transform: null,
          direction: null,
          view_center: null,
          err: 'camera_look_at requires `up` to be a non-zero world-space vector'
        };
      }
      applyCameraWorldLookAt(editor, camera.camera!, eyeWorld, targetWorld, upWorld);
      return serializeCameraState(editor, camera.camera!, targetWorld);
    }
    case 'createShapeNode': {
      const controller = getSceneController(editor);
      const scene = controller?.model?.scene ?? null;
      if (!controller || !scene) {
        return {
          node: null,
          transform: null,
          err: 'No scene is currently opened; create or open a scene before creating a shape node'
        };
      }
      const shape = String(params.shape ?? '')
        .trim()
        .toLowerCase() as ShapePrimitiveType;
      if (!Object.prototype.hasOwnProperty.call(shapePrimitivePaths, shape)) {
        return {
          node: null,
          transform: null,
          err: `Unsupported shape type: ${params.shape}. Supported shapes: ${Object.keys(shapePrimitivePaths).join(', ')}`
        };
      }
      const parentId = typeof params.parent_id === 'string' ? params.parent_id.trim() : '';
      const parentNode = parentId ? findMcpNode(scene, parentId) : scene.rootNode;
      if (!parentNode) {
        return {
          node: null,
          transform: null,
          err: `Parent node not found in current scene: ${parentId}`
        };
      }
      const position = parseNumberArray(params.position, 'position', 3, [0, 0, 0]);
      if (position.err) {
        return {
          node: null,
          transform: null,
          err: position.err
        };
      }
      const scale = parseNumberArray(params.scale, 'scale', 3, [1, 1, 1]);
      if (scale.err) {
        return {
          node: null,
          transform: null,
          err: scale.err
        };
      }
      const rotation = parseNumberArray(params.rotation, 'rotation', 4, [0, 0, 0, 1]);
      if (rotation.err) {
        return {
          node: null,
          transform: null,
          err: rotation.err
        };
      }
      const name = typeof params.name === 'string' ? params.name.trim() : '';
      const node = await controller.view.cmdManager.execute(
        new AddShapeCommand(
          scene,
          shapePrimitivePaths[shape],
          new Vector3(position.value![0], position.value![1], position.value![2]),
          parentNode,
          name,
          new Vector3(scale.value![0], scale.value![1], scale.value![2]),
          new Quaternion(rotation.value![0], rotation.value![1], rotation.value![2], rotation.value![3])
        )
      );
      if (!node) {
        return {
          node: null,
          transform: null,
          err: `Failed to create shape node: ${shape}`
        };
      }
      eventBus.dispatchEvent('scene_changed');
      return {
        node: {
          id: mcpNodeId(node),
          name: node.name,
          nodeClass: 'Mesh'
        },
        transform: {
          position: [node.position.x, node.position.y, node.position.z],
          scale: [node.scale.x, node.scale.y, node.scale.z],
          rotation: [node.rotation.x, node.rotation.y, node.rotation.z, node.rotation.w]
        },
        err: null
      };
    }
    case 'getNodeClass': {
      if (typeof params.id !== 'string' || !params.id.trim()) {
        return {
          nodeClass: null,
          err: 'getNodeClass requires `id`, the persistent id of a scene node'
        };
      }
      const node = getNode(editor, params.id.trim());
      if (node.err) {
        return {
          nodeClass: null,
          err: node.err
        };
      }
      return {
        nodeClass: getNodeClassName(node.node),
        err: null
      };
    }
    case 'setNodeLocalTransform': {
      const id = params.id as string;
      if (typeof id !== 'string' || !id.trim()) {
        return {
          transform: null,
          err: 'setNodeLocalTransform requires `id`, the persistent id of a scene node'
        };
      }
      const node = getNode(editor, id.trim());
      if (node.err) {
        return {
          transform: null,
          err: node.err
        };
      }
      if (params.position) {
        if (
          !Array.isArray(params.position) ||
          params.position.length !== 3 ||
          params.position.some((val) => typeof val !== 'number')
        ) {
          return {
            transform: null,
            err: 'setNodeLocalTransform `position` must be an array of exactly 3 numbers: [x, y, z]'
          };
        }
      }
      if (params.scale) {
        if (
          !Array.isArray(params.scale) ||
          params.scale.length !== 3 ||
          params.scale.some((val) => typeof val !== 'number')
        ) {
          return {
            transform: null,
            err: 'setNodeLocalTransform `scale` must be an array of exactly 3 numbers: [x, y, z]'
          };
        }
      }
      if (params.rotation) {
        if (
          !Array.isArray(params.rotation) ||
          params.rotation.length !== 4 ||
          params.rotation.some((val) => typeof val !== 'number')
        ) {
          return {
            transform: null,
            err: 'setNodeLocalTransform `rotation` must be a quaternion array of exactly 4 numbers: [x, y, z, w]'
          };
        }
      }
      const oldTransform = {
        position: new Vector3(node.node.position),
        rotation: new Quaternion(node.node.rotation),
        scale: new Vector3(node.node.scale)
      };
      const newTransform = {
        position: params.position
          ? new Vector3(params.position[0], params.position[1], params.position[2])
          : new Vector3(oldTransform.position),
        rotation: params.rotation
          ? new Quaternion(params.rotation[0], params.rotation[1], params.rotation[2], params.rotation[3])
          : new Quaternion(oldTransform.rotation),
        scale: params.scale
          ? new Vector3(params.scale[0], params.scale[1], params.scale[2])
          : new Vector3(oldTransform.scale)
      };
      await executeSceneCommand(
        editor,
        new NodeTransformCommand(
          node.node,
          oldTransform,
          newTransform,
          `Transform ${node.node.name || node.node.constructor.name}`
        )
      );
      return {
        transform: {
          position: [node.node.position.x, node.node.position.y, node.node.position.z],
          scale: [node.node.scale.x, node.node.scale.y, node.node.scale.z],
          rotation: [node.node.rotation.x, node.node.rotation.y, node.node.rotation.z, node.node.rotation.w]
        },
        err: null
      };
    }
    case 'getNodeLocalTransform': {
      const id = params.id as string;
      if (typeof id !== 'string' || !id.trim()) {
        return {
          transform: null,
          err: 'getNodeLocalTransform requires `id`, the persistent id of a scene node'
        };
      }
      const node = getNode(editor, id.trim());
      if (node.err) {
        return {
          transform: null,
          err: node.err
        };
      }
      return {
        transform: {
          position: [node.node.position.x, node.node.position.y, node.node.position.z],
          scale: [node.node.scale.x, node.node.scale.y, node.node.scale.z],
          rotation: [node.node.rotation.x, node.node.rotation.y, node.node.rotation.z, node.node.rotation.w]
        },
        err: null
      };
    }
    case 'getSelectedNodes': {
      const project = await ProjectService.getCurrentProjectInfo();
      if (!project) {
        return {
          nodes: null,
          err: 'No project is currently opened; create or open a project first'
        };
      }
      const scene = getScene(editor);
      if (!scene) {
        return {
          nodes: null,
          err: 'No scene is currently opened; create or open a scene first'
        };
      }
      const nodes = getSceneController(editor)
        .getView()
        .getSelectedSceneNodes()
        .map((node) => mcpNodeId(node));
      return {
        nodes,
        err: null
      };
    }
    case 'getSceneRootNode': {
      const project = await ProjectService.getCurrentProjectInfo();
      if (!project) {
        return {
          node: null,
          err: 'No project is currently opened; create or open a project first'
        };
      }
      const scene = getScene(editor);
      if (!scene) {
        return {
          node: null,
          err: 'No scene is currently opened; create or open a scene first'
        };
      }
      return {
        node: {
          id: scene.rootNode.persistentId,
          name: scene.rootNode.name
        },
        err: null
      };
    }
    case 'getParentNode': {
      const id = params.id as string;
      if (typeof id !== 'string' || !id.trim()) {
        return {
          parentNode: null,
          err: 'getParentNode requires `id`, the persistent id of a scene node'
        };
      }
      const node = getNode(editor, id.trim());
      if (node.err) {
        return {
          parentNode: null,
          err: node.err
        };
      }
      return {
        parentNode: mcpNodeIdOrNull(node.node.parent),
        err: null
      };
    }
    case 'removeNode': {
      const id = params.id as string;
      if (typeof id !== 'string' || !id.trim()) {
        return {
          err: 'removeNode requires `id`, the persistent id of a scene node'
        };
      }
      const node = getNode(editor, id.trim());
      if (node.err) {
        return {
          err: node.err
        };
      }
      const deletion = getSceneController(editor).view.createDeleteNodeCommand(node.node);
      if (!deletion.command) {
        return {
          err: deletion.err
        };
      }
      await executeSceneCommand(editor, deletion.command);
      return {
        err: null
      };
    }
    case 'setParentNode': {
      const id = params.id as string;
      if (typeof id !== 'string' || !id.trim()) {
        return {
          err: 'setParentNode requires `id`, the persistent id of the node to reparent'
        };
      }
      const newParentId = params.parent_id as string;
      if (typeof newParentId !== 'string' || !newParentId.trim()) {
        return {
          err: 'setParentNode requires `parent_id`, the persistent id of the new parent node'
        };
      }
      const transformMode =
        typeof params.transform_mode === 'string' && params.transform_mode.trim()
          ? params.transform_mode.trim()
          : 'preserve_world';
      if (transformMode !== 'preserve_world' && transformMode !== 'preserve_local') {
        return {
          err: 'setParentNode `transform_mode` must be one of: preserve_world, preserve_local'
        };
      }
      const node = getNode(editor, id.trim());
      if (node.err) {
        return {
          err: node.err
        };
      }
      const newParentNode = getNode(editor, newParentId.trim());
      if (newParentNode.err) {
        return {
          err: newParentNode.err
        };
      }
      if (node.node.isParentOf(newParentNode.node)) {
        return {
          err: `Cannot reparent node ${id.trim()} under its descendant ${newParentId.trim()}`
        };
      }
      if (node.node === newParentNode.node) {
        return {
          err: `Cannot make node ${id.trim()} its own parent`
        };
      }
      await executeSceneCommand(
        editor,
        new NodeReparentCommand(node.node, newParentNode.node, transformMode === 'preserve_world')
      );
      return {
        err: null
      };
    }
    case 'getSubNodes': {
      const parent = params.parent as string;
      if (typeof parent !== 'string' || !parent.trim()) {
        return {
          subNodes: null,
          err: 'getSubNodes requires `parent`, the persistent id of the parent scene node'
        };
      }
      const node = getNode(editor, parent.trim());
      if (node.err) {
        return {
          subNodes: null,
          err: node.err
        };
      }
      return {
        subNodes: sceneChildren(node.node).map((child) => ({ id: mcpNodeId(child), name: child.name })),
        err: null
      };
    }
    case 'createScene': {
      if (!editor.currentProject) {
        return {
          ...getStatus(editor),
          err: 'No project is currently opened; create or open a project before creating a scene'
        };
      }
      const controller = getSceneController(editor);
      if (!controller?.createScene) {
        await editor.moduleManager.activate('Scene', '');
      }
      const sceneController = getSceneController(editor);
      if (!sceneController?.createScene) {
        return {
          ...getStatus(editor),
          err: 'Scene module is not active or does not support creating scenes'
        };
      }
      // reset_view false keeps the view where it was instead of taking the new scene's camera pose
      const pose = params?.reset_view === false ? captureViewPose(editor) : null;
      sceneController.createScene(params?.path);
      restoreViewPose(editor, pose);
      if (params?.path) {
        await sceneController.saveScene?.();
      }
      return getStatus(editor);
    }
    case 'openScene': {
      const path = typeof params?.path === 'string' ? params.path.trim() : '';
      if (!path) {
        return {
          ...getStatus(editor),
          err: 'openScene requires `path`, for example /assets/scene.zscn'
        };
      }
      if (!editor.currentProject) {
        return {
          ...getStatus(editor),
          err: 'No project is currently opened; open the project holding the scene first'
        };
      }
      const controller = getSceneController(editor);
      if (!controller?.openScene) {
        await editor.moduleManager.activate('Scene', '');
      }
      const sceneController = getSceneController(editor);
      if (!sceneController?.openScene) {
        return {
          ...getStatus(editor),
          err: 'Scene module is not active or does not support opening scenes'
        };
      }
      // reset_view false keeps the view where it was instead of taking the opened scene's camera pose
      const pose = params?.reset_view === false ? captureViewPose(editor) : null;
      await sceneController.openScene(path);
      restoreViewPose(editor, pose);
      return getStatus(editor);
    }
    case 'saveScene':
      return await saveCurrentScene(editor);
    case 'play_open':
      return await openPlayWindow(editor, params);
    case 'play_close': {
      const play = window.zephyrEditorDesktop?.play;
      if (!play) {
        return { closed: false, err: 'Play sessions need the desktop editor' };
      }
      return { closed: (await play.close()).closed, err: null };
    }
    case 'scene_outline': {
      const outline = sceneOutline(getScene(editor), getSceneController(editor)?.scenePath ?? null, params);
      // The JSON node tree whole: it nests deeper than tool results go, and its keys are snake_case
      return 'nodes' in outline
        ? { ...outline, nodes: new VerbatimJson(outline.nodes as unknown as JsonValue) }
        : outline;
    }
    case 'node_find':
      return findNodes(getScene(editor), params);
    case 'skills_project_read':
      return await readProjectSkills();
    case 'skills_project_write':
      return await writeProjectSkill(params);
    case 'skills_project_delete':
      return await deleteProjectSkill(params);
    case 'scene_capture_view': {
      const view =
        editor.moduleManager.currentModule?.name === 'Scene' ? getSceneController(editor)?.getView() : null;
      return await captureSceneViews(
        getScene(editor),
        getScene(editor)?.mainCamera ?? null,
        view ? (hook) => view.addFrameRenderHook(hook) : null,
        params
      );
    }
    case 'nodeGetWorldBounds': {
      const id = typeof params?.id === 'string' ? params.id.trim() : '';
      if (!id) {
        return { bounds: null, err: 'node_get_world_bounds requires `id`, a persistent scene node id' };
      }
      const resolved = getNode(editor, id);
      if (resolved.err) {
        return { bounds: null, err: resolved.err };
      }
      const includeChildren = params?.include_children !== false;
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      let found = false;
      // Group nodes have no bounding volume of their own; aggregate the
      // subtree so bounds work for compound objects assembled under a parent.
      // That also takes in editor helpers such as a light's gizmo proxy, so
      // the caller can ask for the node alone.
      const visit = (node: SceneNode) => {
        const aabb = node.getWorldBoundingVolume()?.toAABB();
        if (aabb) {
          found = true;
          const lo = aabb.minPoint;
          const hi = aabb.maxPoint;
          min[0] = Math.min(min[0], lo.x);
          min[1] = Math.min(min[1], lo.y);
          min[2] = Math.min(min[2], lo.z);
          max[0] = Math.max(max[0], hi.x);
          max[1] = Math.max(max[1], hi.y);
          max[2] = Math.max(max[2], hi.z);
        }
        if (includeChildren) {
          for (const child of childrenInBounds(node)) {
            visit(child);
          }
        }
      };
      visit(resolved.node);
      if (!found) {
        return {
          bounds: null,
          err: includeChildren
            ? 'Node subtree has no bounding volume (empty groups and directional lights have no bounds)'
            : 'Node has no bounding volume of its own (group nodes and directional lights have none); pass include_children: true to merge its descendants'
        };
      }
      return {
        bounds: {
          min,
          max,
          center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
          size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]]
        },
        err: null
      };
    }
    case 'history_undo':
      return await stepHistory(getSceneController(editor), params, false);
    case 'history_redo':
      return await stepHistory(getSceneController(editor), params, true);
    case 'history_list':
      return listHistory(getSceneController(editor), params);
    case 'history_begin_group':
      return beginHistoryGroup(getSceneController(editor), params);
    case 'history_end_group':
      return await endHistoryGroup(getSceneController(editor), params);
    case 'script_start':
      return await startToolScript(params);
    case 'script_resume':
      return await resumeToolScript(params);
    case 'script_abort':
      return abortToolScript();
    case 'plugin_tool_call':
      return await callPluginTool(editor, params);
    case 'plugin_catalog_rejected':
      return reportRejectedPluginContributions(params);
    case 'node_duplicate':
      return await duplicateNode(getSceneController(editor), params);
    case 'editor_select':
      return selectNodes(getSceneController(editor), params);
    case 'editor_focus': {
      const focus = await focusNodes(getSceneController(editor), params);
      if (focus.err) {
        return focus;
      }
      return { ...serializeCameraState(editor, getScene(editor).mainCamera), focused: focus.focused };
    }
    case 'sceneCheckpoint':
      return await checkpointCurrentScene(editor, params);
    case 'sceneRestore':
      return await restoreSceneCheckpoint(editor, params);
    case 'screenshot':
      // Per-frame engine state (history ping-pong, frame counter, motion vector
      // matrices) is non-idempotent, so never inject an extra render here;
      // capture rides the next real frame instead (flushed from the tick
      // listener in the same JS task as the frame's final draw).
      // The read waits for the GPU, which can be seconds behind right after a scene loads
      return await captureOnNextFrame(params?.mime_type ?? 'image/png', params?.quality, 20000);
    case 'consoleLogs': {
      const limit = Math.max(1, Math.min(Number(params?.limit ?? 100), MAX_LOGS));
      return consoleEntries.slice(-limit);
    }
    case 'eval':
      return runEval(editor, params?.script ?? params?.expression ?? '', !!params?.expression);
    default:
      throw new Error(`Unknown editor bridge method: ${method}`);
  }
}

function runPipelineRecorder(params: { action?: string; tag?: string | null }) {
  const recorder = getDevice().getPipelineRecorder();
  if (!recorder) {
    return {
      available: false,
      recording: false,
      count: 0,
      tags: [],
      err: 'The device records no pipelines: it has no pipeline recorder'
    };
  }
  switch (params?.action) {
    case 'begin':
      recorder.begin();
      break;
    case 'end':
      recorder.end();
      break;
    case 'clear':
      recorder.clear();
      break;
    case 'status':
    case 'export':
      break;
    default:
      return {
        available: true,
        recording: recorder.recording,
        count: recorder.count,
        tags: recorder.tags(),
        err: `Unknown action: ${params?.action}`
      };
  }
  return {
    available: true,
    recording: recorder.recording,
    count: recorder.count,
    tags: recorder.tags(),
    // The pipeline cache JSON whole: its maps by content hash hold hundreds of shaders
    ...(params.action === 'export'
      ? { data: new VerbatimJson(recorder.export(params.tag ?? null) as unknown as JsonValue) }
      : {}),
    err: null
  };
}

async function runPipelineCache(params: {
  action?: string;
  data?: PipelineCacheData | PipelineCacheData[];
  priority?: PipelinePrecompilePriority;
  files?: string[];
}) {
  const device = getDevice();
  switch (params?.action) {
    case 'stats':
      return { stats: device.getPipelineCacheStats(), err: null };
    case 'precompile': {
      if (!params.data) {
        return { err: 'precompile needs data' };
      }
      const job = device.precompilePipelines(params.data, { priority: params.priority ?? 'foreground' });
      const result = await job.result;
      return { result, stats: device.getPipelineCacheStats(), err: null };
    }
    case 'compile': {
      const cache = getEngine().pipelineCache;
      const task = cache.createTask(params.files?.length ? params.files : undefined, { name: 'mcp' });
      const result = await task.run({ priority: params.priority ?? 'foreground' });
      return { state: task.state, result, stats: cache.getStats(), err: null };
    }
    default:
      return { err: `Unknown action: ${params?.action}` };
  }
}

function getStatus(editor: Editor) {
  const canvas = document.querySelector<HTMLCanvasElement>('#canvas');
  const module = editor.moduleManager.currentModule;
  const scene = getScene(editor);
  const device = getDevice();
  return {
    ready: true,
    href: window.location.href,
    title: document.title,
    project: editor.currentProject
      ? {
          uuid: editor.currentProject.uuid,
          name: editor.currentProject.name,
          lastEditScene: editor.currentProject.lastEditScene ?? null
        }
      : null,
    currentModule: module?.name ?? null,
    sceneChanged: editor.sceneChanged,
    scene: getSceneStats(scene),
    canvas: canvas ? { width: canvas.width, height: canvas.height } : null,
    device: {
      type: device.type,
      drawingBufferWidth: device.getDrawingBufferWidth(),
      drawingBufferHeight: device.getDrawingBufferHeight(),
      frameCounter: device.frameInfo.frameCounter
    }
  };
}

/**
 * GPU and frame times over the next `frames` frames, after skipping `warmup`
 * frames so a change made just before has settled (shader builds, uploads).
 * GPU time needs WebGPU timestamp queries; it reads 0 elsewhere.
 *
 * With `passes`, the render graph times its passes meanwhile, as the scene view
 * profiler does, and each resolved frame's timings are averaged by pass name.
 */
async function measureFrameTiming(params: any) {
  const device = getDevice();
  const frames = Math.max(1, Math.min(1000, Math.floor(Number(params?.frames ?? 120))));
  const warmup = Math.max(0, Math.min(1000, Math.floor(Number(params?.warmup ?? 30))));
  const timePasses = !!params?.passes;
  const gpu: number[] = [];
  const cpu: number[] = [];
  const frame: number[] = [];
  // Sum and peak of each pass, with its sub-scopes, over the resolved profiles
  const passTimes = new Map<string, { sum: number; max: number; children: Map<string, number> }>();
  let profiles = 0;
  let lastProfile: Nullable<RGProfileResult> = null;
  const collectProfile = () => {
    const profile = RenderGraphExecutor.getLatestProfileResult();
    if (!profile || profile === lastProfile) {
      return;
    }
    lastProfile = profile;
    if (profile.status !== 'resolved') {
      return;
    }
    profiles++;
    for (const scope of profile.passes) {
      let entry = passTimes.get(scope.name);
      if (!entry) {
        entry = { sum: 0, max: 0, children: new Map() };
        passTimes.set(scope.name, entry);
      }
      entry.sum += scope.durationMs;
      entry.max = Math.max(entry.max, scope.durationMs);
      for (const child of scope.children) {
        entry.children.set(child.name, (entry.children.get(child.name) ?? 0) + child.durationMs);
      }
    }
  };
  // Executors are built every frame and take the defaults then; restored below
  const previousProfiling = RenderGraphExecutor.getDefaultProfilingOptions();
  if (timePasses) {
    RenderGraphExecutor.setDefaultProfilingOptions({
      enabled: true,
      graph: true,
      pass: true,
      subpass: true,
      includePendingUploads: true,
      maxPendingFrames: 3,
      label: 'RenderGraph'
    });
  }
  try {
    await new Promise<void>((resolve) => {
      let n = 0;
      const tick = () => {
        if (n >= warmup) {
          gpu.push(device.frameInfo.elapsedTimeGPU);
          // Averaged by the device over each second, see FrameInfo.elapsedTimeCPU
          cpu.push(device.frameInfo.elapsedTimeCPU);
          frame.push(device.frameInfo.elapsedFrame);
          if (timePasses) {
            collectProfile();
          }
        } else if (timePasses) {
          // Profiles of the warmup frames resolve during it and are skipped
          lastProfile = RenderGraphExecutor.getLatestProfileResult();
        }
        n++;
        if (n >= warmup + frames) {
          resolve();
        } else {
          device.runNextFrame(tick);
        }
      };
      device.runNextFrame(tick);
    });
  } finally {
    if (timePasses) {
      RenderGraphExecutor.setDefaultProfilingOptions(previousProfiling);
    }
  }
  const stats = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const r = (v: number) => Math.round(v * 1000) / 1000;
    return {
      mean: r(mean),
      median: r(at(0.5)),
      p90: r(at(0.9)),
      min: r(sorted[0]),
      max: r(sorted[sorted.length - 1])
    };
  };
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  const passes = timePasses
    ? [...passTimes.entries()]
        .map(([name, entry]) => ({
          name,
          mean_ms: r3(entry.sum / Math.max(1, profiles)),
          max_ms: r3(entry.max),
          children: [...entry.children.entries()]
            .map(([childName, sum]) => ({ name: childName, mean_ms: r3(sum / Math.max(1, profiles)) }))
            .sort((a, b) => b.mean_ms - a.mean_ms)
        }))
        .sort((a, b) => b.mean_ms - a.mean_ms)
    : undefined;
  return {
    frames,
    gpu_ms: stats(gpu),
    cpu_ms: stats(cpu),
    frame_ms: stats(frame),
    fps: Math.round(device.frameInfo.FPS),
    ...(timePasses ? { passes, profiles } : {}),
    err: timePasses && profiles === 0 ? 'no pass timings resolved (WebGPU timestamp queries needed)' : null
  };
}

/** What the active camera draws against what it shows, see Camera.measureVisibilityAsync */
async function measureSceneVisibility(editor: Editor) {
  const { camera, err } = getActiveCamera(editor);
  if (!camera) {
    return { err };
  }
  const stats = await camera.measureVisibilityAsync();
  if (!stats) {
    return { err: 'the camera did not render' };
  }
  return {
    width: stats.width,
    height: stats.height,
    drawn_drawables: stats.drawnDrawables,
    drawn_triangles: stats.drawnTriangles,
    visible_drawables: stats.visibleDrawables,
    visible_triangles: stats.visibleTriangles,
    hidden: stats.hidden,
    err: null
  };
}

/**
 * Measures the active camera's view for its exposure, as the Exposure Assistant window does:
 * optionally places (a world point it rests on) or removes the grey ball first
 */
async function meterCameraExposure(editor: Editor, params: any) {
  const { camera, err } = getActiveCamera(editor);
  const view = getSceneController(editor)?.view ?? null;
  if (!camera || !view) {
    return { err: err ?? 'No scene is currently opened' };
  }
  const assistant = view.exposureAssistant;
  const ballParam = params?.grey_ball;
  let placed = false;
  if (ballParam === 'remove') {
    assistant.removeBall();
  } else if (Array.isArray(ballParam)) {
    if (ballParam.length !== 3 || !ballParam.every((v: unknown) => Number.isFinite(Number(v)))) {
      return { err: "grey_ball must be [x, y, z], 'remove' or omitted" };
    }
    assistant.placeBall(new MeterVector3(Number(ballParam[0]), Number(ballParam[1]), Number(ballParam[2])));
    placed = true;
  }
  let a = await assistant.measure();
  if (placed) {
    // A measurement already under way was asked for without the ball
    a = await assistant.measure();
  }
  if (!a) {
    return { err: 'The camera did not measure: tone mapping is off or half float targets are unsupported' };
  }
  const round = (v: Nullable<number>, digits = 2) => (v === null ? null : Number(v.toFixed(digits)));
  const ball = assistant.ball;
  const over = (target: Nullable<number>) =>
    a.exposureLog2 === null || target === null ? null : round(a.exposureLog2 - target);
  const histogram: [number, number][] = [];
  if (a.histogram) {
    for (let i = 0; i < a.histogram.length; i++) {
      if (a.histogram[i] >= 0.0005) {
        histogram.push([-10 + i / 4, round(a.histogram[i], 4)!]);
      }
    }
  }
  return {
    lighting: a.physical ? 'physical' : 'legacy',
    auto_exposure: a.autoExposure,
    local_exposure: a.localExposure,
    operator: a.operator,
    camera: a.physical
      ? {
          exposure_mode: camera.exposureMode,
          ev100: round(camera.EV100),
          compensation: camera.exposureCompensation,
          aperture: camera.aperture,
          shutter_speed: camera.shutterSpeed,
          iso: camera.ISO
        }
      : { tone_map_exposure: camera.toneMapExposure },
    ev100_in_use: round(a.ev100InUse),
    exposure_in_use: a.exposureLog2 === null ? null : Math.pow(2, a.exposureLog2),
    grey_ball: ball
      ? {
          position: [ball.position.x, ball.position.y, ball.position.z].map((v) => round(v, 3)),
          radius: round(ball.scale.x, 3),
          radius_pixels: round(assistant.ballPixelRadius(), 1),
          in_view: a.ballLog2 !== null,
          luminance: a.ballLog2 === null ? null : Math.pow(2, a.ballLog2),
          ev100: round(a.ballEV100),
          exposure: a.ballExposureLog2 === null ? null : Math.pow(2, a.ballExposureLog2),
          over_stops: over(a.ballExposureLog2)
        }
      : null,
    scene_average: {
      percentiles: [a.lowPercent, a.highPercent],
      luminance: Math.pow(2, a.sceneLog2),
      ev100: round(a.sceneEV100),
      exposure: Math.pow(2, a.sceneExposureLog2),
      over_stops: over(a.sceneExposureLog2)
    },
    clipped: round(a.clipped, 4),
    crushed: round(a.crushed, 4),
    white_stops: round(a.whiteStops),
    black_stops: round(a.blackStops),
    histogram,
    err: null
  };
}

/**
 * How the cascades of the directional lights caching their shadow maps are drawn for the active
 * camera over the next frames: counts by draw mode and by why a cascade was drawn whole.
 */
async function measureShadowCache(editor: Editor, params: any) {
  const active = getActiveCamera(editor);
  if (active.err) {
    return { frames: 0, lights: null, err: active.err };
  }
  const camera = active.camera!;
  const frames = Math.max(1, Math.min(1000, Math.floor(Number(params?.frames ?? 60))));
  const lights: DirectionalLight[] = [];
  getScene(editor)!.rootNode.iterate((node) => {
    if (node.isPunctualLight() && node.isDirectionLight()) {
      lights.push(node);
    }
    return false;
  });
  const before = lights.map((light) => light.shadow.getCacheStats(camera));
  await new Promise<void>((resolve) => {
    let n = 0;
    const tick = () => {
      if (++n >= frames) {
        resolve();
      } else {
        getDevice().runNextFrame(tick);
      }
    };
    getDevice().runNextFrame(tick);
  });
  const since = <K extends string>(now: Record<K, number>, then: Record<K, number> | undefined) => {
    const result = {} as Record<K, number>;
    for (const k of Object.keys(now) as K[]) {
      // A cache made anew in between counts from zero
      result[k] = then && now[k] >= then[k] ? now[k] - then[k] : now[k];
    }
    return result;
  };
  return {
    frames,
    lights: lights.map((light, i) => {
      const shadow = light.shadow;
      const stats = shadow.getCacheStats(camera);
      const mode = shadow.mode;
      let whyUncached: string | null = null;
      if (!stats) {
        if (!light.castShadow) {
          whyUncached = 'the light casts no shadow';
        } else if (!shadow.shadowCaching) {
          whyUncached = 'ShadowCaching is off';
        } else if (mode !== 'hard' && mode !== 'pcf' && mode !== 'pcf-opt' && mode !== 'pcf-pd') {
          whyUncached = `shadow type ${mode} is not cached, only Hard and PCF are`;
        } else {
          whyUncached =
            'no cache for this camera: the light was not rendered for it, or the caches would exceed their memory budget';
        }
      }
      return {
        node_id: mcpNodeId(light),
        name: light.name,
        shadow_type: mode,
        cascades: stats
          ? stats.map((cascade, k) => {
              const then = before[i]?.[k];
              const fresh = !then || then.lastFrame > cascade.lastFrame;
              return {
                last_mode: cascade.mode,
                last_rebuild_reason: cascade.rebuildReason,
                frames: since(cascade.frames, fresh ? undefined : then.frames),
                rebuilds: since(cascade.rebuilds, fresh ? undefined : then.rebuilds)
              };
            })
          : null,
        why_uncached: whyUncached
      };
    }),
    err: null
  };
}

async function runEval(editor: Editor, source: string, expression: boolean): Promise<any> {
  if (!source || typeof source !== 'string') {
    throw new Error('eval requires a non-empty JavaScript `script` string');
  }
  const controller = getSceneController(editor);
  const scene = getScene(editor);
  const body = expression ? `return (${source});` : source;
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const fn = new AsyncFunction('editor', 'controller', 'scene', 'getDevice', 'getEngine', 'args', body);
  return fn(editor, controller, scene, getDevice, getEngine, {});
}
