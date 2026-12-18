import type { Immutable, Nullable } from '@zephyr3d/base';
import { Vector4 } from '@zephyr3d/base';
import type { BindGroup, PBGlobalScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import {
  declareDynamicSDFUniforms,
  declareGlobalSDFUniforms,
  GLOBAL_SDF_LEVELS,
  sampleGlobalSDFKnown
} from '../shaders/sdf';
import { smoothNoise3D } from '../shaders/noise';
import type { GlobalSDF } from './sdf/global_sdf';
import type { FoamFieldSource } from './water_foam';
import type { WaterFlowMap } from './water_flow';

/**
 * Froude numbers over which the water turns white: none at 1, where the flow turns rapid, all of
 * {@link WHITEWATER_GAIN} at 2
 */
const WHITEWATER_FROUDE_START = 1;
const WHITEWATER_FROUDE_FULL = 2;
/** Foam added per second where the water runs fully white, within a clump, at strength 1 */
const WHITEWATER_GAIN = 1.5;
/**
 * Variance of the velocities of channels that meet, in m²/s², over which the line where they mix
 * foams: none below the start, all of {@link CONFLUENCE_GAIN} from the full
 */
const CONFLUENCE_VARIANCE_START = 0.05;
const CONFLUENCE_VARIANCE_FULL = 1;
/** Foam added per second where flows mix fully, within a clump, at strength 1 */
const CONFLUENCE_GAIN = 0.8;
/** Foam added per second for each m/s the water drives against an obstacle, at strength 1 */
const OBSTACLE_GAIN = 1;
/** Distance from an obstacle, in finest voxels of the scene field, within which it makes foam, at least a cell */
const OBSTACLE_REACH_VOXELS = 2;
/**
 * Rough water and mixing flows throw foam up in clumps, not evenly: the foam they make comes in
 * patches about this many metres across, a smooth noise over space and time thresholded to about a
 * quarter of the water, which the flow then draws out into streaks downstream
 */
const CLUMP_SIZE = 1.5;
/** How often the clumps move to other places, per second */
const CLUMP_RATE = 0.7;
/** Noise values over which a clump fades in, of the value noise's 0 to 1 */
const CLUMP_START = 0.55;
const CLUMP_FULL = 0.75;
/** Mean of the clumps over the water, which cells too coarse to hold them take instead */
const CLUMP_MEAN = 0.23;
/** Period of the clumps' clock, which wraps to keep its precision */
const CLUMP_CLOCK_WRAP = 4096;

/**
 * The foam a river's flow makes, over the foam its waves make (the source wrapped): where it runs
 * rapid, by its Froude number; where a tributary's flow mixes with its outlet's, by how much they
 * differ; and against obstacles standing in it, by how hard it drives into them, from the scene's
 * signed distance field at the still surface (static geometry and the terrain). A flat bed below
 * makes none, its field rising straight up, nor do banks along which the water runs; obstacles need
 * the scene field, on WebGPU. The rapids and the mixing throw foam up in clumps (see CLUMP_SIZE), the
 * obstacles steadily; the flow carries it all downstream, trailing behind them.
 * @internal
 */
export class FlowFoamSource implements FoamFieldSource {
  private readonly _base: FoamFieldSource;
  private readonly _flowMap: WaterFlowMap;
  private readonly _strengths: Immutable<Vector4>;
  private _obstacleField: Nullable<GlobalSDF>;
  /** (clock of the clumps, 0, 0, 0) */
  private readonly _clock: Vector4;
  /**
   * @param base - The foam the waves make, whose step declares the flow map's uniforms
   * @param flowMap - The water's flow
   * @param strengths - (whitewater, confluence, obstacles, 0), scales of each, 0 for none; read at
   *   every step
   */
  constructor(base: FoamFieldSource, flowMap: WaterFlowMap, strengths: Immutable<Vector4>) {
    this._base = base;
    this._flowMap = flowMap;
    this._strengths = strengths;
    this._obstacleField = null;
    this._clock = new Vector4();
  }
  /** Sets the clock the clumps of foam change with, seconds */
  setClock(t: number) {
    this._clock.x = (t * CLUMP_RATE) % CLUMP_CLOCK_WRAP;
  }
  /** The scene's field the obstacles are found in, null for none */
  get obstacleField() {
    return this._obstacleField;
  }
  set obstacleField(val: Nullable<GlobalSDF>) {
    this._obstacleField = val;
  }
  /** Levels of the scene field the step reads, 0 when it finds no obstacles */
  private get obstacleLevels() {
    return this._obstacleField && this._strengths.z > 0 ? this._obstacleField.levels : 0;
  }
  get foamSourceKey() {
    return `${this._base.foamSourceKey}:FLF${this.obstacleLevels}`;
  }
  setupFoamSourceUniforms(scope: PBGlobalScope) {
    const pb = scope.$builder;
    this._base.setupFoamSourceUniforms(scope);
    this._flowMap.setupHydroUniforms(scope, 0);
    scope.flfStrengths = pb.vec4().uniform(0);
    scope.flfClock = pb.vec4().uniform(0);
    const levels = this.obstacleLevels;
    if (levels > 0) {
      declareGlobalSDFUniforms(scope, 0, levels);
      // Unsampled, declared for GlobalSDF.applyBindGroup
      declareDynamicSDFUniforms(scope, 0);
    }
  }
  applyFoamSourceBindGroup(bindGroup: BindGroup) {
    this._base.applyFoamSourceBindGroup(bindGroup);
    this._flowMap.applyHydroBindGroup(bindGroup);
    bindGroup.setValue('flfStrengths', this._strengths);
    bindGroup.setValue('flfClock', this._clock);
    if (this.obstacleLevels > 0) {
      this._obstacleField!.applyBindGroup(bindGroup);
    }
  }
  calcFoamStep(
    scope: PBInsideFunctionScope,
    xz: PBShaderExp,
    dt: PBShaderExp,
    fadeRate: PBShaderExp,
    prewarm: PBShaderExp,
    state: PBShaderExp,
    shape: PBShaderExp,
    cell: PBShaderExp
  ): PBShaderExp {
    const pb = scope.$builder;
    const that = this;
    const levels = this.obstacleLevels;
    pb.func(
      'flfFoamStep',
      [
        pb.vec2('xz'),
        pb.float('dt'),
        pb.float('fadeRate'),
        pb.bool('prewarm'),
        pb.vec4('state').inout(),
        pb.vec2('shape').inout(),
        pb.float('cell')
      ],
      function () {
        this.$l.baseStep = that._base.calcFoamStep(
          this,
          this.xz,
          this.dt,
          this.fadeRate,
          this.prewarm,
          this.state,
          this.shape,
          this.cell
        );
        this.$l.hydro = that._flowMap.sampleHydro(this, this.xz);
        this.$l.rate = pb.float(0);
        this.$if(pb.greaterThan(this.hydro.w, 0), function () {
          // In clumps (see CLUMP_SIZE), their mean on cells too coarse for them
          this.$l.clump = pb.mix(
            pb.smoothStep(
              CLUMP_START,
              CLUMP_FULL,
              smoothNoise3D(this, pb.vec3(pb.div(this.xz, CLUMP_SIZE), this.flfClock.x))
            ),
            CLUMP_MEAN,
            pb.smoothStep(CLUMP_SIZE * 0.5, CLUMP_SIZE, this.cell)
          );
          this.rate = pb.add(
            pb.mul(
              this.flfStrengths.x,
              WHITEWATER_GAIN,
              pb.smoothStep(WHITEWATER_FROUDE_START, WHITEWATER_FROUDE_FULL, this.hydro.x)
            ),
            pb.mul(
              this.flfStrengths.y,
              CONFLUENCE_GAIN,
              pb.smoothStep(CONFLUENCE_VARIANCE_START, CONFLUENCE_VARIANCE_FULL, this.hydro.y)
            )
          );
          this.rate = pb.mul(this.rate, this.clump);
          if (levels > 0) {
            // The field at the still surface, over the cell: its horizontal gradient, the way out of
            // an obstacle standing in the water, 0 over a flat bed
            this.$l.flow = that._flowMap.sample(this, this.xz);
            this.$l.p = pb.vec3(this.xz.x, this.flow.z, this.xz.y);
            this.$l.voxel = this[GLOBAL_SDF_LEVELS].at(0).w;
            this.$l.reach = pb.max(this.cell, pb.mul(this.voxel, OBSTACLE_REACH_VOXELS));
            this.$l.c = sampleGlobalSDFKnown(this, this.p, levels);
            this.$if(pb.lessThan(this.c.x, this.reach), function () {
              this.$l.e = pb.mul(pb.max(this.cell, this.voxel), 0.5);
              this.$l.xp = sampleGlobalSDFKnown(this, pb.add(this.p, pb.vec3(this.e, 0, 0)), levels);
              this.$l.xm = sampleGlobalSDFKnown(this, pb.sub(this.p, pb.vec3(this.e, 0, 0)), levels);
              this.$l.zp = sampleGlobalSDFKnown(this, pb.add(this.p, pb.vec3(0, 0, this.e)), levels);
              this.$l.zm = sampleGlobalSDFKnown(this, pb.sub(this.p, pb.vec3(0, 0, this.e)), levels);
              this.$l.grad = pb.div(
                pb.vec2(pb.sub(this.xp.x, this.xm.x), pb.sub(this.zp.x, this.zm.x)),
                pb.mul(this.e, 2)
              );
              // How fast the water drives into it, near it
              this.$l.impact = pb.max(pb.neg(pb.dot(this.flow.xy, this.grad)), 0);
              this.$l.near = pb.sub(1, pb.smoothStep(0, this.reach, pb.max(this.c.x, 0)));
              // Only where the field holds every sample: past its window, or over bricks not yet
              // rebuilt, it gives a bound, and the difference would find a wall along that edge
              this.$l.known = pb.min(
                pb.min(this.c.y, pb.min(this.xp.y, this.xm.y)),
                pb.min(this.zp.y, this.zm.y)
              );
              this.$if(pb.greaterThan(this.known, 0.999), function () {
                this.rate = pb.add(
                  this.rate,
                  pb.mul(this.flfStrengths.z, OBSTACLE_GAIN, this.impact, this.near)
                );
              });
            });
          }
          this.rate = pb.mul(this.rate, this.hydro.w);
        });
        // On prewarm, fed for as long as foam lasts, so the field starts with it
        this.$l.foamDt = this.$choice(this.prewarm, pb.max(this.dt, pb.div(1, this.fadeRate)), this.dt);
        this.$return(
          pb.vec4(this.baseStep.xy, pb.add(this.baseStep.z, pb.mul(this.rate, this.foamDt)), this.baseStep.w)
        );
      }
    );
    return scope.flfFoamStep(xz, dt, fadeRate, prewarm, state, shape, cell) as PBShaderExp;
  }
}
