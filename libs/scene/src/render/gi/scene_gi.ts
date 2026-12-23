import type { Nullable } from '@zephyr3d/base';
import type { Vector3 } from '@zephyr3d/base';
import type { Scene } from '../../scene/scene';
import type { Camera } from '../../camera/camera';
import { GlobalSDF } from '../sdf/global_sdf';
import { VoxelScene } from './voxel_scene';
import type { VoxelSceneStats } from './voxel_scene';
import type { VoxelLightingOptions } from './voxel_lighting';
import { ProbeVolume } from './probe_volume';
import { PROBE_MAX_LEVELS } from '../../shaders/probes';
import type { ProbeVolumeOptions, ProbeVolumeStats } from './probe_volume';
import { RenderGraphExecutor } from '../rendergraph/executor';

/**
 * Whether the indirect lighting keeps updating, see {@link SceneGI.updateMode}.
 * @public
 */
export type GIUpdateMode = 'continuous' | 'frozen';

/**
 * Where the probe volume is read for the opaque surfaces, see {@link SceneGI.screenResolve}.
 * @public
 */
export type GIScreenResolve = 'off' | 'half' | 'full';

/**
 * Counters of a {@link SceneGI}.
 * @public
 */
export interface SceneGIStats {
  enabled: boolean;
  /** False on a device that cannot build it (WebGL2). */
  supported: boolean;
  voxels: Nullable<VoxelSceneStats>;
  probes: Nullable<ProbeVolumeStats>;
}

/**
 * Probe-based global illumination of a scene, at `scene.gi`. Off by default.
 *
 * Built on the scene's signed distance field (enabling it turns the field on) plus
 * a {@link VoxelScene} giving the field's surfaces albedo and emissive. WebGPU only.
 *
 * @public
 */
export class SceneGI {
  private readonly _scene: Scene;
  private _enabled: boolean;
  private _voxels: Nullable<VoxelScene>;
  private _atlasSize: number;
  private _voxelizeBudget: number;
  private readonly _lighting: VoxelLightingOptions;
  private readonly _probeOptions: ProbeVolumeOptions;
  private _probes: Nullable<ProbeVolume>;
  private _updateMode: GIUpdateMode;
  private _screenResolve: GIScreenResolve;
  private _warned: boolean;
  constructor(scene: Scene) {
    this._scene = scene;
    this._enabled = false;
    this._voxels = null;
    this._atlasSize = 256;
    this._voxelizeBudget = 8;
    this._lighting = {
      sunShadowConeAngle: 0.5357,
      slicesPerFrame: 8,
      localLightShadows: true,
      sunShadowSource: 'field',
      diffuseColorBoost: 1
    };
    this._probeOptions = {
      grid: [32, 16, 32],
      spacing: 1,
      levels: 4,
      levelScale: 2,
      raysPerProbe: 128,
      rayGuiding: true,
      budget: 4096,
      hysteresis: 0.97,
      // Gather bias: (0.2 N + 0.8 V) * 0.75 * cell * 0.8
      normalBias: 0.12,
      viewBias: 0.48,
      intensity: 1,
      maxRayDistance: 48
    };
    this._probes = null;
    this._updateMode = 'continuous';
    this._screenResolve = 'half';
    this._warned = false;
  }
  /** True on a device that can build it. */
  static isSupported() {
    return GlobalSDF.isSupported();
  }
  get enabled() {
    return this._enabled;
  }
  set enabled(val: boolean) {
    val = !!val;
    if (val === this._enabled) {
      return;
    }
    this._enabled = val;
    if (val) {
      // The voxel scene extends the field; turning the field off afterwards idles this
      this._scene.sdf.enabled = true;
    } else {
      this._voxels?.detach(this._scene.sdf);
      this._voxels?.dispose();
      this._voxels = null;
      this._probes?.dispose();
      this._probes = null;
    }
  }
  /** The probe volume, once built. */
  get probes() {
    return this._probes;
  }
  /** Distance between probes in world units; applied when the volume is next built. */
  get probeSpacing() {
    return this._probeOptions.spacing;
  }
  set probeSpacing(val: number) {
    val = Math.max(0.1, val);
    if (val !== this._probeOptions.spacing) {
      this._probeOptions.spacing = val;
      this.rebuildProbes();
    }
  }
  /** Probes along x, y and z; applied when the volume is next built. */
  get probeGrid(): [number, number, number] {
    return [...this._probeOptions.grid];
  }
  set probeGrid(val: [number, number, number]) {
    const grid = val.map((v) => Math.max(2, Math.floor(v))) as [number, number, number];
    const cur = this._probeOptions.grid;
    if (grid[0] !== cur[0] || grid[1] !== cur[1] || grid[2] !== cur[2]) {
      this._probeOptions.grid = grid;
      this.rebuildProbes();
    }
  }
  /** Clipmap levels of the probe volume, each twice the spacing of the one inside it; applied when the volume is next built. */
  get probeLevels() {
    return this._probeOptions.levels;
  }
  set probeLevels(val: number) {
    val = Math.max(1, Math.min(PROBE_MAX_LEVELS, Math.floor(val)));
    if (val !== this._probeOptions.levels) {
      this._probeOptions.levels = val;
      this.rebuildProbes();
    }
  }
  /**
   * Whether the indirect lighting keeps updating. `frozen` stops voxel lighting and
   * probe updates (including the probe windows following the camera).
   */
  get updateMode() {
    return this._updateMode;
  }
  set updateMode(val: GIUpdateMode) {
    this._updateMode = val === 'frozen' ? 'frozen' : 'continuous';
  }
  /**
   * Where the opaque surfaces read the probe volume. `off`: each surface walks the probes as it is
   * shaded. `half` / `full`: the probes are walked once per pixel ahead of the light pass, at half
   * or the full render resolution, at the geometric normal: the irradiance there as `off` reads it,
   * and L1 spherical harmonics that shape it about that normal for the light pass to evaluate at the
   * shaded normal; cheaper where the surfaces are expensive to shade or overdrawn.
   * Transparent surfaces always walk the probes themselves. Default `half`: `full` costs about what
   * the walk in the light pass does.
   */
  get screenResolve() {
    return this._screenResolve;
  }
  set screenResolve(val: GIScreenResolve) {
    this._screenResolve = val === 'half' || val === 'full' ? val : 'off';
  }
  /** Saves the probe volume's state, see {@link ProbeVolume.exportState}. */
  exportProbeState() {
    if (!this._probes?.ready) {
      throw new Error('SceneGI.exportProbeState(): the probes are not built yet');
    }
    return this._probes.exportState();
  }
  /**
   * Restores a probe state saved by {@link SceneGI.exportProbeState} into a
   * volume built with the current settings, and freezes the lighting.
   */
  importProbeState(buffer: ArrayBuffer) {
    if (!this._probes) {
      this._probes = new ProbeVolume(this._scene, this._probeOptions);
    }
    this._probes.importState(buffer);
    this._updateMode = 'frozen';
  }
  /** Rays traced per probe per update; applied when the volume is next built. */
  get probeRays() {
    return this._probeOptions.raysPerProbe;
  }
  set probeRays(val: number) {
    val = Math.max(16, Math.min(1024, Math.floor(val)));
    if (val !== this._probeOptions.raysPerProbe) {
      this._probeOptions.raysPerProbe = val;
      this.rebuildProbes();
    }
  }
  /**
   * Whether each probe steers its rays towards the directions its light came from, keeping one ray
   * on every direction so new light is still found. Less noise where light comes through a small
   * bright opening, at the same number of rays; applies from 64 rays per probe, at once.
   */
  get probeRayGuiding() {
    return this._probeOptions.rayGuiding;
  }
  set probeRayGuiding(val: boolean) {
    this._probeOptions.rayGuiding = !!val;
  }
  /** Probes updated per frame; applied when the volume is next built. */
  get probeBudget() {
    return this._probeOptions.budget;
  }
  set probeBudget(val: number) {
    val = Math.max(1, Math.floor(val));
    if (val !== this._probeOptions.budget) {
      this._probeOptions.budget = val;
      this.rebuildProbes();
    }
  }
  /** Share of a probe's previous value kept per update, 0 to 1. */
  get probeHysteresis() {
    return this._probeOptions.hysteresis;
  }
  set probeHysteresis(val: number) {
    this._probeOptions.hysteresis = Math.max(0, Math.min(0.999, val));
  }
  /** Multiplier on the indirect light the probes give. */
  get intensity() {
    return this._probeOptions.intensity;
  }
  set intensity(val: number) {
    this._probeOptions.intensity = Math.max(0, val);
  }
  /** Surface offset along the normal when sampling the probes, in probe spacings of the level read. */
  get probeNormalBias() {
    return this._probeOptions.normalBias;
  }
  set probeNormalBias(val: number) {
    this._probeOptions.normalBias = Math.max(0, val);
  }
  /** Surface offset towards the viewer when sampling the probes, in probe spacings of the level read. */
  get probeViewBias() {
    return this._probeOptions.viewBias;
  }
  set probeViewBias(val: number) {
    this._probeOptions.viewBias = Math.max(0, val);
  }
  /** @internal */
  private rebuildProbes() {
    this._probes?.dispose();
    this._probes = null;
  }
  /** Meshes voxelized per frame. */
  get voxelizeBudget() {
    return this._voxelizeBudget;
  }
  set voxelizeBudget(val: number) {
    this._voxelizeBudget = Math.max(1, Math.floor(val));
  }
  /** Voxels per axis of the material atlas; applied when the voxel scene is next built. */
  get atlasSize() {
    return this._atlasSize;
  }
  set atlasSize(val: number) {
    val = Math.max(16, Math.floor(val));
    if (val !== this._atlasSize) {
      this._atlasSize = val;
      this._voxels?.detach(this._scene.sdf);
      this._voxels?.dispose();
      this._voxels = null;
    }
  }
  /** Half angle of the sun shadow cone in the voxel lighting, in degrees; wider is softer. */
  get sunShadowConeAngle() {
    return this._lighting.sunShadowConeAngle;
  }
  set sunShadowConeAngle(val: number) {
    this._lighting.sunShadowConeAngle = Math.max(0.1, Math.min(45, val));
  }
  /**
   * Whether point, spot and rect lights that cast shadows also cast them in the bounced light,
   * traced through the global distance field for the nearest eight such lights. Default true.
   */
  get localLightShadows() {
    return this._lighting.localLightShadows;
  }
  set localLightShadows(val: boolean) {
    this._lighting.localLightShadows = !!val;
  }
  /**
   * What decides whether the bounced light sees the sun: `field` cone-traces the distance field
   * (soft; closes openings narrower than about two of its voxels), `shadowMap` reads a depth map
   * rendered along the sun (lets in small openings such as an oculus or window tracery, for one
   * more draw of the shadow casters per frame). Default `field`.
   */
  get sunShadowSource(): 'field' | 'shadowMap' {
    return this._lighting.sunShadowSource ?? 'field';
  }
  set sunShadowSource(val: 'field' | 'shadowMap') {
    this._lighting.sunShadowSource = val === 'shadowMap' ? 'shadowMap' : 'field';
  }
  /**
   * Brightens the surface colours the bounced light is computed with, 1 to 4: darker colours are
   * lifted most, hue is kept, and no colour reaches white. Not physical; 1 (the default) uses the
   * material colours as they are.
   */
  get diffuseColorBoost() {
    return this._lighting.diffuseColorBoost ?? 1;
  }
  set diffuseColorBoost(val: number) {
    this._lighting.diffuseColorBoost = Math.max(1, Math.min(4, val));
  }
  /** Z slices of every clipmap level lit per frame; the voxel lighting is refreshed every `64 / slices` frames. */
  get lightingSlicesPerFrame() {
    return this._lighting.slicesPerFrame;
  }
  set lightingSlicesPerFrame(val: number) {
    this._lighting.slicesPerFrame = Math.max(1, Math.floor(val));
  }
  /** The voxel scene, once built. */
  get voxels() {
    return this._voxels;
  }
  getStats(): SceneGIStats {
    return {
      enabled: this._enabled,
      supported: SceneGI.isSupported(),
      voxels: this._voxels?.getStats() ?? null,
      probes: this._probes?.getStats() ?? null
    };
  }
  /** Called by the scene once a frame, before the scene field's update. */
  update(cameraPos: Vector3, deltaSeconds: number) {
    if (!this._enabled || !this._scene.sdf.enabled) {
      return;
    }
    if (!SceneGI.isSupported()) {
      if (!this._warned) {
        this._warned = true;
        console.warn('SceneGI: global illumination needs WebGPU; nothing is built on this device');
      }
      return;
    }
    if (!this._voxels) {
      this._voxels = new VoxelScene(this._scene, this._atlasSize);
    }
    this._voxels.voxelizeBudget = this._voxelizeBudget;
    this._voxels.update(this._scene.sdf, cameraPos, deltaSeconds);
  }
  /** Called by the scene once a frame, after the scene field's update. */
  updateLighting(camera: Camera) {
    if (!this._enabled || !this._voxels || !this._scene.sdf.enabled) {
      return;
    }
    // The probes are read at the camera's exposure even while frozen
    this._probes?.setReadExposure(camera);
    if (this._updateMode === 'frozen') {
      return;
    }
    RenderGraphExecutor.profileScope('VoxelLighting', () =>
      this._voxels!.updateLighting(this._scene.sdf, camera, this._lighting)
    );
    if (!this._voxels.lit) {
      return;
    }
    if (!this._probes) {
      this._probes = new ProbeVolume(this._scene, this._probeOptions);
    }
    this._probes.setReadExposure(camera);
    RenderGraphExecutor.profileScope('ProbeUpdate', () =>
      this._probes!.update(this._scene.sdf, this._voxels!, camera)
    );
  }
  dispose() {
    this.enabled = false;
  }
}
