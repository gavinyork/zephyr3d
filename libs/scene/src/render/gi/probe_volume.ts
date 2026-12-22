import type {
  BindGroup,
  FrameBuffer,
  GPUDataBuffer,
  GPUProgram,
  PBInsideFunctionScope,
  PBShaderExp,
  RenderStateSet,
  Texture2D
} from '@zephyr3d/device';
import type { Nullable } from '@zephyr3d/base';
import { float2half, half2float, PRNG, Vector3, Vector4 } from '@zephyr3d/base';
import { getDevice } from '../../app/api';
import type { Scene } from '../../scene/scene';
import type { Camera } from '../../camera/camera';
import type { Drawable, DrawContext } from '../drawable';
import type { SceneNode } from '../../scene/scene_node';
import type { BatchGroup } from '../../scene/batchgroup';
import type { CullDrawnCallback } from '../cull_visitor';
import type { SceneSDF } from '../sdf/scene_sdf';
import type { VoxelScene } from './voxel_scene';
import { buildSDFProgram } from '../sdf/sdf_programs';
import { drawFullscreenQuad } from '../fullscreenquad';
import { fetchSampler } from '../../utility/misc';
import { getGICacheExposure } from '../../utility/physical';
import { RENDER_PASS_TYPE_LIGHT } from '../../values';
import { RenderGraphExecutor } from '../rendergraph/executor';
import {
  declareDynamicSDFUniforms,
  declareGlobalSDFUniforms,
  GLOBAL_SDF_LEVELS,
  GLOBAL_SDF_PARAMS,
  sampleGlobalSDF,
  sampleGlobalSDFLevel,
  sampleSceneSDF,
  sampleSceneSDFHinted,
  sdfRefineHit,
  sdfSurfaceExpand
} from '../../shaders/sdf';
import {
  declareVoxelSceneUniforms,
  sampleVoxelSceneRadiance,
  VOXEL_SCENE_ALBEDO,
  VOXEL_SCENE_EMISSIVE,
  VOXEL_SCENE_RADIANCE,
  VOXEL_SCENE_ANISO0,
  VOXEL_SCENE_ANISO1
} from '../../shaders/gi';
import {
  octDecode,
  PROBE_DATA,
  PROBE_FEEDBACK,
  PROBE_FEEDBACK_AXES,
  PROBE_IRRADIANCE,
  PROBE_MAX_LEVELS,
  PROBE_PARAM_VEC4S,
  PROBE_PARAMS,
  PROBE_READABLE,
  PROBE_SH,
  PROBE_SH_WORDS,
  PROBE_AGE_SCALE,
  PROBE_STATE_INACTIVE,
  PROBE_VISIBILITY,
  probeActive,
  probeLevelGrid,
  probeLevelOrigin,
  probePosition,
  probeReadable,
  probeTexelFromIndex,
  probeTexelFromWorld,
  probeTileIndex,
  probeTileOrigin,
  probeWorldFromTexel,
  quatRotate,
  sampleProbeTile,
  sphericalFibonacci
} from '../../shaders/probes';

/** Texels of an irradiance tile, border included. */
const IRRADIANCE_TEXELS = 8;
/** Texels of a visibility tile, border included. */
const VISIBILITY_TEXELS = 16;
/** Tiles per row of the blend outputs, which hold the tiles of one update by selection slot. */
const STAGING_COLS = 64;
/** Rays a blend workgroup stages in shared memory at a time. */
const BLEND_BATCH = 128;
/** Sphere tracing steps of a probe ray. */
const TRACE_STEPS = 48;
/** Visibility distance clamp, in probe spacings: just enough to separate blockers between neighbouring probes. */
const VISIBILITY_RANGE = 2.6;
/** Frames between relocations of an updated probe. */
const RELOCATE_EVERY = 8;
/**
 * {@link ProbeLevel.lastRelocated} of a probe whose next relocation starts from its grid point
 * rather than where it is: one entering the window, or around which the field changed or settled.
 */
const RELOCATE_FROM_GRID = -1000;
/**
 * Frames between updates of a probe no surface reads. Such a probe only looks out for something
 * coming within its reach that neither the scene field nor a draw reported.
 */
const IDLE_PROBE_PERIOD = 240;
/** Frames between readbacks of the probes' nearest geometry, see {@link ProbeVolume.classify}. */
const CLASSIFY_EVERY = 30;
/** Frames a probe stays read after a drawn object marked it, so frames drawn without an update lose none. */
const DRAWN_FRAMES = 3;
/** Nearest geometry, in probe spacings, of a probe with none known within reach. */
const PROBE_FAR = 1e6;
/** Bits of {@link PROBE_FAR} as a 32-bit float. */
const PROBE_FAR_BITS = new Uint32Array(new Float32Array([PROBE_FAR]).buffer)[0];
/** No update classifies the probe until the scene field has settled, see {@link ProbeVolume.settle}. */
const UNSETTLED = 0x7fffffff;
/** Bits of a selection entry: tile index, level, first-update flag. */
const SELECT_INDEX_MASK = 0x00ffffff;
const SELECT_LEVEL_SHIFT = 24;
const SELECT_FIRST_BIT = 0x80000000;
/**
 * A probe starting over averages its first updates evenly instead of blending each into the
 * history at the full hysteresis: the k-th keeps k / (k + 1) of what it had, up to the
 * hysteresis. A seed from the level above counts as {@link PROBE_SEED_WEIGHT} updates, so it
 * hides the gap left by a probe entering a window without holding the level above's light (which
 * leaks through walls its coarser probes cannot resolve) for the hysteresis' whole time constant.
 * While young, the probe's state (data.w) is 1 + count / {@link PROBE_AGE_SCALE}; 1 is a mature
 * probe, as every probe was before ages were kept, so saved states load as mature.
 */
const PROBE_SEED_WEIGHT = 4;
/** Updates counted before a probe is mature; under PROBE_AGE_SCALE / 2 to stay below state 1.5. */
const PROBE_AGE_MAX = 60;
/** Magic and version of a saved probe state. */
const STATE_MAGIC = 0x50494a5a; // 'ZJIP'
/** Bump when the saved layout or meaning changes. */
const STATE_VERSION = 5;
/** Hit distance written by a sky-escaping ray: beyond any trace length, within half float range. */
const SKY_ESCAPE_DISTANCE = 16384;
/**
 * Fast feedback irradiance. The voxel bounce reads probe irradiance, and the probes trace that
 * bounce, so with the bounce reading the irradiance itself a lighting change crosses the loop
 * once per update at the full hysteresis, and an enclosed space with bright walls takes minutes
 * to go dark. The bounce reads instead six axis irradiances per probe averaged over at most this
 * many updates, with weight 1 / (1 + N), N counting updates: the short history a radiosity cache
 * that feeds back into itself keeps. Over two updates this volume's rays add up to some 600
 * samples, as many as a cache of 16 rays and a 4-probe spatial filter gathers over four.
 */
const FEEDBACK_MAX_UPDATES = 2;
/**
 * A lighting change, in stops between the fast feedback irradiance and the irradiance a probe
 * holds, lowers the hysteresis of that update by up to {@link CHANGE_HYSTERESIS_DROP}, in full
 * from {@link CHANGE_RAMP_STOPS} stops above this. The change is measured as a ratio, not as an
 * absolute difference: this cache spans the ten stops from day to night at one exposure, where an
 * absolute threshold stops firing a few stops before night. It is measured against the fast
 * history, whose couple of updates' rays keep noise from firing it. A lower threshold feeds on
 * itself: a probe lit through a small bright opening fires on noise now and then, the update it
 * fires takes in that update's noise at 1 - 0.22, and the noisier held value fires again. Both
 * directions count. The drop ramps in rather than switching on: neighbouring probes whose changes
 * straddle a hard threshold would split, those just above jumping most of the way and those just
 * below creeping, which shows as patches. This test is for a change of some probes, such as a lamp
 * switched; one of the whole scene is followed by the volume-wide change, see
 * {@link GLOBAL_CHANGE_LOW}.
 */
const CHANGE_THRESHOLD_STOPS = 2;
/** Stops over which the drop of {@link CHANGE_THRESHOLD_STOPS} ramps in. */
const CHANGE_RAMP_STOPS = 2;
/** Hysteresis taken off an update that sees a lighting change (0.97 becomes 0.22). */
const CHANGE_HYSTERESIS_DROP = 0.75;
/**
 * The volume-wide lighting change. A change of the whole scene, the sun or the sky dimming, reaches
 * the probes in different measure, more where they see more sky, and a per probe test splits it into
 * patches: the probes whose own change passes the test move most of the way at once while their
 * neighbours creep. So each update also sums the fast feedback and held luminances of the mature
 * probes surfaces read, and the next frame's updates all take one hysteresis from the ratio of the
 * sums: every probe then closes the same share of its gap per update and the scene moves to its new
 * state as one. Summed over thousands of probes the rays' noise cancels, which no per probe test can
 * rely on, so it follows changes far smaller than that test's. In stops of the ratio, smoothed over
 * frames: up to this the hysteresis is kept, from {@link GLOBAL_CHANGE_HIGH} it is at most
 * {@link GLOBAL_CHANGE_HYSTERESIS}.
 */
const GLOBAL_CHANGE_LOW = 0.1;
const GLOBAL_CHANGE_HIGH = 1;
const GLOBAL_CHANGE_HYSTERESIS = 0.5;
/** Share of the last frames' volume-wide change kept by its smoothing. */
const GLOBAL_CHANGE_SMOOTHING = 0.5;
/** Fewest probes a frame's sums must hold to measure a volume-wide change. */
const GLOBAL_CHANGE_MIN_PROBES = 64;
/** Threads of the volume-wide change's reduction. */
const CHANGE_REDUCE_THREADS = 256;
/** Frames between readbacks of the volume-wide change, for {@link ProbeVolume.getStats}. */
const CHANGE_READ_EVERY = 10;
/**
 * Illuminance under which differences are not taken for changes, in lux under physical lighting:
 * ten stops below a lantern-lit night, which auto exposure leaves black.
 */
const CHANGE_FLOOR_LUX = 0.01;
/** Lux a unit of legacy light intensity stands for, a legacy sun of 10 being a 100 000 lux one. */
const LEGACY_LUX_PER_INTENSITY = 10000;
/**
 * Ray guiding (structured importance sampling, after Lumen's screen probes): each probe keeps an
 * {@link GUIDE_RES}² equal-area map of the luminance its rays brought in. Every cell gets one ray
 * per update, so a newly lit direction is always seen; the rays left over split cells into 2x2,
 * 4x4 or 8x8 sub-cells, one ray each, given greedily where they cut the error most: a cell's
 * variance is taken as luminance² / rays², which is that of a bright spot much smaller than its
 * sub-cells (a sunlit patch of floor seen through a doorway), so one cell far brighter than the
 * rest takes most of them. A cell's rays share its weight, so every cell weighs the same and the
 * estimate stays that of uniform stratified sampling, without dividing by a pdf.
 */
const GUIDE_RES = 8;
const GUIDE_CELLS = GUIDE_RES * GUIDE_RES;
/**
 * Share of the old luminance a cell keeps per update. A small bright spot in a cell shows only in
 * the updates whose ray finds it, so the map needs some memory to keep ranking that cell high.
 */
const GUIDE_HYSTERESIS = 0.8;
/** Splits of a cell, each into 4: up to 8x8 sub-cells. */
const GUIDE_MAX_SPLITS = 3;
/** Most refinement steps an update makes; each takes at least 3 rays. */
const GUIDE_MAX_STEPS = 96;
/** Fewest rays per probe the guided layout is used for: one per cell. */
const GUIDE_MIN_RAYS = GUIDE_CELLS;
/** Ray code (w of the ray direction map): cell * GUIDE_CODE_CELL + rays of the cell. */
const GUIDE_CODE_CELL = 128;
/** Ray code of the uniform layout: weight 1, no cell. */
const RAY_CODE_UNIFORM = -2;
/** Ray code of a slot the guided layout leaves unused: weight 0. */
const RAY_CODE_UNUSED = -1;
/** Rounds of GUIDE_CELLS rays the guide pass's threads loop over: 1024 rays, the most a probe takes. */
const MAX_RAY_ROUNDS = 16;

/**
 * Settings of the probe volume, on {@link SceneGI}.
 * @public
 */
export interface ProbeVolumeOptions {
  /** Probes along x, y and z of every level. */
  grid: [number, number, number];
  /** Distance between probes of the finest level in world units. */
  spacing: number;
  /** Clipmap levels, each `levelScale` times the spacing of the one inside it; 1 to {@link PROBE_MAX_LEVELS}. */
  levels: number;
  /** Spacing ratio between consecutive levels, typically 2. */
  levelScale: number;
  /** Rays traced per probe per update. */
  raysPerProbe: number;
  /**
   * Whether rays are steered towards the directions light came from in the last updates, see
   * {@link GUIDE_RES}. Cuts the noise of places lit through a small bright opening, such as a room
   * lit by a doorway onto a sunlit court, at the same number of rays. Applies from 64 rays
   * per probe; read every update.
   */
  rayGuiding: boolean;
  /** Probes updated per frame, all levels together. */
  budget: number;
  /** Share of the previous value kept per update, 0 to 1. */
  hysteresis: number;
  /** Surface offset along the normal when sampling, in probe spacings of the level read. */
  normalBias: number;
  /** Surface offset towards the viewer when sampling, in probe spacings of the level read. */
  viewBias: number;
  /** Multiplier on the irradiance the probes give. */
  intensity: number;
  /** Distance a ray of the finest level gives up at, in world units; coarser levels go proportionally farther. */
  maxRayDistance: number;
}

/**
 * Counters of a {@link ProbeVolume}.
 * @public
 */
export interface ProbeVolumeStats {
  levels: number;
  probes: number;
  /** Probes never updated since entering their window. */
  uninitialized: number;
  /** Probes updated by the last frame. */
  lastUpdated: number;
  /**
   * Probes some surface may read: near geometry, by a drawn object the scene field does not
   * hold, or not classified yet. The others are updated only every few seconds.
   */
  wanted: number;
  updates: number;
  /**
   * The volume-wide lighting change as last read back, a few frames late: the change in stops
   * (signed, smoothed), the hysteresis the updates take from it, and the probes it was summed over.
   */
  lightingChange: { stops: number; hysteresis: number; probes: number };
  /** Per level: probes per axis, spacing and the world index of the window's first probe. */
  levelInfo: { grid: [number, number, number]; spacing: number; origin: [number, number, number] }[];
}

interface ProbeLevel {
  grid: [number, number, number];
  spacing: number;
  count: number;
  /** First tile of the level in the atlases and the data buffer. */
  tileBase: number;
  origin: Nullable<[number, number, number]>;
  /** 0 until a probe's first update since entering the window. */
  state: Uint8Array;
  lastRelocated: Int32Array;
  /** Frame a probe was last selected in, so no frame updates one twice. */
  lastSelected: Int32Array;
  cursor: number;
  /** Whether geometry lay within a probe's reach at its last classification; 1 until classified. */
  near: Uint8Array;
  /** Frame from which an update classifies a probe, {@link UNSETTLED} until the scene field settles. */
  classifyAfter: Int32Array;
  /** Frame a drawn object the scene field does not hold last came within a probe's reach. */
  drawn: Int32Array;
  /**
   * The marks of the draws since the last update, see {@link ProbeVolume.applyMarks}: box corners
   * by probe of the window, from its first probe, as differences the running sums turn into counts.
   */
  marks: Int32Array;
  /** Whether marks holds any. */
  marked: boolean;
  /** Probes some surface may read, this frame; see {@link ProbeVolume.computeWanted}. */
  wanted: Uint8Array;
  wantedCount: number;
  /** Cursor of the probes no surface reads. */
  idleCursor: number;
}

/** Per-axis tables of a level's window, see {@link ProbeVolume.computeWanted}. */
interface ProbeAxis {
  /** Slot of the k-th probe of the window. */
  slot: Int32Array;
  /** Within the full-weight region of the finer level, a cell to spare. */
  inner: Uint8Array;
  /** {@link ProbeAxis.inner} by slot. */
  innerAt: Uint8Array;
}

/**
 * The probe volume read by the draw, or null outside the light pass, with the
 * environment light off, or with GI disabled or not yet built.
 * @internal
 */
export function getProbeVolumeForDraw(ctx?: DrawContext): Nullable<ProbeVolume> {
  if (
    !ctx ||
    ctx.renderPass?.type !== RENDER_PASS_TYPE_LIGHT ||
    !ctx.drawEnvLight ||
    !ctx.scene?.gi.enabled
  ) {
    return null;
  }
  const probes = ctx.scene.gi.probes;
  return probes?.ready ? probes : null;
}

/**
 * The scene's built probe volume when GI is on, for passes other than the light pass.
 * @internal
 */
export function getActiveProbeVolume(scene: Scene): Nullable<ProbeVolume> {
  if (!scene.gi.enabled) {
    return null;
  }
  const probes = scene.gi.probes;
  return probes?.ready ? probes : null;
}

/**
 * A camera-centred clipmap of DDGI light probes (Majercik et al. JCGT 2019/2021)
 * holding octahedral irradiance and visibility maps. Each frame a budget of probes
 * traces rays through the scene SDF, shading hits from the voxel scene and misses
 * from the sky. Windows scroll toroidally; entering probes are seeded from the level
 * above.
 * Read via {@link sampleProbeIrradiance}; state can be saved with
 * {@link ProbeVolume.exportState}. WebGPU only.
 *
 * @public
 */
export class ProbeVolume {
  private readonly _scene: Scene;
  private readonly _options: ProbeVolumeOptions;
  private readonly _levels: ProbeLevel[];
  private readonly _count: number;
  private readonly _tileCols: number;
  private readonly _rays: number;
  private readonly _budget: number;
  private _irradiance: Nullable<Texture2D>;
  private _irradianceNext: Nullable<Texture2D>;
  /** Irradiance seeds of one update's probes starting over, by selection slot like the blend outputs. */
  private _irradianceSeed: Nullable<Texture2D>;
  private _visibility: Nullable<Texture2D>;
  private _visibilityNext: Nullable<Texture2D>;
  /** Two distance moments; rg16f where storage-writable (texture-formats-tier1), else rgba16f. */
  private readonly _visibilityFormat: 'rg16f' | 'rgba16f';
  private _rayTexture: Nullable<Texture2D>;
  private _rayFramebuffer: Nullable<FrameBuffer>;
  /** Direction (xyz) and cell code (w) of every ray of an update, by (ray, selection slot); see runGuide. */
  private _rayDirs: Nullable<Texture2D>;
  /** Per probe {@link GUIDE_CELLS} floats: the luminance map its rays are steered by. */
  private _guide: Nullable<GPUDataBuffer>;
  private _guideProgram: Nullable<GPUProgram>;
  private _guideBindGroup: Nullable<BindGroup>;
  /** (guided layout on, jitter u, jitter v, refined cells) of the current update. */
  private readonly _guideInfo: Vector4;
  private _data: Nullable<GPUDataBuffer>;
  /** One bit per probe some surface may read, see {@link PROBE_READABLE}, and its CPU copies */
  private _readable: Nullable<GPUDataBuffer>;
  private readonly _readableBits: Uint32Array<ArrayBuffer>;
  private readonly _readableUploaded: Uint32Array<ArrayBuffer>;
  /** Per probe six vec4 along PROBE_FEEDBACK_AXES: the fast feedback irradiance, see {@link FEEDBACK_MAX_UPDATES}. */
  private _feedback: Nullable<GPUDataBuffer>;
  /** Per probe the L1 spherical harmonics of its irradiance map, see PROBE_SH. */
  private _sh: Nullable<GPUDataBuffer>;
  /** (floor of a lighting change in cache units, 0, 0, 0) of the irradiance blend. */
  private readonly _changeInfo: Vector4;
  /**
   * Per selection slot of an update, (fast feedback, held) luminance of a probe the volume-wide
   * change counts, zero for one it does not; see {@link GLOBAL_CHANGE_LOW}.
   */
  private _changeSlots: Nullable<GPUDataBuffer>;
  /**
   * The volume-wide change, one vec4: (smoothed change in stops, share of the drop to
   * {@link GLOBAL_CHANGE_HYSTERESIS} the next updates take, last frame's change, probes summed).
   */
  private _changeState: Nullable<GPUDataBuffer>;
  /** (probes updated, 0, 0, 0) of the change reduction. */
  private readonly _changeReduceInfo: Vector4;
  private _changeProgram: Nullable<GPUProgram>;
  private _changeBindGroup: Nullable<BindGroup>;
  /** The last {@link ProbeVolume._changeState} read back, and the readback in flight. */
  private readonly _changeRead: Float32Array<ArrayBuffer>;
  private _changePending: boolean;
  private _changeFrame: number;
  /** Frame {@link ProbeVolume.getStats} was last called in: the change is read back only while it is. */
  private _changeAsked: number;
  private _selected: Nullable<GPUDataBuffer>;
  private readonly _selection: Uint32Array<ArrayBuffer>;
  private readonly _dataReset: Float32Array<ArrayBuffer>;
  private _frame: number;
  private _updates: number;
  private _lastUpdated: number;
  private readonly _params: Float32Array<ArrayBuffer>;
  /** The camera position the windows were last placed around, see {@link ProbeVolume.moveWindow}. */
  private readonly _anchor: Vector3;
  /** Live camera exposure over the cache exposure, see {@link ProbeVolume.setReadExposure}. */
  private _exposureScale: number;
  private readonly _rotation: Vector4;
  private readonly _prng: PRNG;
  /**
   * Per probe, in its level's spacings: the nearest hit of its last update's rays, and its
   * distance to the static scene field at its last relocation. {@link PROBE_FAR} for none.
   */
  private _hits: Nullable<GPUDataBuffer>;
  private readonly _hitsRead: Float32Array<ArrayBuffer>;
  private _hitsPending: boolean;
  private _hitsFrame: number;
  private _hitsFailed: boolean;
  /** Some probes wait for the scene field to settle before an update may classify them. */
  private _awaitSettle: boolean;
  private _listenedSDF: Nullable<SceneSDF>;
  /** Whether a batch group holds meshes the scene field does not, by its contents and the field's. */
  private readonly _groupMarks: WeakMap<BatchGroup, { tag: number; version: number; marks: boolean }>;
  private readonly _scanned: Int32Array;
  private readonly _idleScanned: Int32Array;
  private readonly _axes: ProbeAxis[];
  /** Running sums of {@link ProbeVolume.applyMarks}: per probe of a layer, and per probe of a row. */
  private readonly _markLayer: Int32Array;
  private readonly _markRow: Int32Array;
  /** The scene field's window this frame, beyond which the probes' rays see nothing it holds. */
  private _hasField: boolean;
  private readonly _fieldMin: Vector3;
  private readonly _fieldMax: Vector3;
  private _relocateProgram: Nullable<GPUProgram>;
  private _relocateBindGroup: Nullable<BindGroup>;
  private _seedProgram: Nullable<GPUProgram>;
  private _seedBindGroup: Nullable<BindGroup>;
  private _traceProgram: Nullable<GPUProgram>;
  private _traceBindGroup: Nullable<BindGroup>;
  private _traceKey: string;
  private _blendIrrProgram: Nullable<GPUProgram>;
  private _blendIrrBindGroup: Nullable<BindGroup>;
  private _blendVisProgram: Nullable<GPUProgram>;
  private _blendVisBindGroup: Nullable<BindGroup>;
  private _commitProgram: Nullable<GPUProgram>;
  private _commitBindGroup: Nullable<BindGroup>;
  private _renderStates: Nullable<RenderStateSet>;
  private readonly _scratch: Map<string, GPUDataBuffer>;
  /**
   * Given to the culls of the light pass: marks the probes around each lit object drawn that the
   * scene field does not hold, which the probes' rays and classification cannot see.
   * @internal
   */
  readonly drawnCallback: CullDrawnCallback;
  constructor(scene: Scene, options: ProbeVolumeOptions) {
    this._scene = scene;
    this._options = options;
    const levels = Math.max(1, Math.min(PROBE_MAX_LEVELS, Math.floor(options.levels)));
    const scale = Math.max(1.5, options.levelScale);
    const grid = options.grid.map((v) => Math.max(2, Math.floor(v))) as [number, number, number];
    this._levels = [];
    let tileBase = 0;
    for (let l = 0; l < levels; l++) {
      const count = grid[0] * grid[1] * grid[2];
      this._levels.push({
        grid: [...grid],
        spacing: options.spacing * scale ** l,
        count,
        tileBase,
        origin: null,
        state: new Uint8Array(count),
        lastRelocated: new Int32Array(count).fill(RELOCATE_FROM_GRID),
        lastSelected: new Int32Array(count).fill(-1),
        cursor: 0,
        near: new Uint8Array(count).fill(1),
        classifyAfter: new Int32Array(count).fill(UNSETTLED),
        drawn: new Int32Array(count).fill(-UNSETTLED),
        marks: new Int32Array(count),
        marked: false,
        wanted: new Uint8Array(count),
        wantedCount: 0,
        idleCursor: 0
      });
      tileBase += count;
    }
    this._count = tileBase;
    this._tileCols = Math.ceil(Math.sqrt(this._count));
    this._rays = Math.max(16, Math.min(1024, Math.floor(options.raysPerProbe)));
    this._budget = Math.max(1, Math.min(this._count, Math.floor(options.budget)));
    this._irradiance = null;
    this._irradianceNext = null;
    this._irradianceSeed = null;
    this._visibility = null;
    this._visibilityNext = null;
    this._visibilityFormat = getDevice().getDeviceCaps().textureCaps.getTextureFormatInfo('rg16f')?.writable
      ? 'rg16f'
      : 'rgba16f';
    this._rayTexture = null;
    this._rayFramebuffer = null;
    this._rayDirs = null;
    this._guide = null;
    this._guideProgram = null;
    this._guideBindGroup = null;
    this._guideInfo = new Vector4(0, 0, 0, 0);
    this._data = null;
    this._readable = null;
    this._readableBits = new Uint32Array(new ArrayBuffer(Math.ceil(this._count / 32) * 4));
    this._readableUploaded = new Uint32Array(new ArrayBuffer(Math.ceil(this._count / 32) * 4));
    this._feedback = null;
    this._sh = null;
    this._changeInfo = new Vector4(0, 0, 0, 0);
    this._changeSlots = null;
    this._changeState = null;
    this._changeReduceInfo = new Vector4(0, 0, 0, 0);
    this._changeProgram = null;
    this._changeBindGroup = null;
    this._changeRead = new Float32Array(new ArrayBuffer(16));
    this._changePending = false;
    this._changeFrame = -CHANGE_READ_EVERY;
    this._changeAsked = -UNSETTLED;
    this._selected = null;
    this._selection = new Uint32Array(new ArrayBuffer(this._budget * 4));
    this._dataReset = new Float32Array(new ArrayBuffer(16));
    this._frame = 0;
    this._updates = 0;
    this._lastUpdated = 0;
    this._params = new Float32Array(new ArrayBuffer(PROBE_PARAM_VEC4S * 16));
    this._anchor = new Vector3(0, 0, 0);
    this._exposureScale = 1;
    this._rotation = new Vector4(0, 0, 0, 1);
    this._prng = new PRNG(1234);
    this._hits = null;
    this._hitsRead = new Float32Array(new ArrayBuffer(this._count * 8));
    this._hitsPending = false;
    this._hitsFrame = -CLASSIFY_EVERY;
    this._hitsFailed = false;
    this._awaitSettle = true;
    this._listenedSDF = null;
    this._groupMarks = new WeakMap();
    this._scanned = new Int32Array(levels);
    this._idleScanned = new Int32Array(levels);
    const axisLength = Math.max(...grid);
    this._axes = [0, 1, 2].map(() => ({
      slot: new Int32Array(axisLength),
      inner: new Uint8Array(axisLength),
      innerAt: new Uint8Array(axisLength)
    }));
    this._markLayer = new Int32Array(grid[0] * grid[1]);
    this._markRow = new Int32Array(grid[0]);
    this._hasField = false;
    this._fieldMin = new Vector3();
    this._fieldMax = new Vector3();
    this._relocateProgram = null;
    this._relocateBindGroup = null;
    this._seedProgram = null;
    this._seedBindGroup = null;
    this._traceProgram = null;
    this._traceBindGroup = null;
    this._traceKey = '';
    this._blendIrrProgram = null;
    this._blendIrrBindGroup = null;
    this._blendVisProgram = null;
    this._blendVisBindGroup = null;
    this._commitProgram = null;
    this._commitBindGroup = null;
    this._renderStates = null;
    this._scratch = new Map();
    this.drawnCallback = (node, drawable) => this.markDrawn(node, drawable);
  }
  /** Clipmap levels. */
  get levels() {
    return this._levels.length;
  }
  /** Probes of every level together. */
  get count() {
    return this._count;
  }
  /** Spacing of the finest level. */
  get spacing() {
    return this._options.spacing;
  }
  /** True once the volume has been placed and updated, or a state restored. */
  get ready() {
    return !!this._levels[0].origin && this._updates > 0;
  }
  getStats(): ProbeVolumeStats {
    this._changeAsked = this._frame;
    let uninitialized = 0;
    let wanted = 0;
    for (const level of this._levels) {
      for (let i = 0; i < level.count; i++) {
        uninitialized += level.state[i] ? 0 : 1;
      }
      wanted += level.wantedCount;
    }
    return {
      levels: this._levels.length,
      probes: this._count,
      uninitialized,
      lastUpdated: this._lastUpdated,
      wanted,
      updates: this._updates,
      lightingChange: {
        stops: this._changeRead[0],
        hysteresis: this.globalHysteresis(this._changeRead[1]),
        probes: this._changeRead[3]
      },
      levelInfo: this._levels.map((level) => ({
        grid: [...level.grid] as [number, number, number],
        spacing: level.spacing,
        origin: (level.origin ? [...level.origin] : [0, 0, 0]) as [number, number, number]
      }))
    };
  }
  /**
   * Binds the volume for {@link sampleProbeIrradiance} in a program that declared it, with the
   * fast feedback irradiance when declared with `feedback`, and the probes' spherical harmonics in
   * place of their irradiance maps when declared with `sh`.
   */
  applyBindGroup(bg: BindGroup, feedback = false, sh = false) {
    if (!this._irradiance || !this._visibility || !this._data || !this._feedback || !this._sh) {
      return;
    }
    if (!sh) {
      bg.setTexture(PROBE_IRRADIANCE, this._irradiance, fetchSampler('clamp_linear_nomip'));
    }
    bg.setTexture(PROBE_VISIBILITY, this._visibility, fetchSampler('clamp_linear_nomip'));
    bg.setBuffer(PROBE_DATA, this._data);
    bg.setBuffer(PROBE_READABLE, this._readable!);
    bg.setValue(PROBE_PARAMS, this._params);
    if (feedback) {
      bg.setBuffer(PROBE_FEEDBACK, this._feedback);
    }
    if (sh) {
      bg.setBuffer(PROBE_SH, this._sh);
    }
  }
  /**
   * Rescales probe reads from the fixed cache exposure to the camera's. Call
   * every frame, also while frozen, so params follow exposure and SDF windows.
   */
  setReadExposure(camera: Camera) {
    const scene = this._scene;
    const live = scene.lightingMode === 'physical' ? camera.preExposure : 1;
    this._exposureScale = live / getGICacheExposure(scene.lightingMode);
    // Before the first update there are no maps; that update writes the params
    if (this._irradiance && this._visibility) {
      this.updateParams();
    }
  }
  /**
   * Follows the camera and updates a budget of probes. Called by the scene
   * once a frame after the voxel scene is lit, which the rays read.
   */
  update(sdf: SceneSDF, voxels: VoxelScene, camera: Camera) {
    // The draws since the last update marked the windows as they are, before they move
    this.applyMarks();
    const global = sdf.enabled ? sdf.global : null;
    if (!global || !voxels.lit) {
      return;
    }
    this.ensureResources();
    if (this._listenedSDF !== sdf) {
      this._listenedSDF?.off('dirty', this.onFieldDirty, this);
      sdf.on('dirty', this.onFieldDirty, this);
      this._listenedSDF = sdf;
    }
    const cameraPos = camera.getWorldPosition();
    this._anchor.set(cameraPos);
    for (const level of this._levels) {
      this.moveWindow(level, cameraPos);
    }
    this._frame++;
    if (this._awaitSettle && global.settled) {
      this.settle();
    }
    const selected = this.select(global);
    this.updateParams();
    if (selected === 0) {
      return;
    }
    this._selected!.bufferSubData(0, this._selection);
    // A fresh random rotation of the ray set each update
    this.randomRotation();
    RenderGraphExecutor.profileScope('ProbeRelocate', () => this.runRelocate(global, selected));
    // After the relocation, which decides which probes start over, and before
    // the blend, which reads the seeds
    RenderGraphExecutor.profileScope('ProbeSeed', () => this.runSeed(selected));
    RenderGraphExecutor.profileScope('ProbeGuide', () => this.runGuide(selected));
    RenderGraphExecutor.profileScope('ProbeTrace', () => this.runTrace(global, voxels, camera, selected));
    this.runBlend(selected);
    RenderGraphExecutor.profileScope('ProbeChange', () => this.runChange(selected));
    RenderGraphExecutor.profileScope('ProbeCommit', () => this.runCommit(selected));
    this._updates++;
    this._lastUpdated = selected;
    // After this frame's updates, which the copy follows
    this.readHits();
    this.readChange();
  }
  /**
   * Saves the volume: its maps, probe data and windows, to restore with
   * {@link ProbeVolume.importState} on a volume built with the same settings.
   * Resolves once the GPU has handed the maps back.
   */
  async exportState(): Promise<ArrayBuffer> {
    if (!this.ready || !this._irradiance || !this._visibility || !this._data) {
      throw new Error('ProbeVolume.exportState(): nothing to save yet');
    }
    const irr = new Uint16Array(new ArrayBuffer(this._irradiance.width * this._irradiance.height * 8));
    const visTexels = this._visibility.width * this._visibility.height;
    const visChannels = this._visibilityFormat === 'rg16f' ? 2 : 4;
    const visRead = new Uint16Array(new ArrayBuffer(visTexels * visChannels * 2));
    const data = new Float32Array(new ArrayBuffer(this._count * 16));
    // Issued together so the three readbacks wait for the GPU once, not three times
    await Promise.all([
      this._irradiance.readPixels(0, 0, this._irradiance.width, this._irradiance.height, 0, 0, irr),
      this._visibility.readPixels(0, 0, this._visibility.width, this._visibility.height, 0, 0, visRead),
      this._data.getBufferSubData(new Uint8Array(data.buffer), 0, data.byteLength)
    ]);
    // Saved as rgba16f whatever the device keeps, so a state moves between devices
    const vis = visChannels === 4 ? visRead : expandVisibility(visRead, visTexels);
    const header = JSON.stringify({
      grid: this._options.grid,
      spacing: this._options.spacing,
      levels: this._levels.length,
      levelScale: this._options.levelScale,
      origins: this._levels.map((l) => l.origin),
      irradiance: [this._irradiance.width, this._irradiance.height],
      visibility: [this._visibility.width, this._visibility.height]
    });
    const headerBytes = new TextEncoder().encode(header);
    const headerLength = (headerBytes.byteLength + 3) & ~3;
    const out = new Uint8Array(12 + headerLength + irr.byteLength + vis.byteLength + data.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, STATE_MAGIC, true);
    view.setUint32(4, STATE_VERSION, true);
    view.setUint32(8, headerLength, true);
    out.fill(0x20, 12, 12 + headerLength);
    out.set(headerBytes, 12);
    let offset = 12 + headerLength;
    out.set(new Uint8Array(irr.buffer), offset);
    offset += irr.byteLength;
    out.set(new Uint8Array(vis.buffer), offset);
    offset += vis.byteLength;
    out.set(new Uint8Array(data.buffer), offset);
    return out.buffer;
  }
  /**
   * Reads back up to `limit` probes of a level inside a world box, nearest the
   * centre first, for inspection: position, update/inactive state, mean
   * irradiance and sky visibility, and min/mean visibility hit distance.
   */
  async queryProbes(level: number, min: Vector3, max: Vector3, limit = 512) {
    const l = this._levels[level];
    if (!l || !l.origin || !this._irradiance || !this._visibility || !this._data) {
      return null;
    }
    const s = l.spacing;
    const lo = [Math.ceil(min.x / s), Math.ceil(min.y / s), Math.ceil(min.z / s)];
    const hi = [Math.floor(max.x / s), Math.floor(max.y / s), Math.floor(max.z / s)];
    const centre = [(min.x + max.x) / 2, (min.y + max.y) / 2, (min.z + max.z) / 2];
    const picked: { world: number[]; index: number }[] = [];
    for (let z = lo[2]; z <= hi[2]; z++) {
      for (let y = lo[1]; y <= hi[1]; y++) {
        for (let x = lo[0]; x <= hi[0]; x++) {
          const w = [x, y, z];
          if (w.some((v, a) => v < l.origin![a] || v >= l.origin![a] + l.grid[a])) {
            continue;
          }
          const local =
            wrapIndex(x, l.grid[0]) +
            l.grid[0] * (wrapIndex(y, l.grid[1]) + l.grid[1] * wrapIndex(z, l.grid[2]));
          picked.push({ world: w, index: local });
        }
      }
    }
    const dist2 = (w: number[]) => w.reduce((acc, v, a) => acc + (v * s - centre[a]) ** 2, 0);
    picked.sort((a, b) => dist2(a.world) - dist2(b.world));
    picked.length = Math.min(picked.length, limit);
    const irr = new Uint16Array(new ArrayBuffer(this._irradiance.width * this._irradiance.height * 8));
    const visChannels = this._visibilityFormat === 'rg16f' ? 2 : 4;
    const vis = new Uint16Array(
      new ArrayBuffer(this._visibility.width * this._visibility.height * visChannels * 2)
    );
    const data = new Float32Array(new ArrayBuffer(this._count * 16));
    await Promise.all([
      this._irradiance.readPixels(0, 0, this._irradiance.width, this._irradiance.height, 0, 0, irr),
      this._visibility.readPixels(0, 0, this._visibility.width, this._visibility.height, 0, 0, vis),
      this._data.getBufferSubData(new Uint8Array(data.buffer), 0, data.byteLength)
    ]);
    const tileMean = (
      texels: number,
      width: number,
      channels: number,
      raw: Uint16Array,
      index: number,
      reduce: (texel: number[]) => void
    ) => {
      const ox = (index % this._tileCols) * texels;
      const oy = Math.floor(index / this._tileCols) * texels;
      // Interior texels only; the border repeats them
      for (let y = 1; y < texels - 1; y++) {
        for (let x = 1; x < texels - 1; x++) {
          const o = ((oy + y) * width + ox + x) * channels;
          const t: number[] = [];
          for (let c = 0; c < channels; c++) {
            t.push(half2float(raw[o + c]));
          }
          reduce(t);
        }
      }
    };
    const probes = picked.map(({ world, index }) => {
      const tile = l.tileBase + index;
      const d = data.subarray(tile * 4, tile * 4 + 4);
      const irrSum = [0, 0, 0, 0];
      let n = 0;
      tileMean(IRRADIANCE_TEXELS, this._irradiance!.width, 4, irr, tile, (t) => {
        for (let c = 0; c < 4; c++) {
          irrSum[c] += t[c];
        }
        n++;
      });
      let visMin = Infinity;
      let visSum = 0;
      let m = 0;
      tileMean(VISIBILITY_TEXELS, this._visibility!.width, visChannels, vis, tile, (t) => {
        visMin = Math.min(visMin, t[0]);
        visSum += t[0];
        m++;
      });
      const r = (v: number) => Math.round(v * 1000) / 1000;
      // Lighting to significant digits: at night it is orders of magnitude below a fixed rounding
      const sig = (v: number) => (v === 0 || !Number.isFinite(v) ? v : Number(v.toPrecision(4)));
      // Irradiance towards each axis (+x, -x, +y, -y, +z, -z), filtered as surfaces sample it
      const irradianceAxes = AXIS_DIRECTIONS.map((dir) =>
        sampleTileBilinear(IRRADIANCE_TEXELS, this._irradiance!.width, irr, this._tileCols, tile, dir).map(
          sig
        )
      );
      return {
        world,
        position: [world[0] * s + d[0], world[1] * s + d[1], world[2] * s + d[2]].map(r),
        offset: [d[0], d[1], d[2]].map(r),
        updated: d[3] > 0.5,
        inactive: d[3] > PROBE_STATE_INACTIVE - 0.5,
        irradiance: irrSum.slice(0, 3).map((v) => sig(v / n)),
        irradianceAxes,
        sky: r(irrSum[3] / n),
        hitMin: r(visMin),
        hitMean: r(visSum / m),
        // Whether a surface may read it this frame, and frames since its last update (-1 never)
        wanted: l.wanted[index] === 1,
        framesSinceUpdate: l.lastSelected[index] < 0 ? -1 : this._frame - l.lastSelected[index]
      };
    });
    return { level, spacing: s, origin: [...l.origin], grid: [...l.grid], probes };
  }
  /**
   * Restores a state saved by {@link ProbeVolume.exportState} with matching
   * settings; freeze the lighting afterwards or the windows follow the camera.
   */
  importState(buffer: ArrayBuffer) {
    const view = new DataView(buffer);
    if (view.getUint32(0, true) !== STATE_MAGIC || view.getUint32(4, true) !== STATE_VERSION) {
      throw new Error('ProbeVolume.importState(): not a probe state');
    }
    const headerLength = view.getUint32(8, true);
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 12, headerLength)));
    if (
      header.levels !== this._levels.length ||
      header.spacing !== this._options.spacing ||
      header.levelScale !== this._options.levelScale ||
      header.grid.some((v: number, i: number) => v !== this._options.grid[i])
    ) {
      throw new Error('ProbeVolume.importState(): the state was saved with other settings');
    }
    this.ensureResources();
    const irrSize = this._irradiance!.width * this._irradiance!.height * 4;
    const visSize = this._visibility!.width * this._visibility!.height * 4;
    let offset = 12 + headerLength;
    const irr = new Uint16Array(buffer, offset, irrSize);
    offset += irr.byteLength;
    const vis = new Uint16Array(buffer, offset, visSize);
    offset += vis.byteLength;
    const visTexels = this._visibility!.width * this._visibility!.height;
    const data = new Float32Array(buffer, offset, this._count * 4);
    this._irradiance!.update(irr, 0, 0, this._irradiance!.width, this._irradiance!.height);
    this._visibility!.update(
      this._visibilityFormat === 'rg16f' ? compactVisibility(vis, visTexels) : vis,
      0,
      0,
      this._visibility!.width,
      this._visibility!.height
    );
    this._data!.bufferSubData(0, data);
    // The fast feedback irradiance is not saved: it is the irradiance along its axes once settled
    const feedback = new Float32Array(new ArrayBuffer(this._count * 6 * 16));
    for (let i = 0; i < this._count; i++) {
      if (data[i * 4 + 3] <= 0.5) {
        // Never updated: its first update writes it
        continue;
      }
      for (let a = 0; a < 6; a++) {
        const rgb = sampleTileBilinear(
          IRRADIANCE_TEXELS,
          this._irradiance!.width,
          irr,
          this._tileCols,
          i,
          PROBE_FEEDBACK_AXES[a]
        );
        feedback.set([rgb[0], rgb[1], rgb[2], FEEDBACK_MAX_UPDATES], (i * 6 + a) * 4);
      }
    }
    this._feedback!.bufferSubData(0, feedback);
    // Nor are the spherical harmonics, a fit of the maps
    this._sh!.bufferSubData(
      0,
      projectProbeSH(irr, this._irradiance!.width, this._tileCols, data, this._count)
    );
    this._levels.forEach((level, l) => {
      level.origin = header.origins[l];
      for (let i = 0; i < level.count; i++) {
        level.state[i] = data[(level.tileBase + i) * 4 + 3] > 0.5 ? 1 : 0;
      }
    });
    // The finest window's centre, until the next update places the windows around the camera
    const finest = this._levels[0];
    const centre = (a: number) => (finest.origin![a] + (finest.grid[a] - 1) / 2) * finest.spacing;
    this._anchor.setXYZ(centre(0), centre(1), centre(2));
    this.resetClassification();
    this.updateParams();
    this._updates = Math.max(this._updates, 1);
  }
  dispose() {
    for (const tex of [
      this._irradiance,
      this._irradianceNext,
      this._irradianceSeed,
      this._visibility,
      this._visibilityNext,
      this._rayTexture,
      this._rayDirs
    ]) {
      tex?.dispose();
    }
    this._irradiance =
      this._irradianceNext =
      this._irradianceSeed =
      this._visibility =
      this._visibilityNext =
      this._rayTexture =
      this._rayDirs =
        null;
    this._rayFramebuffer?.dispose();
    this._rayFramebuffer = null;
    this._data?.dispose();
    this._readable?.dispose();
    this._feedback?.dispose();
    this._sh?.dispose();
    this._selected?.dispose();
    this._hits?.dispose();
    this._guide?.dispose();
    this._changeSlots?.dispose();
    this._changeState?.dispose();
    this._data = this._readable = this._feedback = this._selected = this._hits = this._guide = null;
    this._sh = null;
    this._changeSlots = this._changeState = null;
    this._hitsPending = false;
    this._changePending = false;
    this._changeRead.fill(0);
    this._listenedSDF?.off('dirty', this.onFieldDirty, this);
    this._listenedSDF = null;
    for (const buffer of this._scratch.values()) {
      buffer.dispose();
    }
    this._scratch.clear();
    for (const bg of [
      this._relocateBindGroup,
      this._seedBindGroup,
      this._guideBindGroup,
      this._traceBindGroup,
      this._blendIrrBindGroup,
      this._blendVisBindGroup,
      this._commitBindGroup,
      this._changeBindGroup
    ]) {
      bg?.dispose();
    }
    for (const prog of [
      this._relocateProgram,
      this._seedProgram,
      this._guideProgram,
      this._traceProgram,
      this._blendIrrProgram,
      this._blendVisProgram,
      this._commitProgram,
      this._changeProgram
    ]) {
      prog?.dispose();
    }
    this._relocateBindGroup = this._traceBindGroup = this._blendIrrBindGroup = this._blendVisBindGroup = null;
    this._relocateProgram = this._traceProgram = this._blendIrrProgram = this._blendVisProgram = null;
    this._seedProgram = this._seedBindGroup = null;
    this._guideProgram = this._guideBindGroup = null;
    this._commitProgram = this._commitBindGroup = null;
    this._changeProgram = this._changeBindGroup = null;
    for (const level of this._levels) {
      level.origin = null;
      level.marks.fill(0);
      level.marked = false;
    }
    this._updates = 0;
  }
  /** @internal */
  private ensureResources() {
    if (this._irradiance) {
      return;
    }
    const device = getDevice();
    const rows = Math.ceil(this._count / this._tileCols);
    const make = (
      texels: number,
      name: string,
      cols = this._tileCols,
      r = rows,
      format: 'rgba16f' | 'rg16f' = 'rgba16f'
    ) => {
      const tex = device.createTexture2D(format, cols * texels, r * texels, {
        mipmapping: false,
        writable: true
      })!;
      tex.name = name;
      return tex;
    };
    this._irradiance = make(IRRADIANCE_TEXELS, '@ProbeIrradiance');
    // The blend outputs hold one update's tiles, committed to the maps after
    const stagingRows = Math.ceil(this._budget / STAGING_COLS);
    this._irradianceNext = make(IRRADIANCE_TEXELS, '@ProbeIrradianceNext', STAGING_COLS, stagingRows);
    this._irradianceSeed = make(IRRADIANCE_TEXELS, '@ProbeIrradianceSeed', STAGING_COLS, stagingRows);
    this._visibility = make(
      VISIBILITY_TEXELS,
      '@ProbeVisibility',
      this._tileCols,
      rows,
      this._visibilityFormat
    );
    this._visibilityNext = make(
      VISIBILITY_TEXELS,
      '@ProbeVisibilityNext',
      STAGING_COLS,
      stagingRows,
      this._visibilityFormat
    );
    this._rayTexture = device.createTexture2D('rgba16f', this._rays, this._budget, { mipmapping: false })!;
    this._rayTexture.name = '@ProbeRays';
    this._rayFramebuffer = device.createFrameBuffer([this._rayTexture], null)!;
    this._rayDirs = device.createTexture2D('rgba32f', this._rays, this._budget, {
      mipmapping: false,
      writable: true
    })!;
    this._rayDirs.name = '@ProbeRayDirections';
    this._guide = device.createBuffer(this._count * GUIDE_CELLS * 4, { usage: 'uniform', storage: true })!;
    this._guide.bufferSubData(0, new Float32Array(new ArrayBuffer(this._count * GUIDE_CELLS * 4)));
    this._data = device.createBuffer(this._count * 16, { usage: 'uniform', storage: true })!;
    this._data.bufferSubData(0, new Float32Array(new ArrayBuffer(this._count * 16)));
    // Every probe readable until the first update classifies them
    this._readable = device.createBuffer(this._readableBits.byteLength, { usage: 'uniform', storage: true })!;
    this._readableUploaded.fill(0xffffffff);
    this._readable.bufferSubData(0, this._readableUploaded);
    // Written by each probe's first update, before any surface or bounce reads it
    this._feedback = device.createBuffer(this._count * 6 * 16, { usage: 'uniform', storage: true })!;
    this._feedback.bufferSubData(0, new Float32Array(new ArrayBuffer(this._count * 6 * 16)));
    this._sh = device.createBuffer(this._count * PROBE_SH_WORDS * 4, { usage: 'uniform', storage: true })!;
    this._sh.bufferSubData(0, new Uint32Array(new ArrayBuffer(this._count * PROBE_SH_WORDS * 4)));
    this._selected = device.createBuffer(this._budget * 4, { usage: 'uniform', storage: true })!;
    this._hits = device.createBuffer(this._count * 8, { usage: 'uniform', storage: true })!;
    this._hitsPending = false;
    this._changeSlots = device.createBuffer(this._budget * 8, { usage: 'uniform', storage: true })!;
    // No change measured yet: the updates keep the hysteresis
    this._changeState = device.createBuffer(16, { usage: 'uniform', storage: true })!;
    this._changeState.bufferSubData(0, new Float32Array(4));
    this._changePending = false;
    this._changeRead.fill(0);
    for (const level of this._levels) {
      level.state.fill(0);
    }
    this.resetClassification();
  }
  /**
   * Re-centres a level's window on the camera, a spacing at a time, its centre (first probe plus
   * (n - 1) / 2) within half a spacing of the camera on each axis, as the fade of
   * sampleProbeIrradiance assumes; probes that entered start over.
   * @internal
   */
  private moveWindow(level: ProbeLevel, cameraPos: Vector3) {
    const s = level.spacing;
    const n = level.grid;
    const next: [number, number, number] = [
      Math.floor(cameraPos.x / s - n[0] / 2 + 1),
      Math.floor(cameraPos.y / s - n[1] / 2 + 1),
      Math.floor(cameraPos.z / s - n[2] / 2 + 1)
    ];
    const prev = level.origin;
    if (prev && prev[0] === next[0] && prev[1] === next[1] && prev[2] === next[2]) {
      return;
    }
    level.origin = next;
    // The probes entering are classified once the field there is known
    this._awaitSettle = true;
    for (let z = 0; z < n[2]; z++) {
      for (let y = 0; y < n[1]; y++) {
        for (let x = 0; x < n[0]; x++) {
          const wx = next[0] + x;
          const wy = next[1] + y;
          const wz = next[2] + z;
          const inPrev =
            !!prev &&
            wx >= prev[0] &&
            wy >= prev[1] &&
            wz >= prev[2] &&
            wx < prev[0] + n[0] &&
            wy < prev[1] + n[1] &&
            wz < prev[2] + n[2];
          if (!inPrev) {
            const index = wrapIndex(wx, n[0]) + n[0] * (wrapIndex(wy, n[1]) + n[1] * wrapIndex(wz, n[2]));
            level.state[index] = 0;
            level.lastRelocated[index] = RELOCATE_FROM_GRID;
            level.near[index] = 1;
            level.classifyAfter[index] = UNSETTLED;
            level.drawn[index] = -UNSETTLED;
            this._data!.bufferSubData((level.tileBase + index) * 16, this._dataReset);
          }
        }
      }
    }
  }
  /**
   * Picks the probes to update: never-updated ones first (a quarter of the budget to the
   * coarsest level, the rest finest first); then a trickle of the probes no surface reads, each
   * about once per {@link IDLE_PROBE_PERIOD} frames; then the probes surfaces may read, each level
   * by its share of them and what is left finest first; then, with budget to spare, more of the
   * probes no surface reads. At most once per frame per probe, since two updates would race on
   * the same staged tile.
   * @internal
   */
  private select(global: NonNullable<SceneSDF['global']>) {
    let count = 0;
    const budget = this._budget;
    const frame = this._frame;
    const takeNew = (l: number, limit: number) => {
      const level = this._levels[l];
      for (let i = 0; i < level.count && count < limit; i++) {
        if (!level.state[i]) {
          this._selection[count++] =
            ((level.tileBase + i) | (l << SELECT_LEVEL_SHIFT) | SELECT_FIRST_BIT) >>> 0;
          level.state[i] = 1;
          level.lastSelected[i] = frame;
        }
      }
    };
    if (this._levels.length > 1) {
      takeNew(this._levels.length - 1, budget >> 2);
    }
    for (let l = 0; l < this._levels.length && count < budget; l++) {
      takeNew(l, budget);
    }
    const wantedTotal = this.computeWanted(global);
    this._scanned.fill(0);
    this._idleScanned.fill(0);
    // Probes no surface reads, along their own cursor, scanning at most `scans` of them
    const takeIdle = (l: number, scans: number) => {
      const level = this._levels[l];
      for (let n = 0; n < scans && count < budget && this._idleScanned[l] < level.count; n++) {
        const i = level.idleCursor;
        level.idleCursor = (i + 1) % level.count;
        this._idleScanned[l]++;
        if (level.state[i] && !level.wanted[i] && level.lastSelected[i] !== frame) {
          this._selection[count++] = ((level.tileBase + i) | (l << SELECT_LEVEL_SHIFT)) >>> 0;
          level.lastSelected[i] = frame;
        }
      }
    };
    // Probes some surface may read, at most `limit` of them
    const takeWanted = (l: number, limit: number) => {
      const level = this._levels[l];
      let taken = 0;
      while (taken < limit && count < budget && this._scanned[l] < level.count) {
        const i = level.cursor;
        level.cursor = (i + 1) % level.count;
        this._scanned[l]++;
        if (level.state[i] && level.wanted[i] && level.lastSelected[i] !== frame) {
          this._selection[count++] = ((level.tileBase + i) | (l << SELECT_LEVEL_SHIFT)) >>> 0;
          level.lastSelected[i] = frame;
          taken++;
        }
      }
    };
    for (let l = 0; l < this._levels.length; l++) {
      takeIdle(l, Math.ceil(this._levels[l].count / IDLE_PROBE_PERIOD));
    }
    if (wantedTotal > 0) {
      const remaining = budget - count;
      for (let l = 0; l < this._levels.length; l++) {
        takeWanted(l, Math.ceil((remaining * this._levels[l].wantedCount) / wantedTotal));
      }
      for (let l = 0; l < this._levels.length; l++) {
        takeWanted(l, budget);
      }
    }
    for (let l = 0; l < this._levels.length; l++) {
      takeIdle(l, this._levels[l].count);
    }
    for (let i = count; i < budget; i++) {
      this._selection[i] = 0xffffffff;
    }
    return count;
  }
  /**
   * Reach of a probe in its level's spacings: a surface reads the eight probes around the point
   * it samples, which the normal and view biases displace from the surface.
   * @internal
   */
  private reach() {
    return Math.sqrt(3) + this._options.normalBias + this._options.viewBias;
  }
  /**
   * Finds the probes some surface may read this frame: any not covered by the finer level's
   * full-weight region that has geometry within reach by its classification, is not classified
   * yet, or had a drawn object the probes' rays cannot see come within reach.
   * @returns How many, all levels together.
   * @internal
   */
  private computeWanted(global: NonNullable<SceneSDF['global']>) {
    const drawnFrom = this._frame - DRAWN_FRAMES;
    // For the draws of this frame, see markDrawn
    this._hasField = global.getCoverage(this._fieldMin, this._fieldMax);
    let total = 0;
    for (let l = 0; l < this._levels.length; l++) {
      const level = this._levels[l];
      const origin = level.origin!;
      const n = level.grid;
      const s = level.spacing;
      const finer = l > 0 ? this._levels[l - 1] : null;
      for (let a = 0; a < 3; a++) {
        const axis = this._axes[a];
        // A finer level is fully weighted 2.5 probes in from its edge, see sampleProbeIrradiance
        const fullWeight = (x: number) => {
          const g = x / finer!.spacing - finer!.origin![a];
          const fromAnchor = finer!.grid[a] / 2 - 1 - Math.abs(x - this._anchor[a]) / finer!.spacing;
          return Math.min(g, finer!.grid[a] - 1 - g, fromAnchor) >= 2.5;
        };
        for (let k = 0; k < n[a]; k++) {
          const w = origin[a] + k;
          const p = w * s;
          axis.slot[k] = wrapIndex(w, n[a]);
          // The edge distance is concave in x, so the ends of the probe's footprint decide
          axis.inner[k] = finer?.origin && fullWeight(p - s) && fullWeight(p + s) ? 1 : 0;
          axis.innerAt[axis.slot[k]] = axis.inner[k];
        }
      }
      const [ax, ay, az] = this._axes;
      const near = level.near;
      const drawn = level.drawn;
      const wanted = level.wanted;
      const bits = this._readableBits;
      let count = 0;
      for (let kz = 0; kz < n[2]; kz++) {
        const sz = az.slot[kz];
        for (let ky = 0; ky < n[1]; ky++) {
          const base = n[0] * (ay.slot[ky] + n[1] * sz);
          const inner = ay.inner[ky] & az.inner[kz];
          // A row of the window holds the same probes as a row of the storage, which goes in order
          for (let x = 0; x < n[0]; x++) {
            const i = base + x;
            const readable = near[i] === 1 || drawn[i] >= drawnFrom;
            const want = (inner & ax.innerAt[x]) === 0 && readable ? 1 : 0;
            wanted[i] = want;
            count += want;
            // Probes no surface reads go unread too, see PROBE_READABLE: the level above answers
            const tile = level.tileBase + i;
            if (readable) {
              bits[tile >> 5] |= 1 << (tile & 31);
            } else {
              bits[tile >> 5] &= ~(1 << (tile & 31));
            }
          }
        }
      }
      level.wantedCount = count;
      total += count;
    }
    this.uploadReadable();
    return total;
  }
  /** Uploads the readable bits of {@link ProbeVolume.computeWanted} when they changed. @internal */
  private uploadReadable() {
    const bits = this._readableBits;
    const uploaded = this._readableUploaded;
    let changed = false;
    for (let w = 0; w < bits.length; w++) {
      if (bits[w] !== uploaded[w]) {
        changed = true;
        break;
      }
    }
    if (changed && this._readable) {
      uploaded.set(bits);
      this._readable.bufferSubData(0, uploaded);
    }
  }
  /** Every probe unclassified, so wanted, until the scene field has settled and updates classify it. @internal */
  private resetClassification() {
    for (const level of this._levels) {
      level.near.fill(1);
      level.classifyAfter.fill(UNSETTLED);
      level.drawn.fill(-UNSETTLED);
      level.marks.fill(0);
      level.marked = false;
    }
    this._awaitSettle = true;
  }
  /**
   * The scene field holds the scene now: updates from this frame on classify the probes waiting
   * for it, relocating first, since their distance to the field comes from the relocation.
   * @internal
   */
  private settle() {
    this._awaitSettle = false;
    for (const level of this._levels) {
      for (let i = 0; i < level.count; i++) {
        if (level.classifyAfter[i] === UNSETTLED) {
          level.classifyAfter[i] = this._frame;
          level.lastRelocated[i] = RELOCATE_FROM_GRID;
        }
      }
    }
  }
  /** Geometry changed in a box: the probes within reach of it wait for the field and reclassify. @internal */
  private onFieldDirty(min: Vector3, max: Vector3) {
    const reach = this.reach();
    for (const level of this._levels) {
      const o = level.origin;
      if (!o) {
        continue;
      }
      const s = level.spacing;
      const r = reach * s;
      const n = level.grid;
      const x0 = Math.max(o[0], Math.ceil((min.x - r) / s));
      const y0 = Math.max(o[1], Math.ceil((min.y - r) / s));
      const z0 = Math.max(o[2], Math.ceil((min.z - r) / s));
      const x1 = Math.min(o[0] + n[0] - 1, Math.floor((max.x + r) / s));
      const y1 = Math.min(o[1] + n[1] - 1, Math.floor((max.y + r) / s));
      const z1 = Math.min(o[2] + n[2] - 1, Math.floor((max.z + r) / s));
      if (!(x0 <= x1 && y0 <= y1 && z0 <= z1)) {
        continue;
      }
      for (let z = z0; z <= z1; z++) {
        for (let y = y0; y <= y1; y++) {
          const base = n[0] * (wrapIndex(y, n[1]) + n[1] * wrapIndex(z, n[2]));
          for (let x = x0; x <= x1; x++) {
            const i = base + wrapIndex(x, n[0]);
            level.near[i] = 1;
            level.classifyAfter[i] = UNSETTLED;
            level.lastRelocated[i] = RELOCATE_FROM_GRID;
          }
        }
      }
      this._awaitSettle = true;
    }
  }
  /**
   * Marks the probes within reach of a lit object drawn that the probes' rays cannot see, see
   * {@link ProbeVolume.drawnCallback}: all of them for an object the scene field does not hold,
   * those whose reach leaves the field's window for one it does. A batch group taken whole is
   * marked by its bounds, as one object the field holds unless it holds a lit mesh it does not.
   * The marks are boxes of probes, applied at the next update, see {@link ProbeVolume.applyMarks}.
   * @internal
   */
  private markDrawn(node: SceneNode, drawable: Nullable<Drawable>) {
    let held: boolean;
    if (drawable) {
      if (drawable.isUnlit()) {
        return;
      }
      held = this._scene.sdf.holdsStatic(node);
    } else if (node.isBatchGroup()) {
      held = !this.groupMarks(node);
    } else {
      return;
    }
    const bv = node.getWorldBoundingVolume();
    if (!bv) {
      return;
    }
    const box = bv.toAABB();
    const min = box.minPoint;
    const max = box.maxPoint;
    const fmin = this._fieldMin;
    const fmax = this._fieldMax;
    // Wholly inside the field's window, the rays see it
    if (
      held &&
      this._hasField &&
      min.x >= fmin.x &&
      min.y >= fmin.y &&
      min.z >= fmin.z &&
      max.x <= fmax.x &&
      max.y <= fmax.y &&
      max.z <= fmax.z
    ) {
      return;
    }
    const outsideOnly = held && this._hasField;
    const reach = this.reach();
    for (const level of this._levels) {
      const o = level.origin;
      if (!o) {
        continue;
      }
      const s = level.spacing;
      const r = reach * s;
      const n = level.grid;
      // Infinite bounds clamp to the window
      const x0 = Math.max(o[0], Math.ceil((min.x - r) / s));
      const y0 = Math.max(o[1], Math.ceil((min.y - r) / s));
      const z0 = Math.max(o[2], Math.ceil((min.z - r) / s));
      const x1 = Math.min(o[0] + n[0] - 1, Math.floor((max.x + r) / s));
      const y1 = Math.min(o[1] + n[1] - 1, Math.floor((max.y + r) / s));
      const z1 = Math.min(o[2] + n[2] - 1, Math.floor((max.z + r) / s));
      if (!(x0 <= x1 && y0 <= y1 && z0 <= z1)) {
        continue;
      }
      this.addMarks(level, x0, y0, z0, x1, y1, z1, 1);
      if (outsideOnly) {
        // Less the probes whose reach lies within the field's window, from which the rays see it
        const ix0 = Math.max(x0, firstReachAbove(fmin.x, r, s));
        const iy0 = Math.max(y0, firstReachAbove(fmin.y, r, s));
        const iz0 = Math.max(z0, firstReachAbove(fmin.z, r, s));
        const ix1 = Math.min(x1, lastReachBelow(fmax.x, r, s));
        const iy1 = Math.min(y1, lastReachBelow(fmax.y, r, s));
        const iz1 = Math.min(z1, lastReachBelow(fmax.z, r, s));
        if (ix0 <= ix1 && iy0 <= iy1 && iz0 <= iz1) {
          this.addMarks(level, ix0, iy0, iz0, ix1, iy1, iz1, -1);
        }
      }
    }
  }
  /**
   * Adds `v` to the probes of a box of world probe indices within a level's window, by the box's
   * corners in the level's marks.
   * @internal
   */
  private addMarks(
    level: ProbeLevel,
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    v: number
  ) {
    const o = level.origin!;
    const n = level.grid;
    const m = level.marks;
    const ax = x0 - o[0];
    const ay = y0 - o[1];
    const az = z0 - o[2];
    const bx = x1 + 1 - o[0];
    const by = y1 + 1 - o[1];
    const bz = z1 + 1 - o[2];
    const nx = n[0];
    const ny = n[1];
    // Each corner signed by how many of its ends are past the box; a corner past the window's
    // last probe changes none within it, and the first corner is always within
    const i = ax + nx * (ay + ny * az);
    const dx = bx - ax;
    const dy = nx * (by - ay);
    const dz = nx * ny * (bz - az);
    const hasX = bx < nx;
    const hasY = by < ny;
    m[i] += v;
    if (hasX) {
      m[i + dx] -= v;
    }
    if (hasY) {
      m[i + dy] -= v;
      if (hasX) {
        m[i + dx + dy] += v;
      }
    }
    if (bz < n[2]) {
      m[i + dz] -= v;
      if (hasX) {
        m[i + dx + dz] += v;
      }
      if (hasY) {
        m[i + dy + dz] += v;
        if (hasX) {
          m[i + dx + dy + dz] -= v;
        }
      }
    }
    level.marked = true;
  }
  /**
   * Stamps the probes the draws since the last update marked with the frame they were drawn in,
   * which the windows have not moved since: running sums along x, y and z turn the marked corners
   * into how many boxes hold each probe, so that a draw costs its corners whatever its size.
   * @internal
   */
  private applyMarks() {
    const frame = this._frame;
    for (const level of this._levels) {
      if (!level.marked) {
        continue;
      }
      level.marked = false;
      const m = level.marks;
      const o = level.origin;
      if (!o) {
        m.fill(0);
        continue;
      }
      const nx = level.grid[0];
      const ny = level.grid[1];
      const nz = level.grid[2];
      const drawn = level.drawn;
      // A probe's count sums the corners up to it: along its row, over the rows before it in its
      // layer, then over the layers before it; the marks are cleared as they are read
      const layers = this._markLayer.fill(0);
      const rows = this._markRow;
      const sx = wrapIndex(o[0], nx);
      let i = 0;
      for (let z = 0; z < nz; z++) {
        const sz = wrapIndex(o[2] + z, nz);
        rows.fill(0);
        let j = 0;
        for (let y = 0; y < ny; y++) {
          const base = nx * (wrapIndex(o[1] + y, ny) + ny * sz);
          let x = sx;
          let run = 0;
          for (let k = 0; k < nx; k++, i++, j++) {
            run += m[i];
            m[i] = 0;
            const inLayer = rows[k] + run;
            rows[k] = inLayer;
            const count = layers[j] + inLayer;
            layers[j] = count;
            if (count > 0) {
              drawn[base + x] = frame;
            }
            if (++x === nx) {
              x = 0;
            }
          }
        }
      }
    }
  }
  /** Whether a batch group holds a lit mesh the scene field does not, kept until either changes. @internal */
  private groupMarks(group: BatchGroup) {
    const sdf = this._scene.sdf;
    const version = sdf.layoutVersion;
    let entry = this._groupMarks.get(group);
    if (!entry || entry.tag !== group.changeTag || entry.version !== version) {
      let marks = false;
      group.iterate((node) => {
        marks = node.isMesh() && !node.isUnlit() && !sdf.holdsStatic(node);
        return marks;
      });
      entry = { tag: group.changeTag, version, marks };
      this._groupMarks.set(group, entry);
    }
    return entry.marks;
  }
  /** Reads the probes' nearest geometry back every {@link CLASSIFY_EVERY} frames, one read at a time. @internal */
  private readHits() {
    const buffer = this._hits;
    if (!buffer || this._hitsPending || this._hitsFailed || this._frame - this._hitsFrame < CLASSIFY_EVERY) {
      return;
    }
    const requested = this._frame;
    this._hitsPending = true;
    this._hitsFrame = requested;
    buffer
      .getBufferSubData(new Uint8Array(this._hitsRead.buffer), 0, this._hitsRead.byteLength)
      .then(() => {
        if (buffer === this._hits) {
          this.classify(requested);
        }
      })
      .catch((err) => {
        // Without readback the probes stay unclassified, all of them updated as before
        this._hitsFailed = true;
        console.warn('ProbeVolume: probe classification readback failed', err);
      })
      .finally(() => {
        if (buffer === this._hits) {
          this._hitsPending = false;
        }
      });
  }
  /**
   * Reads the volume-wide change back every {@link CHANGE_READ_EVERY} frames while
   * {@link ProbeVolume.getStats} is being called, one read at a time.
   * @internal
   */
  private readChange() {
    const buffer = this._changeState;
    if (
      !buffer ||
      this._changePending ||
      this._frame - this._changeFrame < CHANGE_READ_EVERY ||
      this._frame - this._changeAsked > 10 * CHANGE_READ_EVERY
    ) {
      return;
    }
    this._changePending = true;
    this._changeFrame = this._frame;
    const read = new Float32Array(new ArrayBuffer(16));
    buffer
      .getBufferSubData(new Uint8Array(read.buffer), 0, read.byteLength)
      .then(() => {
        if (buffer === this._changeState) {
          this._changeRead.set(read);
          this._changePending = false;
        }
      })
      .catch((err) => {
        // Left pending, so no further reads: the stats keep the last value
        if (buffer === this._changeState) {
          console.warn('ProbeVolume: lighting change readback failed', err);
        }
      });
  }
  /** The hysteresis of an update under a volume-wide change that takes `drop` of its drop. @internal */
  private globalHysteresis(drop: number) {
    const h = this._options.hysteresis;
    return h + (Math.min(h, GLOBAL_CHANGE_HYSTERESIS) - h) * drop;
  }
  /**
   * Classifies the probes from a readback requested in frame `requested`: geometry within reach
   * by either the nearest hit of the rays or the distance to the static field. Only probes both
   * updated and relocated since they started waiting (entering the window, or the field changing
   * around them) and by that frame, so that both values are of this place and this field.
   * @internal
   */
  private classify(requested: number) {
    const hits = this._hitsRead;
    const reach = this.reach();
    for (const level of this._levels) {
      for (let i = 0; i < level.count; i++) {
        const after = level.classifyAfter[i];
        const updated = level.lastSelected[i];
        const relocated = level.lastRelocated[i];
        if (updated >= after && updated <= requested && relocated >= after && relocated <= requested) {
          const k = (level.tileBase + i) * 2;
          level.near[i] = Math.min(hits[k], hits[k + 1]) < reach ? 1 : 0;
        }
      }
    }
  }
  /** @internal */
  private randomRotation() {
    // Uniform random unit quaternion (Shoemake)
    const u1 = this._prng.get();
    const u2 = this._prng.get() * 2 * Math.PI;
    const u3 = this._prng.get() * 2 * Math.PI;
    const a = Math.sqrt(1 - u1);
    const b = Math.sqrt(u1);
    this._rotation.setXYZW(a * Math.sin(u2), a * Math.cos(u2), b * Math.sin(u3), b * Math.cos(u3));
  }
  /**
   * Lays out this update's rays, see {@link GUIDE_RES}: one workgroup per selected probe, one
   * thread per cell of its luminance map. The rays past one per cell are handed out a split at a
   * time to the cell whose luminance² / rays² is largest (a parallel max per step). Writes each
   * ray's direction and code to the ray direction map, which the trace and the blend read; without
   * guiding (off, or fewer rays than cells) the rotated spherical Fibonacci set of before, code
   * {@link RAY_CODE_UNIFORM}. A probe starting over has no map yet and spreads its splits evenly.
   * @internal
   */
  private runGuide(selected: number) {
    const device = getDevice();
    const guided = this._options.rayGuiding && this._rays >= GUIDE_MIN_RAYS;
    const steps = guided ? Math.min(GUIDE_MAX_STEPS, Math.floor((this._rays - GUIDE_CELLS) / 3)) : 0;
    // The same sub-cell jitter for every probe of the update, as the rotation is shared
    this._guideInfo.setXYZW(guided ? 1 : 0, this._prng.get(), this._prng.get(), steps);
    if (!this._guideProgram) {
      this._guideProgram = buildSDFProgram({
        label: 'ProbeGuide',
        workgroupSize: [GUIDE_CELLS, 1, 1],
        compute(pb) {
          this[PROBE_DATA] = pb.vec4[0]().storageBufferReadonly(0);
          this.selected = pb.uint[0]().storageBufferReadonly(0);
          this.guide = pb.float[0]().storageBufferReadonly(0);
          this.rotation = pb.vec4().uniform(0);
          // (rays per probe, probes selected, frame, hysteresis)
          this.rayInfo = pb.vec4().uniform(0);
          // (guided layout on, jitter u, jitter v, refinement steps)
          this.guideInfo = pb.vec4().uniform(0);
          this.rayDirs = pb.texStorage2D.rgba32float().storage(0);
          this.cellLum = pb.float[GUIDE_CELLS]().workgroup();
          // Splits of each cell: 4^splits rays
          this.cellSplits = pb.int[GUIDE_CELLS]().workgroup();
          // First extra slot of each cell's rays past its own, counted from GUIDE_CELLS
          this.cellExtra = pb.int[GUIDE_CELLS]().workgroup();
          this.maxScore = pb.float[GUIDE_CELLS]().workgroup();
          this.maxCell = pb.int[GUIDE_CELLS]().workgroup();
          // (rays left to hand out, extra rays handed out)
          this.pool = pb.int[2]().workgroup();
          pb.main(function () {
            this.$l.slot = this.$builtins.workGroupId.x;
            this.$l.cell = pb.int(this.$builtins.localInvocationId.x);
            this.$l.rayCount = pb.int(this.rayInfo.x);
            this.$if(pb.equal(this.guideInfo.x, 0), function () {
              // Uniform layout, each thread every GUIDE_CELLS-th ray
              this.$for(pb.int('i'), 0, MAX_RAY_ROUNDS, function () {
                this.$l.r = pb.add(this.cell, pb.mul(this.i, GUIDE_CELLS));
                this.$if(pb.greaterThanEqual(this.r, this.rayCount), function () {
                  this.$break();
                });
                pb.textureStore(
                  this.rayDirs,
                  pb.uvec2(pb.uint(this.r), this.slot),
                  pb.vec4(
                    quatRotate(
                      this,
                      this.rotation,
                      sphericalFibonacci(this, pb.float(this.r), this.rayInfo.x)
                    ),
                    RAY_CODE_UNIFORM
                  )
                );
              });
              this.$return();
            });
            this.$l.sel = this.selected.at(this.slot);
            this.$l.index = pb.int(pb.compAnd(this.sel, pb.uint(SELECT_INDEX_MASK)));
            this.$l.fresh = pb.or(
              pb.greaterThan(pb.compAnd(this.sel, pb.uint(SELECT_FIRST_BIT)), pb.uint(0)),
              pb.lessThan(this[PROBE_DATA].at(this.index).w, 0.5)
            );
            // A probe starting over ranks every cell the same; a floor keeps a dark map's ties by cell
            this.cellLum.setAt(
              this.cell,
              this.$choice(
                this.fresh,
                pb.float(1),
                pb.max(this.guide.at(pb.add(pb.mul(this.index, GUIDE_CELLS), this.cell)), 1e-6)
              )
            );
            this.cellSplits.setAt(this.cell, 0);
            this.$if(pb.equal(this.cell, 0), function () {
              this.pool.setAt(0, pb.sub(this.rayCount, GUIDE_CELLS));
            });
            pb.workgroupBarrier();
            this.$for(pb.int('splitStep'), 0, GUIDE_MAX_STEPS, function () {
              this.$if(pb.greaterThanEqual(this.splitStep, pb.int(this.guideInfo.w)), function () {
                this.$break();
              });
              // Error cut by splitting this cell once more, per ray it takes
              this.$l.splits = this.cellSplits.at(this.cell);
              this.$l.rays = pb.sal(pb.int(1), pb.uint(pb.mul(this.splits, 2)));
              this.$l.lum = this.cellLum.at(this.cell);
              this.maxScore.setAt(
                this.cell,
                this.$choice(
                  pb.and(
                    pb.lessThan(this.splits, GUIDE_MAX_SPLITS),
                    pb.lessThanEqual(pb.mul(this.rays, 3), this.pool.at(0))
                  ),
                  pb.div(pb.mul(this.lum, this.lum), pb.float(pb.mul(this.rays, this.rays))),
                  pb.float(-1)
                )
              );
              this.maxCell.setAt(this.cell, this.cell);
              pb.workgroupBarrier();
              for (let half = GUIDE_CELLS >> 1; half >= 1; half >>= 1) {
                this.$if(pb.lessThan(this.cell, half), function () {
                  this.$l.otherCell = pb.add(this.cell, half);
                  this.$if(
                    pb.greaterThan(this.maxScore.at(this.otherCell), this.maxScore.at(this.cell)),
                    function () {
                      this.maxScore.setAt(this.cell, this.maxScore.at(this.otherCell));
                      this.maxCell.setAt(this.cell, this.maxCell.at(this.otherCell));
                    }
                  );
                });
                pb.workgroupBarrier();
              }
              this.$if(pb.and(pb.equal(this.cell, 0), pb.greaterThan(this.maxScore.at(0), 0)), function () {
                this.$l.best = this.maxCell.at(0);
                this.$l.bestSplits = this.cellSplits.at(this.best);
                this.pool.setAt(
                  0,
                  pb.sub(this.pool.at(0), pb.mul(pb.sal(pb.int(1), pb.uint(pb.mul(this.bestSplits, 2))), 3))
                );
                this.cellSplits.setAt(this.best, pb.add(this.bestSplits, 1));
              });
              pb.workgroupBarrier();
            });
            // Extra slots by cell, in cell order
            this.$if(pb.equal(this.cell, 0), function () {
              this.$l.acc = pb.int(0);
              this.$for(pb.int('c'), 0, GUIDE_CELLS, function () {
                this.cellExtra.setAt(this.c, this.acc);
                this.acc = pb.add(
                  this.acc,
                  pb.sub(pb.sal(pb.int(1), pb.uint(pb.mul(this.cellSplits.at(this.c), 2))), 1)
                );
              });
              this.pool.setAt(1, this.acc);
            });
            pb.workgroupBarrier();
            this.$l.ownSplits = this.cellSplits.at(this.cell);
            this.$l.side = pb.sal(pb.int(1), pb.uint(this.ownSplits));
            this.$l.ownRays = pb.mul(this.side, this.side);
            this.$l.code = pb.float(pb.add(pb.mul(this.cell, GUIDE_CODE_CELL), this.ownRays));
            this.$l.cellXY = pb.vec2(
              pb.float(pb.mod(this.cell, GUIDE_RES)),
              pb.float(pb.div(this.cell, GUIDE_RES))
            );
            this.$l.jitter = this.guideInfo.yz;
            this.$for(pb.int('k'), 0, GUIDE_CELLS, function () {
              this.$if(pb.greaterThanEqual(this.k, this.ownRays), function () {
                this.$break();
              });
              // The cell's own slot first, then its extra slots
              this.$l.ray = this.$choice(
                pb.equal(this.k, 0),
                this.cell,
                pb.add(GUIDE_CELLS - 1, this.cellExtra.at(this.cell), this.k)
              );
              this.$l.subCell = pb.add(
                pb.mul(this.cellXY, pb.float(this.side)),
                pb.vec2(pb.float(pb.mod(this.k, this.side)), pb.float(pb.div(this.k, this.side)))
              );
              pb.textureStore(
                this.rayDirs,
                pb.uvec2(pb.uint(this.ray), this.slot),
                pb.vec4(
                  equalAreaDirection(
                    this,
                    pb.div(pb.add(this.subCell, this.jitter), pb.mul(pb.float(this.side), GUIDE_RES))
                  ),
                  this.code
                )
              );
            });
            // Slots past the handed out rays stay unused
            this.$l.firstUnused = pb.add(GUIDE_CELLS, this.pool.at(1), this.cell);
            this.$for(pb.int('i'), 0, MAX_RAY_ROUNDS, function () {
              this.$l.u = pb.add(this.firstUnused, pb.mul(this.i, GUIDE_CELLS));
              this.$if(pb.greaterThanEqual(this.u, this.rayCount), function () {
                this.$break();
              });
              pb.textureStore(
                this.rayDirs,
                pb.uvec2(pb.uint(this.u), this.slot),
                pb.vec4(0, 0, 1, RAY_CODE_UNUSED)
              );
            });
          });
        }
      })!;
      this._guideBindGroup = device.createBindGroup(this._guideProgram.bindGroupLayouts[0]);
    }
    const bg = this._guideBindGroup!;
    bg.setBuffer(PROBE_DATA, this._data!);
    bg.setBuffer('selected', this._selected!);
    bg.setBuffer('guide', this._guide!);
    bg.setValue('rotation', this._rotation);
    bg.setValue('rayInfo', new Vector4(this._rays, this._budget, this._frame, this._options.hysteresis));
    bg.setValue('guideInfo', this._guideInfo);
    bg.setTexture('rayDirs', this._rayDirs!);
    device.setProgram(this._guideProgram);
    device.setBindGroup(0, bg);
    device.compute(selected, 1, 1);
  }
  /** @internal */
  private updateParams() {
    const o = this._options;
    const p = this._params;
    p.set([this._levels.length, this._tileCols, IRRADIANCE_TEXELS, VISIBILITY_TEXELS], 0);
    p.set(
      [this._irradiance!.width, this._irradiance!.height, this._visibility!.width, this._visibility!.height],
      4
    );
    p.set([o.intensity * this._exposureScale, o.normalBias, o.viewBias, o.maxRayDistance], 8);
    p.set([this._anchor.x, this._anchor.y, this._anchor.z, 0], 12);
    this._levels.forEach((level, l) => {
      const origin = level.origin ?? [0, 0, 0];
      p.set([origin[0], origin[1], origin[2], level.spacing], 16 + l * 8);
      p.set([level.grid[0], level.grid[1], level.grid[2], level.tileBase], 20 + l * 8);
    });
  }
  /** @internal */
  private bindCommon(bg: BindGroup, global: NonNullable<SceneSDF['global']>) {
    global.applyBindGroup(bg);
    bg.setBuffer(PROBE_DATA, this._data!);
    bg.setValue(PROBE_PARAMS, this._params);
    bg.setBuffer('selected', this._selected!);
    bg.setValue('rotation', this._rotation);
    bg.setValue('rayInfo', new Vector4(this._rays, this._budget, this._frame, this._options.hysteresis));
  }
  /** @internal */
  private scratchBuffer(name: string, bytes: number) {
    let buffer = this._scratch.get(name);
    if (!buffer || buffer.byteLength < bytes) {
      buffer?.dispose();
      buffer = getDevice().createBuffer(Math.max(16, bytes), { usage: 'uniform', storage: true })!;
      this._scratch.set(name, buffer);
    }
    return buffer;
  }
  /**
   * Pushes selected probes out of nearby geometry along the SDF gradient, never through a
   * surface, and eases those clear of it back toward their grid points; from the grid point on
   * entering the window, see {@link RELOCATE_FROM_GRID}, from where they are every few frames after.
   * @internal
   */
  private runRelocate(global: NonNullable<SceneSDF['global']>, selected: number) {
    const device = getDevice();
    const levels = global.levels;
    if (!this._relocateProgram) {
      this._relocateProgram = buildSDFProgram({
        label: 'ProbeRelocate',
        workgroupSize: [64, 1, 1],
        compute(pb) {
          declareGlobalSDFUniforms(this, 0, levels);
          declareDynamicSDFUniforms(this, 0);
          this[PROBE_DATA] = pb.vec4[0]().storageBuffer(0);
          this[PROBE_PARAMS] = pb.vec4[PROBE_PARAM_VEC4S]().uniform(0);
          this.selected = pb.uint[0]().storageBufferReadonly(0);
          this.rotation = pb.vec4().uniform(0);
          // (rays per probe, probes selected, frame, hysteresis)
          this.rayInfo = pb.vec4().uniform(0);
          this.relocate = pb.uint[0]().storageBufferReadonly(0);
          this.hits = pb.vec2[0]().storageBuffer(0);
          pb.main(function () {
            this.$l.slot = this.$builtins.globalInvocationId.x;
            this.$if(pb.greaterThanEqual(this.slot, pb.uint(this.rayInfo.y)), function () {
              this.$return();
            });
            this.$if(pb.equal(this.relocate.at(this.slot), 0), function () {
              this.$return();
            });
            this.$l.sel = this.selected.at(this.slot);
            this.$l.index = pb.int(pb.compAnd(this.sel, pb.uint(SELECT_INDEX_MASK)));
            this.$l.level = pb.int(pb.compAnd(pb.sar(this.sel, SELECT_LEVEL_SHIFT), pb.uint(0x7f)));
            this.$l.texel = probeTexelFromIndex(this, this.level, this.index);
            this.$l.world = probeWorldFromTexel(this, this.level, this.texel);
            this.$l.data = this[PROBE_DATA].at(this.index);
            this.$l.spacing = probeLevelOrigin(this, this.level).w;
            this.$l.grid = pb.mul(pb.vec3(this.world), this.spacing);
            // Keep at least this far from surfaces, moving at most this far from the grid point
            this.$l.keep = pb.mul(this.spacing, 0.3);
            this.$l.limit = pb.mul(this.spacing, 0.45);
            // Central differences at least a finest field voxel apart, so sub-voxel walls give a gradient
            this.$l.h = pb.max(pb.mul(this.spacing, 0.05), this[GLOBAL_SDF_LEVELS].at(0).w);
            // Crossing check every quarter voxel: thin walls dip only slightly below their face distance
            this.$l.probeStep = pb.mul(this[GLOBAL_SDF_LEVELS].at(0).w, 0.25);
            // From where the probe is, so it keeps to its side of a wall while the field it is placed by,
            // whose resolution follows the camera, changes under it (Majercik et al. 2021, §5); from
            // the grid point when it enters the window or the field changed or settled around it
            this.$l.pos = this.$choice(
              pb.equal(this.relocate.at(this.slot), 2),
              this.grid,
              pb.add(this.grid, this.data.xyz)
            );
            // Clear of surfaces, it eases back toward the grid point by at most its clearance beyond
            // `keep`, which reaches no surface, so none drifts away for good
            this.$l.clearance = sampleSceneSDF(this, this.pos, levels);
            this.$l.toGrid = pb.sub(this.grid, this.pos);
            this.$l.away = pb.length(this.toGrid);
            this.$if(
              pb.and(pb.greaterThan(this.clearance, this.keep), pb.greaterThan(this.away, 1e-4)),
              function () {
                this.pos = pb.add(
                  this.pos,
                  pb.mul(this.toGrid, pb.div(pb.min(pb.sub(this.clearance, this.keep), this.away), this.away))
                );
              }
            );
            this.$for(pb.int('iter'), 0, 3, function () {
              this.$l.d = sampleSceneSDF(this, this.pos, levels);
              this.$if(pb.greaterThanEqual(this.d, this.keep), function () {
                this.$break();
              });
              this.$l.g = pb.vec3(
                pb.sub(
                  sampleSceneSDF(this, pb.add(this.pos, pb.vec3(this.h, 0, 0)), levels),
                  sampleSceneSDF(this, pb.sub(this.pos, pb.vec3(this.h, 0, 0)), levels)
                ),
                pb.sub(
                  sampleSceneSDF(this, pb.add(this.pos, pb.vec3(0, this.h, 0)), levels),
                  sampleSceneSDF(this, pb.sub(this.pos, pb.vec3(0, this.h, 0)), levels)
                ),
                pb.sub(
                  sampleSceneSDF(this, pb.add(this.pos, pb.vec3(0, 0, this.h)), levels),
                  sampleSceneSDF(this, pb.sub(this.pos, pb.vec3(0, 0, this.h)), levels)
                )
              );
              this.$l.n = pb.div(this.g, pb.max(pb.length(this.g), 1e-6));
              this.$l.next = pb.sub(pb.add(this.pos, pb.mul(this.n, pb.sub(this.keep, this.d))), this.grid);
              this.$l.len = pb.length(this.next);
              this.$if(pb.greaterThan(this.len, this.limit), function () {
                this.next = pb.mul(this.next, pb.div(this.limit, this.len));
              });
              this.next = pb.add(this.grid, this.next);
              // A distance dip along the move means it passes through geometry: stop here
              this.$l.moveLen = pb.length(pb.sub(this.next, this.pos));
              this.$l.samples = pb.int(pb.min(pb.ceil(pb.div(this.moveLen, this.probeStep)), 64));
              this.$l.through = false;
              this.$for(pb.int('k'), 1, this.samples, function () {
                this.$l.q = pb.mix(this.pos, this.next, pb.div(pb.float(this.k), pb.float(this.samples)));
                this.$if(
                  pb.lessThan(sampleSceneSDF(this, this.q, levels), pb.sub(this.d, this.probeStep)),
                  function () {
                    this.through = true;
                    this.$break();
                  }
                );
              });
              this.$if(this.through, function () {
                this.$break();
              });
              this.pos = this.next;
            });
            this.$l.offset = pb.sub(this.pos, this.grid);
            // Classification (Majercik et al. 2021, §5): a probe inside geometry is
            // inactive; one out again starts over. Static field only, so dynamic instances turn none off
            this.$l.probeState = this.data.w;
            // A probe moved to the other side of a surface starts over too, its history holding the
            // light of the side it left: a coarser field level, the camera having moved off, can push
            // one placed in a wall's corner out of the other side. Same dip test as the move's
            this.$if(probeActive(this, this.data), function () {
              this.$l.prev = pb.add(this.grid, this.data.xyz);
              this.$l.shift = pb.length(pb.sub(this.pos, this.prev));
              this.$if(pb.greaterThan(this.shift, this.probeStep), function () {
                this.$l.dipBelow = pb.sub(
                  pb.min(sampleGlobalSDF(this, this.prev, levels), sampleGlobalSDF(this, this.pos, levels)),
                  this.probeStep
                );
                this.$l.shiftSamples = pb.int(pb.min(pb.ceil(pb.div(this.shift, this.probeStep)), 64));
                this.$for(pb.int('j'), 1, this.shiftSamples, function () {
                  this.$l.sq = pb.mix(
                    this.prev,
                    this.pos,
                    pb.div(pb.float(this.j), pb.float(this.shiftSamples))
                  );
                  this.$if(pb.lessThan(sampleGlobalSDF(this, this.sq, levels), this.dipBelow), function () {
                    this.probeState = pb.float(0);
                    this.$break();
                  });
                });
              });
            });
            this.$l.fieldDist = sampleGlobalSDF(this, this.pos, levels);
            this.$if(pb.lessThan(this.fieldDist, 0), function () {
              this.probeState = pb.float(PROBE_STATE_INACTIVE);
            }).$elseif(pb.greaterThan(this.probeState, PROBE_STATE_INACTIVE - 0.5), function () {
              this.probeState = pb.float(0);
            });
            this[PROBE_DATA].setAt(this.index, pb.vec4(this.offset, this.probeState));
            // Distance to the static field in spacings for ProbeVolume.classify. A read saturated
            // at the band of the coarsest level only bounds it from below, so says nothing
            this.$l.fieldBound = pb.mul(
              this[GLOBAL_SDF_PARAMS].z,
              this[GLOBAL_SDF_LEVELS].at(levels - 1).w,
              0.99
            );
            this.$l.prevHits = this.hits.at(this.index);
            this.hits.setAt(
              this.index,
              pb.vec2(
                this.prevHits.x,
                this.$choice(
                  pb.and(
                    pb.greaterThanEqual(this.fieldDist, 0),
                    pb.lessThan(this.fieldDist, this.fieldBound)
                  ),
                  pb.div(this.fieldDist, this.spacing),
                  pb.float(PROBE_FAR)
                )
              )
            );
          });
        }
      });
      this._relocateBindGroup = device.createBindGroup(this._relocateProgram.bindGroupLayouts[0]);
    }
    // Which selected probes relocate this frame: 1 from where they are, 2 from their grid point
    const flags = new Uint32Array(new ArrayBuffer(this._budget * 4));
    for (let i = 0; i < selected; i++) {
      const sel = this._selection[i];
      const level = this._levels[(sel >>> SELECT_LEVEL_SHIFT) & 0x7f];
      const index = (sel & SELECT_INDEX_MASK) - level.tileBase;
      const last = level.lastRelocated[index];
      if (this._frame - last >= RELOCATE_EVERY) {
        flags[i] = last <= RELOCATE_FROM_GRID ? 2 : 1;
        level.lastRelocated[index] = this._frame;
      }
    }
    const relocateBuffer = this.scratchBuffer('relocate', flags.byteLength);
    relocateBuffer.bufferSubData(0, flags);
    const bg = this._relocateBindGroup!;
    this.bindCommon(bg, global);
    bg.setBuffer('relocate', relocateBuffer);
    bg.setBuffer('hits', this._hits!);
    device.setProgram(this._relocateProgram);
    device.setBindGroup(0, bg);
    device.compute(Math.ceil(selected / 64), 1, 1);
  }
  /**
   * Seeds the irradiance of probes starting over by trilinearly blending the
   * eight surrounding active probes of the level above that see the probe's
   * position (Chebyshev test on their depth maps); the first update then
   * averages with it, see {@link PROBE_SEED_WEIGHT}. Without a seed, alpha is -1.
   * One workgroup per selected probe, written by selection slot.
   * @internal
   */
  private runSeed(selected: number) {
    const device = getDevice();
    if (!this._seedProgram) {
      this._seedProgram = buildSDFProgram({
        label: 'ProbeSeed',
        workgroupSize: [IRRADIANCE_TEXELS, IRRADIANCE_TEXELS, 1],
        compute(pb) {
          this[PROBE_DATA] = pb.vec4[0]().storageBufferReadonly(0);
          this[PROBE_PARAMS] = pb.vec4[PROBE_PARAM_VEC4S]().uniform(0);
          this.selected = pb.uint[0]().storageBufferReadonly(0);
          this.irradiance = pb.tex2D().sampleType('unfilterable-float').uniform(0);
          this.visibility = pb.tex2D().uniform(0);
          this.seedOut = pb.texStorage2D.rgba16float().storage(0);
          pb.main(function () {
            this.$l.slot = this.$builtins.workGroupId.x;
            this.$l.sel = this.selected.at(this.slot);
            this.$l.index = pb.int(pb.compAnd(this.sel, pb.uint(SELECT_INDEX_MASK)));
            this.$l.level = pb.int(pb.compAnd(pb.sar(this.sel, SELECT_LEVEL_SHIFT), pb.uint(0x7f)));
            this.$l.uv = pb.ivec2(this.$builtins.localInvocationId.xy);
            this.$l.data = this[PROBE_DATA].at(this.index);
            // Starting over as the blend tells it
            this.$l.first = pb.or(
              pb.greaterThan(pb.compAnd(this.sel, pb.uint(SELECT_FIRST_BIT)), pb.uint(0)),
              pb.lessThan(this.data.w, 0.5)
            );
            this.$l.parent = pb.add(this.level, 1);
            this.$l.sum = pb.vec4(0);
            this.$l.wsum = pb.float(0);
            this.$if(
              pb.and(this.first, pb.lessThan(this.parent, pb.int(this[PROBE_PARAMS].at(0).x))),
              function () {
                this.$l.texel = probeTexelFromIndex(this, this.level, this.index);
                this.$l.pos = probePosition(
                  this,
                  this.level,
                  probeWorldFromTexel(this, this.level, this.texel),
                  this.data
                );
                this.$l.lo = probeLevelOrigin(this, this.parent);
                this.$l.n3 = pb.vec3(probeLevelGrid(this, this.parent).xyz);
                // In probes of the level above, its grid points at integers
                this.$l.g = pb.sub(pb.div(this.pos, this.lo.w), this.lo.xyz);
                this.$if(
                  pb.and(
                    pb.all(pb.greaterThanEqual(this.g, pb.vec3(0))),
                    pb.all(pb.lessThanEqual(this.g, pb.sub(this.n3, pb.vec3(1))))
                  ),
                  function () {
                    this.$l.base = pb.clamp(pb.floor(this.g), pb.vec3(0), pb.sub(this.n3, pb.vec3(2)));
                    this.$l.alpha = pb.clamp(pb.sub(this.g, this.base), pb.vec3(0), pb.vec3(1));
                    for (let i = 0; i < 8; i++) {
                      const off = [i & 1, (i >> 1) & 1, (i >> 2) & 1];
                      this.$l[`pw${i}`] = pb.add(
                        pb.ivec3(this.lo.xyz),
                        pb.ivec3(this.base),
                        pb.ivec3(off[0], off[1], off[2])
                      );
                      this.$l[`pi${i}`] = probeTileIndex(
                        this,
                        this.parent,
                        probeTexelFromWorld(this, this.parent, this[`pw${i}`])
                      );
                      this.$l[`pd${i}`] = this[PROBE_DATA].at(this[`pi${i}`]);
                      this.$if(probeActive(this, this[`pd${i}`]), function () {
                        this.$l.tri = pb.mul(
                          off[0] ? this.alpha.x : pb.sub(1, this.alpha.x),
                          off[1] ? this.alpha.y : pb.sub(1, this.alpha.y),
                          off[2] ? this.alpha.z : pb.sub(1, this.alpha.z)
                        );
                        // Only a parent that sees the probe's position: Chebyshev visibility from its
                        // depth map toward the probe, as surfaces weight probes (DDGI) but without the
                        // floor, so the light of a parent past a wall does not leak into the seed
                        this.$l.pp = probePosition(this, this.parent, this[`pw${i}`], this[`pd${i}`]);
                        this.$l.toChild = pb.sub(this.pos, this.pp);
                        this.$l.dist = pb.length(this.toChild);
                        this.$l.vis = sampleProbeTile(
                          this,
                          this.visibility,
                          this[`pi${i}`],
                          this[PROBE_PARAMS].at(0).w,
                          this[PROBE_PARAMS].at(1).zw,
                          pb.div(this.toChild, pb.max(this.dist, 1e-6))
                        );
                        this.$if(pb.greaterThan(this.dist, this.vis.x), function () {
                          this.$l.variance = pb.abs(pb.sub(pb.mul(this.vis.x, this.vis.x), this.vis.y));
                          this.$l.dd = pb.sub(this.dist, this.vis.x);
                          this.$l.cheb = pb.div(
                            this.variance,
                            pb.add(this.variance, pb.mul(this.dd, this.dd))
                          );
                          this.tri = pb.mul(this.tri, this.cheb, this.cheb, this.cheb);
                        });
                        this.sum = pb.add(
                          this.sum,
                          pb.mul(
                            pb.textureLoad(
                              this.irradiance,
                              pb.add(
                                probeTileOrigin(this, this[`pi${i}`], pb.float(IRRADIANCE_TEXELS)),
                                this.uv
                              ),
                              0
                            ),
                            this.tri
                          )
                        );
                        this.wsum = pb.add(this.wsum, this.tri);
                      });
                    }
                  }
                );
              }
            );
            pb.textureStore(
              this.seedOut,
              pb.uvec2(pb.add(stagingOrigin(this, this.slot, IRRADIANCE_TEXELS), this.uv)),
              this.$choice(
                pb.greaterThan(this.wsum, 1e-4),
                pb.div(this.sum, pb.max(this.wsum, 1e-4)),
                pb.vec4(0, 0, 0, -1)
              )
            );
          });
        }
      })!;
      this._seedBindGroup = device.createBindGroup(this._seedProgram.bindGroupLayouts[0]);
    }
    const bg = this._seedBindGroup!;
    bg.setBuffer(PROBE_DATA, this._data!);
    bg.setValue(PROBE_PARAMS, this._params);
    bg.setBuffer('selected', this._selected!);
    bg.setTexture('irradiance', this._irradiance!, fetchSampler('clamp_nearest_nomip'));
    bg.setTexture('visibility', this._visibility!, fetchSampler('clamp_linear_nomip'));
    bg.setTexture('seedOut', this._irradianceSeed!);
    device.setProgram(this._seedProgram);
    device.setBindGroup(0, bg);
    device.compute(selected, 1, 1);
  }
  /**
   * Traces the rays of the selected probes: one fragment per ray, the hit's
   * voxel radiance or the sky, and the hit distance (negative when the ray
   * started inside geometry, {@link SKY_ESCAPE_DISTANCE} when it escaped to
   * the sky), into the ray texture.
   * @internal
   */
  private runTrace(
    global: NonNullable<SceneSDF['global']>,
    voxels: VoxelScene,
    camera: Camera,
    selected: number
  ) {
    const device = getDevice();
    const scene = this._scene;
    const envLight = scene.env.light.envLight;
    // Voxel radiance and sky bake share the cache exposure; the sky takes the strength alone
    const envStrength = scene.env.light.strength ?? 0;
    // No sky without an environment light (its stand-in carries only the probes)
    const skyMode =
      scene.env.light.type === 'none'
        ? 'none'
        : envLight.hasRadiance()
          ? 'radiance'
          : envLight.hasIrradiance()
            ? 'irradiance'
            : 'none';
    const envVariant =
      skyMode !== 'none'
        ? `${envLight.getType()}:${
            (envLight as unknown as { irradianceSHFB?: unknown }).irradianceSHFB
              ? 'fb'
              : (envLight as unknown as { irradianceSH?: unknown }).irradianceSH
                ? 'buf'
                : ''
          }`
        : '';
    const key = `${global.levels}:${skyMode}:${envVariant}`;
    if (!this._traceProgram || this._traceKey !== key) {
      this._traceBindGroup?.dispose();
      this._traceProgram?.dispose();
      const levels = global.levels;
      this._traceProgram = buildSDFProgram({
        label: 'ProbeTrace',
        vertex(pb) {
          this.$inputs.pos = pb.vec2().attrib('position');
          pb.main(function () {
            this.$builtins.position = pb.vec4(this.$inputs.pos, 0, 1);
          });
        },
        fragment(pb) {
          this.$outputs.color = pb.vec4();
          declareGlobalSDFUniforms(this, 0, levels);
          declareDynamicSDFUniforms(this, 0);
          declareVoxelSceneUniforms(this, 0);
          this[PROBE_DATA] = pb.vec4[0]().storageBufferReadonly(0);
          this[PROBE_PARAMS] = pb.vec4[PROBE_PARAM_VEC4S]().uniform(0);
          this.selected = pb.uint[0]().storageBufferReadonly(0);
          this.rotation = pb.vec4().uniform(0);
          this.rayInfo = pb.vec4().uniform(0);
          // (environment strength, 0, 0, 0)
          this.skyInfo = pb.vec4().uniform(0);
          // Laid out by runGuide
          this.rayDirs = pb.tex2D().sampleType('unfilterable-float').uniform(0);
          if (skyMode !== 'none') {
            envLight.initShaderBindings(pb);
          }
          pb.main(function () {
            this.$l.fc = pb.ivec2(pb.floor(this.$builtins.fragCoord.xy));
            this.$l.slot = pb.uint(this.fc.y);
            this.$l.sel = this.selected.at(this.slot);
            this.$l.index = pb.int(pb.compAnd(this.sel, pb.uint(SELECT_INDEX_MASK)));
            this.$l.level = pb.int(pb.compAnd(pb.sar(this.sel, SELECT_LEVEL_SHIFT), pb.uint(0x7f)));
            this.$l.texel = probeTexelFromIndex(this, this.level, this.index);
            this.$l.world = probeWorldFromTexel(this, this.level, this.texel);
            this.$l.data = this[PROBE_DATA].at(this.index);
            this.$l.pos = probePosition(this, this.level, this.world, this.data);
            this.$l.dir = pb.normalize(pb.textureLoad(this.rayDirs, this.fc, 0).xyz);
            // Coarser levels look proportionally farther
            this.$l.spacing = probeLevelOrigin(this, this.level).w;
            this.$l.maxDist = pb.mul(
              this[PROBE_PARAMS].at(2).w,
              pb.div(this.spacing, probeLevelOrigin(this, 0).w)
            );
            // Past the visibility range, start at the field level matching the probe level;
            // within it read every level, since coarse
            // levels close thin gaps and would shut probes in
            this.$l.fieldScale = pb.div(this[GLOBAL_SDF_LEVELS].at(0).w, probeLevelOrigin(this, 0).w);
            this.$l.farLevel = pb.int(0);
            for (let i = 1; i < levels; i++) {
              this.$if(
                pb.lessThanEqual(
                  this[GLOBAL_SDF_LEVELS].at(i).w,
                  pb.mul(this.spacing, this.fieldScale, 1.01)
                ),
                function () {
                  this.farLevel = pb.int(i);
                }
              );
            }
            this.$l.fineRange = pb.mul(this.spacing, VISIBILITY_RANGE);
            this.$l.radiance = pb.vec3(0);
            this.$l.dist = this.maxDist;
            this.$l.d0 = sampleSceneSDF(this, this.pos, levels);
            this.$if(pb.lessThan(this.d0, 0), function () {
              // Started inside geometry: a backface hit at no distance
              this.dist = pb.float(-0.01);
            }).$else(function () {
              this.$l.t = pb.float(0);
              this.$l.hit = false;
              this.$l.prevD = pb.float(0);
              // Distance read at the hit
              this.$l.hitD = pb.float(0);
              // Voxel size of the level that answered at the hit, 0 for a dynamic instance
              this.$l.hitVoxel = pb.float(0);
              // Finest field level the step that hit could read
              this.$l.hitMin = pb.int(0);
              this.$for(pb.int('i'), 0, TRACE_STEPS, function () {
                this.$l.sp = pb.add(this.pos, pb.mul(this.dir, this.t));
                this.$l.stepMin = this.$choice(pb.lessThan(this.t, this.fineRange), pb.int(0), this.farLevel);
                this.$l.s = sampleSceneSDFHinted(this, this.sp, this.prevD, levels, this.stepMin);
                this.$l.d = this.s.x;
                this.prevD = this.d;
                this.$l.expand = sdfSurfaceExpand(this, this.sp, this.s, this.t, levels);
                this.$if(pb.lessThan(this.d, this.expand), function () {
                  // Swollen surface decides the hit so sub-voxel walls stop the ray
                  this.hitD = this.d;
                  this.hit = true;
                  this.hitVoxel = this.s.y;
                  this.hitMin = this.stepMin;
                  this.$break();
                });
                this.t = pb.add(this.t, pb.max(this.d, 0.02));
                this.$if(pb.greaterThan(this.t, this.maxDist), function () {
                  this.$break();
                });
              });
              this.$if(this.hit, function () {
                // Keep the distance to the unswollen surface, else concave corners read as hidden
                this.dist = sdfRefineHit(
                  this,
                  this.pos,
                  this.dir,
                  this.t,
                  this.hitD,
                  this.hitVoxel,
                  this.hitMin,
                  levels
                );
                this.$l.hp = pb.add(this.pos, pb.mul(this.dir, this.t));
                // Hit normal from the SDF gradient
                this.$l.hg = pb.vec3(0);
                this.$if(pb.greaterThan(this.hitVoxel, 0), function () {
                  // Central differences over half a voxel of the answering level
                  // (ComputeGlobalDistanceFieldNormal); level blends take the nearer level
                  this.$l.hl = this.hitMin;
                  for (let i = 1; i < levels; i++) {
                    this.$if(
                      pb.and(
                        pb.greaterThanEqual(pb.int(i), this.hitMin),
                        pb.greaterThan(this.hitVoxel, pb.mul(this[GLOBAL_SDF_LEVELS].at(i - 1).w, Math.SQRT2))
                      ),
                      function () {
                        this.hl = pb.int(i);
                      }
                    );
                  }
                  this.$l.he = pb.mul(this[GLOBAL_SDF_LEVELS].at(this.hl).w, 0.5);
                  this.hg = pb.vec3(
                    pb.sub(
                      sampleGlobalSDFLevel(this, pb.add(this.hp, pb.vec3(this.he, 0, 0)), this.hl, levels),
                      sampleGlobalSDFLevel(this, pb.sub(this.hp, pb.vec3(this.he, 0, 0)), this.hl, levels)
                    ),
                    pb.sub(
                      sampleGlobalSDFLevel(this, pb.add(this.hp, pb.vec3(0, this.he, 0)), this.hl, levels),
                      sampleGlobalSDFLevel(this, pb.sub(this.hp, pb.vec3(0, this.he, 0)), this.hl, levels)
                    ),
                    pb.sub(
                      sampleGlobalSDFLevel(this, pb.add(this.hp, pb.vec3(0, 0, this.he)), this.hl, levels),
                      sampleGlobalSDFLevel(this, pb.sub(this.hp, pb.vec3(0, 0, this.he)), this.hl, levels)
                    )
                  );
                }).$else(function () {
                  // Dynamic instance: forward differences of the merged field over the finest
                  // voxel, the hit and its three neighbours read from one call site
                  this.$l.he = this[GLOBAL_SDF_LEVELS].at(0).w;
                  this.$l.hd = pb.float(0);
                  this.$for(pb.int('k'), 0, 4, function () {
                    this.$l.axis = pb.vec3(
                      pb.float(pb.equal(this.k, 1)),
                      pb.float(pb.equal(this.k, 2)),
                      pb.float(pb.equal(this.k, 3))
                    );
                    this.$l.dk = sampleSceneSDF(this, pb.add(this.hp, pb.mul(this.axis, this.he)), levels);
                    this.$if(pb.equal(this.k, 0), function () {
                      this.hd = this.dk;
                    }).$else(function () {
                      this.hg = pb.add(this.hg, pb.mul(this.axis, pb.sub(this.dk, this.hd)));
                    });
                  });
                });
                this.$l.hn = this.$choice(
                  pb.greaterThan(pb.dot(this.hg, this.hg), 1e-12),
                  pb.normalize(this.hg),
                  pb.neg(this.dir)
                );
                this.radiance = sampleVoxelSceneRadiance(this, this.hp, this.hn, levels);
              }).$else(function () {
                this.dist = pb.float(SKY_ESCAPE_DISTANCE);
                if (skyMode === 'radiance') {
                  this.radiance = pb.mul(
                    envLight.getRadiance(this, this.dir, pb.float(0))!.rgb,
                    this.skyInfo.x
                  );
                } else if (skyMode === 'irradiance') {
                  this.radiance = pb.mul(envLight.getIrradiance(this, this.dir).rgb, this.skyInfo.x);
                }
              });
            });
            this.$outputs.color = pb.vec4(this.radiance, this.dist);
          });
        }
      });
      this._traceKey = key;
      this._traceBindGroup = device.createBindGroup(this._traceProgram.bindGroupLayouts[0]);
    }
    const bg = this._traceBindGroup!;
    this.bindCommon(bg, global);
    bg.setTexture(VOXEL_SCENE_ALBEDO, voxels.albedo, fetchSampler('clamp_nearest_nomip'));
    bg.setTexture(VOXEL_SCENE_EMISSIVE, voxels.emissive, fetchSampler('clamp_nearest_nomip'));
    bg.setTexture(VOXEL_SCENE_RADIANCE, voxels.radiance, fetchSampler('clamp_nearest_nomip'));
    bg.setTexture(VOXEL_SCENE_ANISO0, voxels.radianceAniso0, fetchSampler('clamp_nearest_nomip'));
    bg.setTexture(VOXEL_SCENE_ANISO1, voxels.radianceAniso1, fetchSampler('clamp_nearest_nomip'));
    bg.setValue('skyInfo', new Vector4(envStrength, 0, 0, 0));
    bg.setTexture('rayDirs', this._rayDirs!, fetchSampler('clamp_nearest_nomip'));
    if (skyMode !== 'none') {
      envLight.updateBindGroup(bg);
    }
    if (!this._renderStates) {
      this._renderStates = device.createRenderStateSet();
      this._renderStates.useDepthState().enableTest(false).enableWrite(false);
      this._renderStates.useRasterizerState().setCullMode('none');
    }
    device.pushDeviceStates();
    try {
      device.setFramebuffer(this._rayFramebuffer!);
      device.setViewport([0, 0, this._rays, selected]);
      device.setScissor([0, 0, this._rays, selected]);
      device.setProgram(this._traceProgram);
      device.setBindGroup(0, bg);
      drawFullscreenQuad(this._renderStates);
    } finally {
      device.popDeviceStates();
    }
  }
  /**
   * Integrates the traced rays into the selected probes' maps, one thread per
   * texel; border texels use the direction of the interior texel they mirror.
   * @internal
   */
  private runBlend(selected: number) {
    const device = getDevice();
    if (!this._blendIrrProgram) {
      this._blendIrrProgram = this.createBlendProgram(IRRADIANCE_TEXELS, false);
      this._blendIrrBindGroup = device.createBindGroup(this._blendIrrProgram.bindGroupLayouts[0]);
      this._blendVisProgram = this.createBlendProgram(VISIBILITY_TEXELS, true);
      this._blendVisBindGroup = device.createBindGroup(this._blendVisProgram.bindGroupLayouts[0]);
    }
    // Irradiance last: it marks probes updated, and both passes read the prior state
    const passes: [string, GPUProgram, BindGroup, Texture2D, Texture2D, Nullable<Texture2D>][] = [
      [
        'ProbeBlendVisibility',
        this._blendVisProgram!,
        this._blendVisBindGroup!,
        this._visibility!,
        this._visibilityNext!,
        null
      ],
      [
        'ProbeBlendIrradiance',
        this._blendIrrProgram,
        this._blendIrrBindGroup!,
        this._irradiance!,
        this._irradianceNext!,
        this._irradianceSeed!
      ]
    ];
    for (const [scope, program, bg, current, next, seed] of passes) {
      if (seed) {
        bg.setTexture('seedTex', seed, fetchSampler('clamp_nearest_nomip'));
        bg.setBuffer('hits', this._hits!);
        bg.setBuffer('guide', this._guide!);
        bg.setValue('guideInfo', this._guideInfo);
        bg.setBuffer(PROBE_FEEDBACK, this._feedback!);
        bg.setBuffer(PROBE_SH, this._sh!);
        // The floor of a change, summed over the six axes as the blend compares them
        const mode = this._scene.lightingMode;
        const floorLux = mode === 'physical' ? CHANGE_FLOOR_LUX : CHANGE_FLOOR_LUX / LEGACY_LUX_PER_INTENSITY;
        this._changeInfo.x = ((6 * floorLux) / Math.PI) * getGICacheExposure(mode);
        bg.setValue('changeInfo', this._changeInfo);
        bg.setBuffer('changeSlots', this._changeSlots!);
        bg.setBuffer('changeState', this._changeState!);
        bg.setBuffer(PROBE_READABLE, this._readable!);
      }
      bg.setTexture('rayDirs', this._rayDirs!, fetchSampler('clamp_nearest_nomip'));
      bg.setBuffer(PROBE_DATA, this._data!);
      bg.setValue(PROBE_PARAMS, this._params);
      bg.setBuffer('selected', this._selected!);
      bg.setValue('rotation', this._rotation);
      bg.setValue('rayInfo', new Vector4(this._rays, this._budget, this._frame, this._options.hysteresis));
      bg.setTexture('rays', this._rayTexture!, fetchSampler('clamp_nearest_nomip'));
      // Irradiance is also sampled bilinearly along the feedback axes
      bg.setTexture('current', current, fetchSampler(seed ? 'clamp_linear_nomip' : 'clamp_nearest_nomip'));
      bg.setTexture('next', next);
      RenderGraphExecutor.profileScope(scope, () => {
        device.setProgram(program);
        device.setBindGroup(0, bg);
        device.compute(selected, 1, 1);
      });
    }
  }
  /**
   * Sums the probes this frame's irradiance blend counted into the volume-wide change, which the
   * next frame's updates read; see {@link GLOBAL_CHANGE_LOW}. One workgroup.
   * @internal
   */
  private runChange(selected: number) {
    const device = getDevice();
    if (!this._changeProgram) {
      const rounds = Math.ceil(this._budget / CHANGE_REDUCE_THREADS);
      this._changeProgram = buildSDFProgram({
        label: 'ProbeChange',
        workgroupSize: [CHANGE_REDUCE_THREADS, 1, 1],
        compute(pb) {
          // (probes updated, 0, 0, 0)
          this.reduceInfo = pb.vec4().uniform(0);
          this.changeSlots = pb.vec2[0]().storageBufferReadonly(0);
          this.changeState = pb.vec4[0]().storageBuffer(0);
          // Per thread (fast sum, held sum, probes)
          this.partialSums = pb.vec3[CHANGE_REDUCE_THREADS]().workgroup();
          pb.main(function () {
            this.$l.thread = pb.int(this.$builtins.localInvocationId.x);
            this.$l.updated = pb.int(this.reduceInfo.x);
            this.$l.acc = pb.vec3(0);
            this.$for(pb.int('reduceRound'), 0, rounds, function () {
              this.$l.slotIndex = pb.add(this.thread, pb.mul(this.reduceRound, CHANGE_REDUCE_THREADS));
              this.$if(pb.lessThan(this.slotIndex, this.updated), function () {
                this.$l.pair = this.changeSlots.at(this.slotIndex);
                this.$if(pb.greaterThan(this.pair.y, 0), function () {
                  this.acc = pb.add(this.acc, pb.vec3(this.pair.x, this.pair.y, 1));
                });
              });
            });
            this.partialSums.setAt(this.thread, this.acc);
            pb.workgroupBarrier();
            for (let stride = CHANGE_REDUCE_THREADS >> 1; stride > 0; stride >>= 1) {
              this.$if(pb.lessThan(this.thread, stride), function () {
                this.partialSums.setAt(
                  this.thread,
                  pb.add(this.partialSums.at(this.thread), this.partialSums.at(pb.add(this.thread, stride)))
                );
              });
              pb.workgroupBarrier();
            }
            this.$if(pb.equal(this.thread, 0), function () {
              this.$l.sums = this.partialSums.at(0);
              this.$l.prev = this.changeState.at(0);
              // Too few probes to stand for the volume count as no change
              this.$l.change = this.$choice(
                pb.greaterThanEqual(this.sums.z, GLOBAL_CHANGE_MIN_PROBES),
                pb.log2(pb.div(pb.max(this.sums.x, 1e-20), pb.max(this.sums.y, 1e-20))),
                pb.float(0)
              );
              this.$l.smoothed = pb.mix(this.change, this.prev.x, GLOBAL_CHANGE_SMOOTHING);
              this.changeState.setAt(
                0,
                pb.vec4(
                  this.smoothed,
                  pb.smoothStep(GLOBAL_CHANGE_LOW, GLOBAL_CHANGE_HIGH, pb.abs(this.smoothed)),
                  this.change,
                  this.sums.z
                )
              );
            });
          });
        }
      })!;
      this._changeBindGroup = device.createBindGroup(this._changeProgram.bindGroupLayouts[0]);
    }
    const bg = this._changeBindGroup!;
    this._changeReduceInfo.x = selected;
    bg.setValue('reduceInfo', this._changeReduceInfo);
    bg.setBuffer('changeSlots', this._changeSlots!);
    bg.setBuffer('changeState', this._changeState!);
    device.setProgram(this._changeProgram);
    device.setBindGroup(0, bg);
    device.compute(1, 1, 1);
  }
  /**
   * Copies the staged tiles of {@link ProbeVolume.runBlend} into the maps, one
   * workgroup per updated probe, leaving other tiles untouched.
   * @internal
   */
  private runCommit(selected: number) {
    const device = getDevice();
    const twoChannel = this._visibilityFormat === 'rg16f';
    if (!this._commitProgram) {
      this._commitProgram = buildSDFProgram({
        label: 'ProbeCommit',
        workgroupSize: [VISIBILITY_TEXELS, VISIBILITY_TEXELS, 1],
        compute(pb) {
          this[PROBE_PARAMS] = pb.vec4[PROBE_PARAM_VEC4S]().uniform(0);
          this.selected = pb.uint[0]().storageBufferReadonly(0);
          this.stagedIrradiance = pb.tex2D().sampleType('unfilterable-float').uniform(0);
          this.stagedVisibility = pb.tex2D().sampleType('unfilterable-float').uniform(0);
          this.irradiance = pb.texStorage2D.rgba16float().storage(0);
          this.visibility = twoChannel
            ? pb.texStorage2D.rg16float().storage(0)
            : pb.texStorage2D.rgba16float().storage(0);
          pb.main(function () {
            this.$l.slot = this.$builtins.workGroupId.x;
            this.$l.index = pb.int(pb.compAnd(this.selected.at(this.slot), pb.uint(SELECT_INDEX_MASK)));
            this.$l.uv = pb.ivec2(this.$builtins.localInvocationId.xy);
            pb.textureStore(
              this.visibility,
              pb.uvec2(pb.add(probeTileOrigin(this, this.index, pb.float(VISIBILITY_TEXELS)), this.uv)),
              pb.textureLoad(
                this.stagedVisibility,
                pb.add(stagingOrigin(this, this.slot, VISIBILITY_TEXELS), this.uv),
                0
              )
            );
            this.$if(pb.all(pb.lessThan(this.uv, pb.ivec2(IRRADIANCE_TEXELS))), function () {
              pb.textureStore(
                this.irradiance,
                pb.uvec2(pb.add(probeTileOrigin(this, this.index, pb.float(IRRADIANCE_TEXELS)), this.uv)),
                pb.textureLoad(
                  this.stagedIrradiance,
                  pb.add(stagingOrigin(this, this.slot, IRRADIANCE_TEXELS), this.uv),
                  0
                )
              );
            });
          });
        }
      })!;
      this._commitBindGroup = device.createBindGroup(this._commitProgram.bindGroupLayouts[0]);
    }
    const bg = this._commitBindGroup!;
    bg.setValue(PROBE_PARAMS, this._params);
    bg.setBuffer('selected', this._selected!);
    bg.setTexture('stagedIrradiance', this._irradianceNext!, fetchSampler('clamp_nearest_nomip'));
    bg.setTexture('stagedVisibility', this._visibilityNext!, fetchSampler('clamp_nearest_nomip'));
    bg.setTexture('irradiance', this._irradiance!);
    bg.setTexture('visibility', this._visibility!);
    device.setProgram(this._commitProgram);
    device.setBindGroup(0, bg);
    device.compute(selected, 1, 1);
  }
  /** @internal */
  private createBlendProgram(texels: number, visibility: boolean) {
    const rays = this._rays;
    const twoChannel = this._visibilityFormat === 'rg16f';
    // One thread per interior texel, which also writes the border texels mirroring it: a border
    // texel summing the rays again would only repeat its interior texel's sums. Irradiance adds a
    // thread per feedback axis, summed as the texels are, and needs a thread per luminance cell
    const n = texels - 2;
    if (n % 2 !== 0) {
      throw new Error('createBlendProgram(): the interior of a tile must be an even number of texels');
    }
    const interior = n * n;
    const axes = PROBE_FEEDBACK_AXES.length;
    const threads = visibility ? interior : Math.max(interior + axes, GUIDE_CELLS);
    return buildSDFProgram({
      label: visibility ? 'ProbeBlendVisibility' : 'ProbeBlendIrradiance',
      workgroupSize: [threads, 1, 1],
      compute(pb) {
        this[PROBE_DATA] = pb.vec4[0]().storageBuffer(0);
        this[PROBE_PARAMS] = pb.vec4[PROBE_PARAM_VEC4S]().uniform(0);
        this.selected = pb.uint[0]().storageBufferReadonly(0);
        this.rotation = pb.vec4().uniform(0);
        this.rayInfo = pb.vec4().uniform(0);
        this.rays = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        // Direction and cell code of each ray, laid out by runGuide
        this.rayDirs = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        // Filterable for irradiance, which is also sampled bilinearly along the feedback axes
        this.current = visibility
          ? pb.tex2D().sampleType('unfilterable-float').uniform(0)
          : pb.tex2D().uniform(0);
        if (!visibility) {
          // Seeds of the probes starting over, by selection slot (runSeed)
          this.seedTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
          // (nearest ray hit, distance to the field) per probe, see ProbeVolume.classify
          this.hits = pb.vec2[0]().storageBuffer(0);
          // The luminance maps rays are steered by, and (guided layout on, ...) of runGuide
          this.guide = pb.float[0]().storageBuffer(0);
          this.guideInfo = pb.vec4().uniform(0);
          // The fast feedback irradiance, see FEEDBACK_MAX_UPDATES, and (floor of a change, ...)
          this[PROBE_FEEDBACK] = pb.vec4[0]().storageBuffer(0);
          this.changeInfo = pb.vec4().uniform(0);
          // The volume-wide change (see GLOBAL_CHANGE_LOW): what this update adds to it, by
          // selection slot, and what the last frame's updates measured; and which probes surfaces read
          this.changeSlots = pb.vec2[0]().storageBuffer(0);
          this.changeState = pb.vec4[0]().storageBufferReadonly(0);
          this[PROBE_READABLE] = pb.uint[0]().storageBufferReadonly(0);
          // Along each feedback axis: the new fast feedback irradiance and the irradiance held
          this.axisFast = pb.vec4[6]().workgroup();
          this.axisHeld = pb.vec4[6]().workgroup();
          // Per ray of the batch: (cell of the luminance map it adds to or -1, what it adds)
          this.batchCell = pb.vec2[BLEND_BATCH]().workgroup();
          // The nearest hit of the probe's rays, as PROBE_FAR_BITS minus its bits: a non-negative
          // float's bits order as the float does, and the zero the memory starts at is PROBE_FAR
          this.nearestInv = pb.atomic_uint().workgroup();
          // The probe's L1 spherical harmonics, written once its map is blended, and per interior
          // texel its new value and (direction, solid angle) they are summed from
          this[PROBE_SH] = pb.uvec4[0]().storageBuffer(0);
          this.shValue = pb.vec4[interior]().workgroup();
          this.shDir = pb.vec4[interior]().workgroup();
        }
        this.next =
          visibility && twoChannel
            ? pb.texStorage2D.rg16float().storage(0)
            : pb.texStorage2D.rgba16float().storage(0);
        // A batch of the probe's rays, read once per workgroup: (direction, weight) and what the
        // texels sum of the traced result, see the staging below; for visibility the hit distance
        // alone, a 32-bit read where a vec4 takes four passes over the shared memory
        this.batchDir = pb.vec4[BLEND_BATCH]().workgroup();
        this.batchRay = visibility ? pb.float[BLEND_BATCH]().workgroup() : pb.vec4[BLEND_BATCH]().workgroup();
        pb.main(function () {
          this.$l.slot = this.$builtins.workGroupId.x;
          this.$l.sel = this.selected.at(this.slot);
          this.$l.index = pb.int(pb.compAnd(this.sel, pb.uint(SELECT_INDEX_MASK)));
          this.$l.level = pb.int(pb.compAnd(pb.sar(this.sel, SELECT_LEVEL_SHIFT), pb.uint(0x7f)));
          // First update: new to its window, or state 0 (e.g. reactivated by relocation)
          this.$l.probeState = this[PROBE_DATA].at(this.index).w;
          this.$l.first = pb.or(
            pb.greaterThan(pb.compAnd(this.sel, pb.uint(SELECT_FIRST_BIT)), pb.uint(0)),
            pb.lessThan(this.probeState, 0.5)
          );
          const s = texels;
          this.$l.thread = pb.int(this.$builtins.localInvocationId.x);
          // The thread's interior texel, in tile coordinates. The interior is taken in two halves
          // of n / 2 columns, by rows within each, so that the threads running together cover a
          // compact patch of directions: fewer rays then fall within the visibility kernel of any
          // of them than across whole rows
          this.$l.isTexel = pb.lessThan(this.thread, interior);
          this.$l.texelTask = pb.min(this.thread, interior - 1);
          this.$l.texelHalf = pb.div(this.texelTask, (n / 2) * n);
          this.$l.texelRest = pb.sub(this.texelTask, pb.mul(this.texelHalf, (n / 2) * n));
          this.$l.tc = pb.ivec2(
            pb.add(pb.mul(this.texelHalf, n / 2), pb.mod(this.texelRest, n / 2), 1),
            pb.add(pb.div(this.texelRest, n / 2), 1)
          );
          this.$l.oct = pb.sub(pb.mul(pb.div(pb.sub(pb.vec2(this.tc), pb.vec2(0.5)), n), 2), pb.vec2(1));
          this.$l.dir = octDecode(this, this.oct);
          this.$l.sum = visibility ? pb.vec2(0) : pb.vec4(0);
          this.$l.wsum = pb.float(0);
          this.$l.maxDist = pb.mul(probeLevelOrigin(this, this.level).w, VISIBILITY_RANGE);
          if (!visibility) {
            // Every thread doubles as a cell of the probe's luminance map: each sums the
            // luminance of its cell's rays, weighted, which averages them
            this.$l.cellLum = pb.float(0);
            this.$l.threadCell = pb.float(this.thread);
            // The threads after the texels sum the irradiance along the feedback axes, weighted
            // as the texels' is
            this.$l.axis = pb.sub(this.thread, interior);
            this.$l.isAxis = pb.and(pb.greaterThanEqual(this.axis, 0), pb.lessThan(this.axis, axes));
            let axisDir = pb.vec3(...PROBE_FEEDBACK_AXES[axes - 1]);
            for (let a = axes - 2; a >= 0; a--) {
              axisDir = this.$choice(pb.equal(this.axis, a), pb.vec3(...PROBE_FEEDBACK_AXES[a]), axisDir);
            }
            this.dir = this.$choice(this.isAxis, axisDir, this.dir);
          }
          for (let b = 0; b < rays; b += BLEND_BATCH) {
            const count = Math.min(BLEND_BATCH, rays - b);
            // Each thread stages every (threads)-th ray of the batch
            this.$for(pb.int('stageRound'), 0, Math.ceil(count / threads), function () {
              this.$l.j = pb.add(this.thread, pb.mul(this.stageRound, threads));
              this.$if(pb.greaterThanEqual(this.j, count), function () {
                this.$break();
              });
              this.$l.r = pb.add(this.j, b);
              this.$l.ray = pb.textureLoad(this.rays, pb.ivec2(this.r, pb.int(this.slot)), 0);
              this.$l.rd = pb.textureLoad(this.rayDirs, pb.ivec2(this.r, pb.int(this.slot)), 0);
              // The ray's weight in the layout from its code, cell * GUIDE_CODE_CELL + rays of the
              // cell: a sub-cell ray weighs its share of the cell, an unused slot nothing
              this.$l.rayCell = pb.floor(pb.div(this.rd.w, GUIDE_CODE_CELL));
              this.$l.cellRays = pb.sub(this.rd.w, pb.mul(this.rayCell, GUIDE_CODE_CELL));
              this.$l.wk = this.$choice(
                pb.lessThan(this.rd.w, RAY_CODE_UNIFORM + 0.5),
                pb.float(1),
                this.$choice(
                  pb.lessThan(this.rd.w, RAY_CODE_UNUSED + 0.5),
                  pb.float(0),
                  pb.div(1, pb.max(this.cellRays, 1))
                )
              );
              if (visibility) {
                // The hit distance, a backface hit's shortened
                this.$l.hd = pb.abs(this.ray.a);
                this.$if(pb.lessThan(this.ray.a, 0), function () {
                  this.hd = pb.mul(this.hd, 0.2);
                });
                this.hd = pb.min(this.hd, this.maxDist);
                this.batchDir.setAt(this.j, pb.vec4(pb.normalize(this.rd.xyz), this.wk));
                this.batchRay.setAt(this.j, this.hd);
              } else {
                // A ray inside geometry brings nothing in: weight 0, and its result cleared so
                // that the weight cannot meet a stale non-finite value. The sky escape share in
                // alpha: sky visibility, as DDGI [Majercik19]
                this.$l.lit = pb.greaterThanEqual(this.ray.a, 0);
                this.$l.wLit = this.$choice(this.lit, this.wk, pb.float(0));
                this.batchDir.setAt(this.j, pb.vec4(pb.normalize(this.rd.xyz), this.wLit));
                this.batchRay.setAt(
                  this.j,
                  this.$choice(
                    pb.greaterThan(this.wLit, 0),
                    pb.vec4(
                      this.ray.rgb,
                      pb.float(pb.greaterThanEqual(this.ray.a, SKY_ESCAPE_DISTANCE * 0.5))
                    ),
                    pb.vec4(0)
                  )
                );
                this.batchCell.setAt(
                  this.j,
                  pb.vec2(
                    this.$choice(pb.greaterThanEqual(this.rd.w, 0), this.rayCell, pb.float(-1)),
                    this.$choice(
                      this.lit,
                      pb.mul(pb.dot(this.ray.rgb, pb.vec3(0.2126, 0.7152, 0.0722)), this.wk),
                      pb.float(0)
                    )
                  )
                );
                this.$if(pb.greaterThan(this.wk, 0), function () {
                  pb.atomicMax(
                    this.nearestInv,
                    pb.sub(pb.uint(PROBE_FAR_BITS), pb.floatBitsToUint(pb.min(pb.abs(this.ray.a), PROBE_FAR)))
                  );
                });
              }
            });
            pb.workgroupBarrier();
            // Bounded by the ray count of the uniforms rather than the constant one: a constant
            // bound lets the compiler unroll all of the batch's rays, and the unrolled loop, too
            // large for the instruction cache and holding more registers, runs slower than the
            // loop does (partly unrolled by hand, 2 to 16 rays an iteration, it is no faster)
            this.$l[`rayEnd${b}`] = pb.min(pb.sub(pb.int(this.rayInfo.x), b), count);
            this.$for(pb.int('k'), 0, this[`rayEnd${b}`], function () {
              // (direction, weight)
              this.$l.rd = this.batchDir.at(this.k);
              if (visibility) {
                // Sharpened (cos^50); below cos 0.8 the weight is under 2e-5, so skip
                this.$l.c = pb.dot(this.dir, this.rd.xyz);
                this.$if(pb.greaterThan(this.c, 0.8), function () {
                  // c^50 = c^32 c^16 c^2 by squaring: multiplies on the FMA pipe, where pow takes a
                  // log2 and an exp2 on the special function unit, a quarter its rate
                  this.$l.c2 = pb.mul(this.c, this.c);
                  this.$l.c4 = pb.mul(this.c2, this.c2);
                  this.$l.c8 = pb.mul(this.c4, this.c4);
                  this.$l.c16 = pb.mul(this.c8, this.c8);
                  this.$l.w = pb.mul(pb.mul(this.c16, this.c16), this.c16, this.c2, this.rd.w);
                  this.$l.hd = this.batchRay.at(this.k);
                  this.sum = pb.add(this.sum, pb.mul(pb.vec2(this.hd, pb.mul(this.hd, this.hd)), this.w));
                  this.wsum = pb.add(this.wsum, this.w);
                });
              } else {
                this.$l.ray = this.batchRay.at(this.k);
                this.$l.cw = pb.mul(pb.max(pb.dot(this.dir, this.rd.xyz), 0), this.rd.w);
                this.sum = pb.add(this.sum, pb.mul(this.ray, this.cw));
                this.wsum = pb.add(this.wsum, this.cw);
                this.$l.cell = this.batchCell.at(this.k);
                this.cellLum = pb.add(
                  this.cellLum,
                  this.$choice(pb.equal(this.cell.x, this.threadCell), this.cell.y, pb.float(0))
                );
              }
            });
            // The next batch overwrites the one still being read
            pb.workgroupBarrier();
          }
          if (!visibility) {
            // The fast feedback irradiance: this update's along each axis blended into the last
            // couple of updates' (see FEEDBACK_MAX_UPDATES); and the irradiance
            // the probe holds along the same axes, to tell a lighting change by
            this.$if(this.isAxis, function () {
              this.$l.fbIndex = pb.add(pb.mul(this.index, axes), this.axis);
              this.$l.fbOld = this[PROBE_FEEDBACK].at(this.fbIndex);
              this.$l.axisNew = this.$choice(
                pb.greaterThan(this.wsum, 1e-5),
                pb.div(this.sum.rgb, this.wsum),
                pb.vec3(0)
              );
              // A probe starting over, or whose feedback was never written, takes this update's
              this.$l.fbFirst = pb.or(this.first, pb.lessThan(this.fbOld.w, 0.5));
              this.$l.fbCount = this.$choice(
                this.fbFirst,
                pb.float(1),
                pb.min(pb.add(this.fbOld.w, 1), FEEDBACK_MAX_UPDATES)
              );
              this.$l.fbValue = this.$choice(
                this.fbFirst,
                this.axisNew,
                pb.mix(this.fbOld.rgb, this.axisNew, pb.div(1, pb.add(this.fbCount, 1)))
              );
              this[PROBE_FEEDBACK].setAt(this.fbIndex, pb.vec4(this.fbValue, this.fbCount));
              this.axisFast.setAt(this.axis, pb.vec4(this.fbValue, 0));
              this.axisHeld.setAt(
                this.axis,
                sampleProbeTile(
                  this,
                  this.current,
                  this.index,
                  pb.float(s),
                  this[PROBE_PARAMS].at(1).xy,
                  this.dir
                )
              );
            });
            pb.workgroupBarrier();
            // Every thread reaches the same verdict
            this.$l.fastSum = pb.vec3(0);
            this.$l.heldSum = pb.vec3(0);
            for (let a = 0; a < axes; a++) {
              this.fastSum = pb.add(this.fastSum, this.axisFast.at(a).rgb);
              this.heldSum = pb.add(this.heldSum, this.axisHeld.at(a).rgb);
            }
            this.$l.lumFast = pb.add(
              pb.dot(this.fastSum, pb.vec3(0.2126, 0.7152, 0.0722)),
              this.changeInfo.x
            );
            this.$l.lumHeld = pb.add(
              pb.dot(this.heldSum, pb.vec3(0.2126, 0.7152, 0.0722)),
              this.changeInfo.x
            );
            this.$l.changeRamp = this.$choice(
              this.first,
              pb.float(0),
              pb.smoothStep(
                CHANGE_THRESHOLD_STOPS,
                CHANGE_THRESHOLD_STOPS + CHANGE_RAMP_STOPS,
                pb.abs(pb.log2(pb.div(this.lumFast, this.lumHeld)))
              )
            );
          }
          this.$l.result = visibility
            ? pb.vec4(
                this.$choice(
                  pb.greaterThan(this.wsum, 1e-5),
                  pb.div(this.sum, this.wsum),
                  pb.vec2(this.maxDist, pb.mul(this.maxDist, this.maxDist))
                ),
                0,
                0
              )
            : this.$choice(pb.greaterThan(this.wsum, 1e-5), pb.div(this.sum, this.wsum), pb.vec4(0));
          this.$l.origin = probeTileOrigin(this, this.index, pb.float(s));
          this.$l.texel = pb.add(this.origin, this.tc);
          this.$l.old = pb.textureLoad(this.current, this.texel, 0);
          this.$l.h = this.$choice(this.first, pb.float(0), this.rayInfo.w);
          if (!visibility) {
            // Updates averaged so far: young probes count theirs, mature ones (state 1) are past it
            this.$l.young = pb.and(pb.greaterThan(this.probeState, 1.001), pb.lessThan(this.probeState, 1.5));
            this.$l.count = this.$choice(
              this.first,
              pb.float(0),
              this.$choice(
                this.young,
                pb.floor(pb.add(pb.mul(pb.sub(this.probeState, 1), PROBE_AGE_SCALE), 0.5)),
                pb.float(PROBE_AGE_MAX)
              )
            );
            // A probe starting over takes its seed, if any (alpha -1 = none), as a few updates' worth
            this.$if(this.first, function () {
              this.$l.seedValue = pb.textureLoad(
                this.seedTex,
                pb.add(stagingOrigin(this, this.slot, s), this.tc),
                0
              );
              this.$if(pb.greaterThanEqual(this.seedValue.a, 0), function () {
                this.old = this.seedValue;
                this.count = pb.float(PROBE_SEED_WEIGHT);
              });
            });
            this.h = pb.min(this.rayInfo.w, pb.div(this.count, pb.add(this.count, 1)));
            // A change of this probe's lighting (see CHANGE_THRESHOLD_STOPS) and one of the whole
            // volume's, as the last frame's updates measured it (see GLOBAL_CHANGE_LOW): this update
            // counts for more
            this.h = pb.min(
              this.h,
              pb.mix(
                this.rayInfo.w,
                pb.max(pb.sub(this.rayInfo.w, CHANGE_HYSTERESIS_DROP), 0),
                this.changeRamp
              )
            );
            this.h = pb.min(
              this.h,
              pb.mix(
                this.rayInfo.w,
                pb.min(this.rayInfo.w, GLOBAL_CHANGE_HYSTERESIS),
                this.changeState.at(0).y
              )
            );
          }
          this.$l.value = pb.mix(this.result, this.old, this.h);
          if (!visibility) {
            // The probe's L1 spherical harmonics of the new map (see PROBE_SH): the least squares
            // fit f(n) ≈ L0 + L1·n of its texels, each weighted by the solid angle it covers
            this.$if(this.isTexel, function () {
              this.$l.shOmega = octTexelSolidAngle(this, this.oct, 2 / n);
              this.shValue.setAt(this.thread, pb.mul(this.value, this.shOmega));
              this.shDir.setAt(this.thread, pb.vec4(this.dir, this.shOmega));
            });
            pb.workgroupBarrier();
            this.$if(pb.equal(this.thread, 0), function () {
              this.$l.shL0 = pb.vec4(0);
              this.$l.shR = pb.vec3(0);
              this.$l.shG = pb.vec3(0);
              this.$l.shB = pb.vec3(0);
              this.$l.shS = pb.vec3(0);
              this.$l.shOmegaSum = pb.float(0);
              this.$for(pb.int('k'), 0, interior, function () {
                this.$l.kv = this.shValue.at(this.k);
                this.$l.kd = this.shDir.at(this.k);
                this.shL0 = pb.add(this.shL0, this.kv);
                this.shR = pb.add(this.shR, pb.mul(this.kd.xyz, this.kv.x));
                this.shG = pb.add(this.shG, pb.mul(this.kd.xyz, this.kv.y));
                this.shB = pb.add(this.shB, pb.mul(this.kd.xyz, this.kv.z));
                this.shS = pb.add(this.shS, pb.mul(this.kd.xyz, this.kv.w));
                this.shOmegaSum = pb.add(this.shOmegaSum, this.kd.w);
              });
              this.$l.shInv = pb.div(1, pb.max(this.shOmegaSum, 1e-8));
              this.shL0 = pb.mul(this.shL0, this.shInv);
              this.$l.shInv3 = pb.mul(this.shInv, 3);
              this.shR = pb.mul(this.shR, this.shInv3);
              this.shG = pb.mul(this.shG, this.shInv3);
              this.shB = pb.mul(this.shB, this.shInv3);
              this.shS = pb.mul(this.shS, this.shInv3);
              this.$l.shIndex = pb.mul(this.index, 2);
              this[PROBE_SH].setAt(
                this.shIndex,
                pb.uvec4(
                  pb.pack2x16float(this.shL0.xy),
                  pb.pack2x16float(this.shL0.zw),
                  pb.pack2x16float(this.shR.xy),
                  pb.pack2x16float(pb.vec2(this.shR.z, this.shG.x))
                )
              );
              this[PROBE_SH].setAt(
                pb.add(this.shIndex, 1),
                pb.uvec4(
                  pb.pack2x16float(this.shG.yz),
                  pb.pack2x16float(this.shB.xy),
                  pb.pack2x16float(pb.vec2(this.shB.z, this.shS.x)),
                  pb.pack2x16float(this.shS.yz)
                )
              );
            });
          }
          // Staged by selection slot; runCommit copies the tile into the map
          this.$if(this.isTexel, function () {
            this.$l.stageOrigin = stagingOrigin(this, this.slot, s);
            this.$l.stagedValue = visibility ? pb.vec4(this.value.xyz, 1) : this.value;
            const store = (scope: PBInsideFunctionScope, x: number | PBShaderExp, y: number | PBShaderExp) =>
              pb.textureStore(
                scope.next,
                pb.uvec2(pb.add(scope.stageOrigin, pb.ivec2(x, y))),
                scope.stagedValue
              );
            store(this, this.tc.x, this.tc.y);
            // The border texels mirroring this one across the octahedral seam: the edge beside a
            // texel next to it takes the texel reflected along the edge, and the corner beside a
            // corner texel takes the opposite corner
            this.$if(pb.equal(this.tc.x, 1), function () {
              store(this, 0, pb.sub(s - 1, this.tc.y));
            });
            this.$if(pb.equal(this.tc.x, s - 2), function () {
              store(this, s - 1, pb.sub(s - 1, this.tc.y));
            });
            this.$if(pb.equal(this.tc.y, 1), function () {
              store(this, pb.sub(s - 1, this.tc.x), 0);
            });
            this.$if(pb.equal(this.tc.y, s - 2), function () {
              store(this, pb.sub(s - 1, this.tc.x), s - 1);
            });
            this.$if(
              pb.and(
                pb.or(pb.equal(this.tc.x, 1), pb.equal(this.tc.x, s - 2)),
                pb.or(pb.equal(this.tc.y, 1), pb.equal(this.tc.y, s - 2))
              ),
              function () {
                store(
                  this,
                  this.$choice(pb.equal(this.tc.x, 1), pb.int(s - 1), pb.int(0)),
                  this.$choice(pb.equal(this.tc.y, 1), pb.int(s - 1), pb.int(0))
                );
              }
            );
          });
          if (!visibility) {
            // The luminance map for the next update's layout; a probe starting over takes this one's
            this.$if(pb.notEqual(this.guideInfo.x, 0), function () {
              this.$l.guideIndex = pb.add(pb.mul(this.index, GUIDE_CELLS), this.thread);
              this.guide.setAt(
                this.guideIndex,
                this.$choice(
                  this.first,
                  this.cellLum,
                  pb.mix(this.cellLum, this.guide.at(this.guideIndex), GUIDE_HYSTERESIS)
                )
              );
            });
            // Mark the probe updated; an inactive one stays inactive
            this.$if(pb.equal(this.thread, 0), function () {
              this.$l.data = this[PROBE_DATA].at(this.index);
              this.$l.inactive = pb.greaterThan(this.data.w, PROBE_STATE_INACTIVE - 0.5);
              // The volume-wide change counts mature probes surfaces read, as they were before
              // this update: a young one's held value is still its seed's
              this.$l.counted = pb.and(
                pb.and(pb.not(this.first), pb.not(this.young)),
                pb.and(pb.not(this.inactive), probeReadable(this, this.index))
              );
              this.changeSlots.setAt(
                this.slot,
                this.$choice(this.counted, pb.vec2(this.lumFast, this.lumHeld), pb.vec2(0))
              );
              this.$l.nextCount = pb.add(this.count, 1);
              this.$l.updated = this.$choice(
                pb.greaterThanEqual(this.nextCount, PROBE_AGE_MAX),
                pb.float(1),
                pb.add(1, pb.div(this.nextCount, PROBE_AGE_SCALE))
              );
              this[PROBE_DATA].setAt(
                this.index,
                pb.vec4(
                  this.data.xyz,
                  this.$choice(this.inactive, pb.float(PROBE_STATE_INACTIVE), this.updated)
                )
              );
              // An inactive probe starts inside geometry: no surface reads it, whatever its rays hit
              this.$l.nearestHit = pb.uintBitsToFloat(
                pb.sub(pb.uint(PROBE_FAR_BITS), pb.atomicLoad(this.nearestInv))
              );
              this.$l.prevHits = this.hits.at(this.index);
              this.hits.setAt(
                this.index,
                pb.vec2(
                  this.$choice(
                    this.inactive,
                    pb.float(PROBE_FAR),
                    pb.div(this.nearestHit, probeLevelOrigin(this, this.level).w)
                  ),
                  this.prevHits.y
                )
              );
            });
          }
        });
      }
    });
  }
}

/** Slot of a world probe index in a toroidal window of `m` probes along an axis. */
function wrapIndex(v: number, m: number) {
  return ((v % m) + m) % m;
}

/** The first probe index `p` along an axis whose reach starts at or above `lo`: `p s - r >= lo`. */
function firstReachAbove(lo: number, r: number, s: number) {
  let p = Math.ceil((lo + r) / s);
  // The division may round either way: settled by the test itself
  if ((p - 1) * s - r >= lo) {
    p--;
  } else if (p * s - r < lo) {
    p++;
  }
  return p;
}

/** The last probe index `p` along an axis whose reach ends at or below `hi`: `p s + r <= hi`. */
function lastReachBelow(hi: number, r: number, s: number) {
  let p = Math.floor((hi - r) / s);
  if ((p + 1) * s + r <= hi) {
    p++;
  } else if (p * s + r > hi) {
    p--;
  }
  return p;
}

/**
 * Unit direction of a point of the unit square under Clarberg's equal-area octahedral map:
 * equal areas of the square cover equal solid angles.
 */
function equalAreaDirection(scope: PBInsideFunctionScope, uv: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_equalAreaDirection';
  pb.func(funcName, [pb.vec2('uv')], function () {
    this.$l.sq = pb.sub(pb.mul(this.uv, 2), pb.vec2(1));
    this.$l.asq = pb.abs(this.sq);
    this.$l.dd = pb.sub(1, pb.add(this.asq.x, this.asq.y));
    this.$l.rr = pb.sub(1, pb.abs(this.dd));
    this.$l.phi = this.$choice(
      pb.lessThanEqual(this.rr, 0),
      pb.float(0),
      pb.mul(pb.add(pb.div(pb.sub(this.asq.y, this.asq.x), pb.max(this.rr, 1e-6)), 1), Math.PI / 4)
    );
    this.$l.ff = pb.mul(this.rr, pb.sqrt(pb.max(pb.sub(2, pb.mul(this.rr, this.rr)), 0)));
    this.$l.sx = this.$choice(pb.greaterThanEqual(this.sq.x, 0), pb.float(1), pb.float(-1));
    this.$l.sy = this.$choice(pb.greaterThanEqual(this.sq.y, 0), pb.float(1), pb.float(-1));
    this.$l.sz = this.$choice(pb.greaterThanEqual(this.dd, 0), pb.float(1), pb.float(-1));
    this.$return(
      pb.normalize(
        pb.vec3(
          pb.mul(this.ff, this.sx, pb.abs(pb.cos(this.phi))),
          pb.mul(this.ff, this.sy, pb.abs(pb.sin(this.phi))),
          pb.mul(this.sz, pb.sub(1, pb.mul(this.rr, this.rr)))
        )
      )
    );
  });
  return scope[funcName](uv) as PBShaderExp;
}

/** The six axis directions {@link ProbeVolume.queryProbes} reads irradiance towards. */
const AXIS_DIRECTIONS = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1]
];

/**
 * CPU copy of sampleProbeTile: the bilinear rgb of a direction in a read back tile of half floats
 * (4 channels), `cols` tiles a row.
 */
function sampleTileBilinear(
  texels: number,
  width: number,
  raw: Uint16Array,
  cols: number,
  tile: number,
  dir: readonly number[]
) {
  const l1 = Math.max(Math.abs(dir[0]) + Math.abs(dir[1]) + Math.abs(dir[2]), 1e-6);
  let px = dir[0] / l1;
  let py = dir[1] / l1;
  if (dir[2] < 0) {
    const sx = px >= 0 ? 1 : -1;
    const sy = py >= 0 ? 1 : -1;
    [px, py] = [(1 - Math.abs(py)) * sx, (1 - Math.abs(px)) * sy];
  }
  // Texel space of the tile, centres at i + 0.5
  const fx = 1 + (px * 0.5 + 0.5) * (texels - 2) - 0.5;
  const fy = 1 + (py * 0.5 + 0.5) * (texels - 2) - 0.5;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const ox = (tile % cols) * texels;
  const oy = Math.floor(tile / cols) * texels;
  const out = [0, 0, 0];
  for (const [dx, dy, w] of [
    [0, 0, (1 - tx) * (1 - ty)],
    [1, 0, tx * (1 - ty)],
    [0, 1, (1 - tx) * ty],
    [1, 1, tx * ty]
  ]) {
    const x = Math.min(Math.max(x0 + dx, 0), texels - 1);
    const y = Math.min(Math.max(y0 + dy, 0), texels - 1);
    const o = ((oy + y) * width + ox + x) * 4;
    for (let c = 0; c < 3; c++) {
      out[c] += half2float(raw[o + c]) * w;
    }
  }
  return out;
}

/** |p|³ of the octahedron point a point of the octahedral square maps to, lower half folded. */
function octPointLengthCubed(u: number, v: number) {
  const a = Math.abs(u);
  const b = Math.abs(v);
  const z = 1 - a - b;
  const r2 = z >= 0 ? a * a + b * b + z * z : (1 - b) * (1 - b) + (1 - a) * (1 - a) + z * z;
  return r2 * Math.sqrt(r2);
}

/**
 * Solid angle of the square of side `size` centred on `c` in the octahedral map: du dv / |p|³, p
 * the octahedron point (the fold of the lower half preserves area), over 4×4 sub-samples.
 */
function octTexelSolidAngle(scope: PBInsideFunctionScope, c: PBShaderExp, size: number) {
  const pb = scope.$builder;
  const funcName = 'Z_octTexelSolidAngle';
  pb.func(funcName, [pb.vec2('c')], function () {
    this.$l.omega = pb.float(0);
    this.$for(pb.int('k'), 0, 16, function () {
      this.$l.sub = pb.vec2(pb.float(pb.compAnd(this.k, 3)), pb.float(pb.sar(this.k, 2)));
      this.$l.a = pb.abs(
        pb.add(this.c, pb.mul(pb.sub(pb.div(pb.add(this.sub, pb.vec2(0.5)), 4), pb.vec2(0.5)), size))
      );
      this.$l.z = pb.sub(pb.sub(1, this.a.x), this.a.y);
      this.$l.q = this.$choice(
        pb.greaterThanEqual(this.z, 0),
        pb.vec3(this.a, this.z),
        pb.vec3(pb.sub(1, this.a.y), pb.sub(1, this.a.x), this.z)
      );
      this.$l.r2 = pb.dot(this.q, this.q);
      this.omega = pb.add(this.omega, pb.div(1, pb.mul(this.r2, pb.sqrt(this.r2))));
    });
    this.$return(pb.mul(this.omega, (size * size) / 16));
  });
  return scope[funcName](c) as PBShaderExp;
}

/**
 * CPU copy of the blend's spherical harmonics (see PROBE_SH) of every probe in read back
 * irradiance maps (half floats, 4 channels, `cols` tiles a row), for those `data` marks updated.
 */
function projectProbeSH(raw: Uint16Array, width: number, cols: number, data: Float32Array, count: number) {
  const texels = IRRADIANCE_TEXELS;
  const n = texels - 2;
  const size = 2 / n;
  // Per interior texel (direction, solid angle)
  const texelDir: number[][] = [];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const cu = ((x + 0.5) / n) * 2 - 1;
      const cv = ((y + 0.5) / n) * 2 - 1;
      let omega = 0;
      for (let k = 0; k < 16; k++) {
        const u = cu + (((k & 3) + 0.5) / 4 - 0.5) * size;
        const v = cv + (((k >> 2) + 0.5) / 4 - 0.5) * size;
        omega += 1 / octPointLengthCubed(u, v);
      }
      let px = cu;
      let py = cv;
      const pz = 1 - Math.abs(cu) - Math.abs(cv);
      if (pz < 0) {
        [px, py] = [(1 - Math.abs(cv)) * (cu >= 0 ? 1 : -1), (1 - Math.abs(cu)) * (cv >= 0 ? 1 : -1)];
      }
      const l = Math.hypot(px, py, pz);
      texelDir.push([px / l, py / l, pz / l, (omega * size * size) / 16]);
    }
  }
  const out = new Uint32Array(new ArrayBuffer(count * PROBE_SH_WORDS * 4));
  const l0 = [0, 0, 0, 0];
  const l1 = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const pack = (lo: number, hi: number) => (float2half(lo) | (float2half(hi) << 16)) >>> 0;
  for (let i = 0; i < count; i++) {
    if (data[i * 4 + 3] <= 0.5) {
      continue;
    }
    l0.fill(0);
    l1.fill(0);
    let omegaSum = 0;
    const ox = (i % cols) * texels;
    const oy = Math.floor(i / cols) * texels;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const [dx, dy, dz, omega] = texelDir[y * n + x];
        const o = ((oy + y + 1) * width + ox + x + 1) * 4;
        for (let c = 0; c < 4; c++) {
          const f = half2float(raw[o + c]) * omega;
          l0[c] += f;
          l1[c * 3] += f * dx;
          l1[c * 3 + 1] += f * dy;
          l1[c * 3 + 2] += f * dz;
        }
        omegaSum += omega;
      }
    }
    const s0 = 1 / omegaSum;
    const s1 = 3 / omegaSum;
    const L = l0.map((v) => v * s0);
    const H = l1.map((v) => v * s1);
    // (L0 r, L0 g), (L0 b, L0 sky), then L1 xyz of r, g, b and sky
    out.set(
      [
        pack(L[0], L[1]),
        pack(L[2], L[3]),
        pack(H[0], H[1]),
        pack(H[2], H[3]),
        pack(H[4], H[5]),
        pack(H[6], H[7]),
        pack(H[8], H[9]),
        pack(H[10], H[11])
      ],
      i * PROBE_SH_WORDS
    );
  }
  return out;
}
function stagingOrigin(scope: PBInsideFunctionScope, slot: PBShaderExp, texels: number) {
  const pb = scope.$builder;
  const s = pb.int(slot);
  return pb.mul(pb.ivec2(pb.mod(s, STAGING_COLS), pb.div(s, STAGING_COLS)), texels) as PBShaderExp;
}

/** Visibility texels as saved, rgba16f: the two moments, then 0 and 1. */
function expandVisibility(rg: Uint16Array<ArrayBuffer>, texels: number) {
  const out = new Uint16Array(new ArrayBuffer(texels * 8));
  for (let i = 0; i < texels; i++) {
    out[i * 4] = rg[i * 2];
    out[i * 4 + 1] = rg[i * 2 + 1];
    // Half 1.0, which the blend writes to alpha
    out[i * 4 + 3] = 0x3c00;
  }
  return out;
}

/** The two moments of saved rgba16f visibility texels, for an rg16f map. */
function compactVisibility(rgba: Uint16Array, texels: number) {
  const out = new Uint16Array(new ArrayBuffer(texels * 4));
  for (let i = 0; i < texels; i++) {
    out[i * 2] = rgba[i * 4];
    out[i * 2 + 1] = rgba[i * 4 + 1];
  }
  return out;
}
