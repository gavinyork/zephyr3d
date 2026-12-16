import type { Immutable, Nullable } from '@zephyr3d/base';
import { Disposable, Matrix4x4, Vector4 } from '@zephyr3d/base';
import type {
  AbstractDevice,
  BindGroup,
  FrameBuffer,
  GPUProgram,
  PBGlobalScope,
  PBInsideFunctionScope,
  PBShaderExp,
  RenderStateSet,
  Texture2DArray
} from '@zephyr3d/device';
import { getDevice } from '../app/api';
import { fetchSampler } from '../utility/misc';
import { Primitive } from './primitive';
import { FOAM_FIELD_CELLS, FOAM_FIELD_LEVELS, foamFieldLevelRegion } from './water_foam';

/**
 * How much the speed falls off across a channel, for the speed at its banks as a fraction of that
 * at its center line. The speed at l from the center line of a channel w wide is
 * v = v̄·k·(1 − c·t²), t = |2l/w| up to 1 and k = 1 / (1 − c/3) so that the mean across it is v̄:
 * fastest midstream, slower towards the banks and as at the banks beyond; c = 1 − the fraction.
 * The waves the flow carries shear across the channel as the water does: over half a phase of them
 * the banks fall behind midstream by c·k·v̄·period / 2, which against the half width much beyond
 * one bends them into chevrons downstream. A fast, narrow stream shows it first.
 * @param edgeSpeed - Speed at the banks over that at the center line, 0 to 1
 * @internal
 */
export function flowProfileCurvature(edgeSpeed: number) {
  return 1 - Math.min(Math.max(edgeSpeed, 0), 1);
}
/**
 * Cells of a level the flow reaches past the banks and the ends of a channel, so that every texel
 * a bilinear read takes at the water holds it, and a channel narrower than a cell is not missed
 */
const FLOW_EXPAND_CELLS = 1.5;
/** Share of a level, from each edge inwards, over which it hands over to the next coarser */
const FLOW_EDGE_BLEND = 0.15;
/** Weight below which a texel holds no flow */
const FLOW_MIN_WEIGHT = 1e-4;

/**
 * The channels the water flows along, as strips drawn into the flow map: two vertices per cross
 * section, on either side of the center line. Each strip reaches past its banks and its ends by
 * as much as the flow map needs, which it works out per level.
 * @internal
 */
export interface WaterFlowGeometry {
  /** Per vertex: the center line point of its cross section (x, water level, z) */
  centers: Float32Array<ArrayBuffer>;
  /**
   * Per vertex: (direction x, direction z, half width, side): the horizontal unit direction the
   * water flows in, the distance from the center line to the banks, and -1 for the left of the
   * direction, 1 for the right
   */
  frames: Float32Array<ArrayBuffer>;
  /**
   * Per vertex: (mean speed, weight, end, fall-off): the weight the flow counts with where channels
   * overlap; -1 at the first cross section, 1 at the last, 0 between, which the strip reaches past;
   * and how much the speed falls off towards the banks, see {@link flowProfileCurvature}
   */
  flows: Float32Array<ArrayBuffer>;
  /** Per vertex: (Froude number, mean depth) of the channel at its cross section */
  hydros: Float32Array<ArrayBuffer>;
  indices: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;
}

/** The program drawing the strips, shared by every flow map */
let drawProgram: Nullable<GPUProgram> = null;
let drawStates: Nullable<RenderStateSet> = null;

function getDrawProgram(device: AbstractDevice) {
  if (!drawProgram) {
    drawProgram = device.buildRenderProgram({
      vertex(pb) {
        this.$inputs.center = pb.vec3().attrib('position');
        this.$inputs.frame = pb.vec4().attrib('texCoord0');
        this.$inputs.flow = pb.vec4().attrib('texCoord1');
        this.$inputs.hydro = pb.vec2().attrib('texCoord2');
        this.$outputs.flLateral = pb.float();
        this.$outputs.flVelocity = pb.vec2();
        this.$outputs.flLevel = pb.float();
        this.$outputs.flWeight = pb.float();
        this.$outputs.flFalloff = pb.float();
        this.$outputs.flHydro = pb.vec2();
        this.flWorld = pb.mat4().uniform(0);
        /** The level drawn: (origin x, origin z, cell size, cells) */
        this.flRegion = pb.vec4().uniform(0);
        /** -1 where rendering into a texture flips clip space y (WebGPU), else 1 */
        this.flFlip = pb.float().uniform(0);
        pb.main(function () {
          this.$l.dir = this.$inputs.frame.xy;
          this.$l.halfWidth = pb.max(this.$inputs.frame.z, 1e-4);
          // The reach past the banks and ends, a share of the level's cells, in the strip's space
          this.$l.scale = pb.max(pb.length(this.flWorld[0].xyz), 1e-6);
          this.$l.expand = pb.div(pb.mul(this.flRegion.z, FLOW_EXPAND_CELLS), this.scale);
          this.$l.lateral = pb.mul(this.$inputs.frame.w, pb.add(this.halfWidth, this.expand));
          this.$l.local = pb.add(
            this.$inputs.center.xz,
            pb.mul(pb.vec2(pb.neg(this.dir.y), this.dir.x), this.lateral),
            pb.mul(this.dir, pb.mul(this.$inputs.flow.z, this.expand))
          );
          this.$l.world = pb.mul(this.flWorld, pb.vec4(this.local.x, this.$inputs.center.y, this.local.y, 1));
          this.$l.worldDir = pb.mul(this.flWorld, pb.vec4(this.dir.x, 0, this.dir.y, 0)).xz;
          this.$l.ndc = pb.sub(
            pb.mul(
              pb.div(pb.sub(this.world.xz, this.flRegion.xy), pb.mul(this.flRegion.z, this.flRegion.w)),
              2
            ),
            pb.vec2(1)
          );
          this.$builtins.position = pb.vec4(this.ndc.x, pb.mul(this.ndc.y, this.flFlip), 0, 1);
          this.$outputs.flLateral = pb.div(this.lateral, this.halfWidth);
          this.$outputs.flVelocity = pb.mul(
            pb.normalize(this.worldDir),
            pb.mul(this.$inputs.flow.x, this.scale)
          );
          this.$outputs.flLevel = this.world.y;
          this.$outputs.flWeight = this.$inputs.flow.y;
          this.$outputs.flFalloff = this.$inputs.flow.w;
          this.$outputs.flHydro = pb.vec2(
            this.$inputs.hydro.x,
            pb.mul(this.$inputs.hydro.y, pb.length(this.flWorld[1].xyz))
          );
        });
      },
      fragment(pb) {
        this.$outputs.outColor = pb.vec4();
        this.$outputs.outHydro = pb.vec4();
        pb.main(function () {
          // See flowProfileCurvature
          this.$l.t = pb.min(pb.abs(this.$inputs.flLateral), 1);
          this.$l.c = this.$inputs.flFalloff;
          this.$l.profile = pb.div(pb.sub(1, pb.mul(this.c, this.t, this.t)), pb.sub(1, pb.div(this.c, 3)));
          this.$l.w = this.$inputs.flWeight;
          this.$l.velocity = pb.mul(this.$inputs.flVelocity, this.profile);
          this.$outputs.outColor = pb.vec4(
            pb.mul(this.velocity, this.w),
            pb.mul(this.$inputs.flLevel, this.w),
            this.w
          );
          // The Froude number goes with the speed across the channel, the depth taken as the mean
          this.$outputs.outHydro = pb.mul(
            pb.vec4(
              pb.mul(this.$inputs.flHydro.x, this.profile),
              pb.dot(this.velocity, this.velocity),
              this.$inputs.flHydro.y,
              0
            ),
            this.w
          );
        });
      }
    })!;
    drawProgram.name = '@WaterFlowMap_Draw';
  }
  if (!drawStates) {
    drawStates = device.createRenderStateSet();
    drawStates.useRasterizerState().setCullMode('none');
    drawStates.useDepthState().enableTest(false).enableWrite(false);
    // Overlapping channels add up, weighted, and are divided out on reading
    drawStates.useBlendingState().enable(true).setBlendFunc('one', 'one');
  }
  return drawProgram;
}

/**
 * The velocity of the water and the height of its still surface over the water around the view:
 * the flow map. Levels of square grids as the foam field's, on the same cells, each twice the size
 * of the one before, into which the channels the water flows along are drawn from above. Each
 * texel holds (velocity x · w, velocity z · w, still height · w, w), added up where channels
 * overlap, so that a read divided by w blends them where they meet, and the water's flow reaches
 * past the edge of the water as it is at its edge. A second array beside it holds (Froude number · w,
 * squared speed · w, mean depth · w, 0), whose blend shows how the flows that meet differ: the
 * mean squared speed over the squared mean velocity (see {@link sampleHydro}).
 *
 * Read by the wave generator that carries the waves' normals along the flow, by the foam field,
 * whose foam it carries, and by the material, whose foam texture travels with it.
 * @internal
 */
export class WaterFlowMap extends Disposable {
  private _array: Nullable<Texture2DArray>;
  private _hydroArray: Nullable<Texture2DArray>;
  private _framebuffer: Nullable<FrameBuffer>;
  private _primitive: Nullable<Primitive>;
  private _bindGroup: Nullable<BindGroup>;
  private _dummy: Nullable<Texture2DArray>;
  /** Per level: (origin x, origin z, cell size, cells) as drawn; 0 cells for none */
  private readonly _regions: Vector4[];
  private readonly _target: Vector4;
  private readonly _transform: Matrix4x4;
  private _dirty: boolean;
  private _version: number;
  constructor() {
    super();
    this._array = null;
    this._hydroArray = null;
    this._framebuffer = null;
    this._primitive = null;
    this._bindGroup = null;
    this._dummy = null;
    this._regions = Array.from({ length: FOAM_FIELD_LEVELS }, () => new Vector4(0, 0, 0, 0));
    this._target = new Vector4();
    this._transform = new Matrix4x4();
    this._dirty = true;
    this._version = 0;
  }
  /** Changes whenever the map is drawn again, for bind groups that only upload on a change */
  get version() {
    return this._version;
  }
  /** Whether there are channels to draw */
  get hasFlow() {
    return !!this._primitive;
  }
  /**
   * Sets the channels, in a space that {@link setTransform} takes to the world; null for none
   * @param geometry - The strips, see {@link WaterFlowGeometry}
   */
  setGeometry(geometry: Nullable<WaterFlowGeometry>) {
    this._primitive?.dispose();
    this._primitive = null;
    if (geometry && geometry.indices.length > 0) {
      const primitive = new Primitive();
      primitive.createAndSetVertexBuffer('position_f32x3', geometry.centers);
      primitive.createAndSetVertexBuffer('tex0_f32x4', geometry.frames);
      primitive.createAndSetVertexBuffer('tex1_f32x4', geometry.flows);
      primitive.createAndSetVertexBuffer('tex2_f32x2', geometry.hydros);
      primitive.createAndSetIndexBuffer(geometry.indices);
      primitive.primitiveType = 'triangle-list';
      primitive.indexCount = geometry.indices.length;
      this._primitive = primitive;
    }
    this._dirty = true;
  }
  /** Sets the transform from the space of the channels to the world */
  setTransform(m: Immutable<Matrix4x4>) {
    if (!this._transform.equalsTo(m as Matrix4x4)) {
      this._transform.set(m as Matrix4x4);
      this._dirty = true;
    }
  }
  /**
   * Places the levels around a point, as the foam field places its own, and draws again those
   * that moved, or all of them when the channels changed
   * @param focusX - World x the levels are centred on
   * @param focusZ - World z the levels are centred on
   * @param size - Side in metres of the finest level, the foam field's
   */
  update(focusX: number, focusZ: number, size: number) {
    if (!this._primitive) {
      if (this._regions.some((r) => r.w > 0)) {
        this._regions.forEach((r) => r.setXYZW(0, 0, 0, 0));
        this._version++;
      }
      return;
    }
    const device = getDevice();
    this.ensureArray(device);
    const program = getDrawProgram(device);
    if (!this._bindGroup) {
      this._bindGroup = device.createBindGroup(program.bindGroupLayouts[0]);
    }
    let drawn = false;
    for (let i = 0; i < FOAM_FIELD_LEVELS; i++) {
      foamFieldLevelRegion(size, i, focusX, focusZ, this._target);
      if (!this._dirty && this._target.equalsTo(this._regions[i])) {
        continue;
      }
      if (!drawn) {
        device.pushDeviceStates();
        drawn = true;
      }
      this._bindGroup.setValue('flWorld', this._transform);
      this._bindGroup.setValue('flRegion', this._target);
      // The engine's convention for drawing into a texture (RenderPass.isAutoFlip)
      this._bindGroup.setValue('flFlip', device.type === 'webgpu' ? -1 : 1);
      this._framebuffer!.setColorAttachmentLayer(0, i);
      this._framebuffer!.setColorAttachmentLayer(1, i);
      device.setFramebuffer(this._framebuffer);
      device.setViewport(null);
      device.setScissor(null);
      device.clearFrameBuffer(Vector4.zero(), null, null);
      device.setProgram(program);
      device.setBindGroup(0, this._bindGroup);
      device.setRenderStates(drawStates);
      this._primitive.draw();
      this._regions[i].set(this._target);
    }
    if (drawn) {
      device.popDeviceStates();
      this._version++;
    }
    this._dirty = false;
  }
  /** Declares the uniforms {@link sample} reads */
  setupUniforms(scope: PBGlobalScope, uniformGroup: number) {
    const pb = scope.$builder;
    scope.flTex = pb.tex2DArray().uniform(uniformGroup);
    for (let i = 0; i < FOAM_FIELD_LEVELS; i++) {
      // (origin x, origin z, cell size, cells; 0 cells for none)
      scope[`flRegion${i}`] = pb.vec4().uniform(uniformGroup);
    }
  }
  /** Sets the uniforms {@link setupUniforms} declared */
  applyBindGroup(bindGroup: BindGroup) {
    bindGroup.setTexture('flTex', this._array ?? this.getDummy(), fetchSampler('clamp_linear_nomip'));
    for (let i = 0; i < FOAM_FIELD_LEVELS; i++) {
      bindGroup.setValue(`flRegion${i}`, this._array ? this._regions[i] : Vector4.zero());
    }
  }
  /**
   * The flow at a world XZ, as vec4(velocity x, velocity z, still height, coverage): the finest
   * level holding the water there answers, blended into the next coarser over the last
   * FLOW_EDGE_BLEND of it. Coverage is 0 away from the water and off the levels, where the velocity
   * is 0.
   */
  sample(scope: PBInsideFunctionScope, xz: PBShaderExp): PBShaderExp {
    const pb = scope.$builder;
    pb.func('flSample', [pb.vec2('xz')], function () {
      this.$l.result = pb.vec4(0);
      // Share of the answer still to come from coarser levels
      this.$l.remaining = pb.float(1);
      for (let i = 0; i < FOAM_FIELD_LEVELS; i++) {
        const r = this[`flRegion${i}`];
        this.$l[`uv${i}`] = pb.div(pb.sub(this.xz, r.xy), pb.max(pb.mul(r.z, r.w), 1e-4));
        const uv = this[`uv${i}`];
        this.$l[`edge${i}`] = pb.min(pb.min(uv.x, uv.y), pb.min(pb.sub(1, uv.x), pb.sub(1, uv.y)));
        const edge = this[`edge${i}`];
        this.$if(
          pb.and(pb.greaterThan(this.remaining, 0), pb.and(pb.greaterThan(r.w, 0), pb.greaterThan(edge, 0))),
          function () {
            this.$l.texel = pb.textureArraySampleLevel(this.flTex, uv, i, 0);
            this.$if(pb.greaterThan(this.texel.w, FLOW_MIN_WEIGHT), function () {
              this.$l.w = pb.mul(this.remaining, pb.smoothStep(0, FLOW_EDGE_BLEND, edge));
              this.result = pb.add(
                this.result,
                pb.mul(pb.vec4(pb.div(this.texel.xyz, this.texel.w), 1), this.w)
              );
              this.remaining = pb.sub(this.remaining, this.w);
            });
          }
        );
      }
      this.$return(this.result);
    });
    return scope.flSample(xz) as PBShaderExp;
  }
  /** Declares the uniforms {@link sampleHydro} reads besides those of {@link setupUniforms} */
  setupHydroUniforms(scope: PBGlobalScope, uniformGroup: number) {
    const pb = scope.$builder;
    scope.flHydroTex = pb.tex2DArray().uniform(uniformGroup);
  }
  /** Sets the uniforms {@link setupHydroUniforms} declared */
  applyHydroBindGroup(bindGroup: BindGroup) {
    bindGroup.setTexture(
      'flHydroTex',
      this._hydroArray ?? this.getDummy(),
      fetchSampler('clamp_linear_nomip')
    );
  }
  /**
   * The flow's Froude number at a world XZ, how its flows differ there, the mean depth and the
   * coverage, as vec4: levels as {@link sample}. The difference is the variance of the velocities
   * of the channels that overlap there, in m²/s²: 0 within one channel, growing where a tributary
   * meets its outlet with another speed or heading.
   */
  sampleHydro(scope: PBInsideFunctionScope, xz: PBShaderExp): PBShaderExp {
    const pb = scope.$builder;
    pb.func('flSampleHydro', [pb.vec2('xz')], function () {
      this.$l.result = pb.vec4(0);
      this.$l.remaining = pb.float(1);
      for (let i = 0; i < FOAM_FIELD_LEVELS; i++) {
        const r = this[`flRegion${i}`];
        this.$l[`uv${i}`] = pb.div(pb.sub(this.xz, r.xy), pb.max(pb.mul(r.z, r.w), 1e-4));
        const uv = this[`uv${i}`];
        this.$l[`edge${i}`] = pb.min(pb.min(uv.x, uv.y), pb.min(pb.sub(1, uv.x), pb.sub(1, uv.y)));
        const edge = this[`edge${i}`];
        this.$if(
          pb.and(pb.greaterThan(this.remaining, 0), pb.and(pb.greaterThan(r.w, 0), pb.greaterThan(edge, 0))),
          function () {
            this.$l.texel = pb.textureArraySampleLevel(this.flTex, uv, i, 0);
            this.$if(pb.greaterThan(this.texel.w, FLOW_MIN_WEIGHT), function () {
              this.$l.hydro = pb.div(pb.textureArraySampleLevel(this.flHydroTex, uv, i, 0), this.texel.w);
              this.$l.mean = pb.div(this.texel.xy, this.texel.w);
              this.$l.w = pb.mul(this.remaining, pb.smoothStep(0, FLOW_EDGE_BLEND, edge));
              this.result = pb.add(
                this.result,
                pb.mul(
                  pb.vec4(
                    this.hydro.x,
                    pb.max(pb.sub(this.hydro.y, pb.dot(this.mean, this.mean)), 0),
                    this.hydro.z,
                    1
                  ),
                  this.w
                )
              );
              this.remaining = pb.sub(this.remaining, this.w);
            });
          }
        );
      }
      this.$return(this.result);
    });
    return scope.flSampleHydro(xz) as PBShaderExp;
  }
  /** The water's velocity at a world XZ, vec2 in metres per second; 0 away from the water */
  velocity(scope: PBInsideFunctionScope, xz: PBShaderExp): PBShaderExp {
    return this.sample(scope, xz).xy;
  }
  protected onDispose() {
    super.onDispose();
    this._primitive?.dispose();
    this._primitive = null;
    this._framebuffer?.dispose();
    this._framebuffer = null;
    this._array?.dispose();
    this._array = null;
    this._hydroArray?.dispose();
    this._hydroArray = null;
    this._bindGroup?.dispose();
    this._bindGroup = null;
    this._dummy?.dispose();
    this._dummy = null;
  }
  private ensureArray(device: AbstractDevice) {
    if (this._array) {
      return;
    }
    this._array = device.createTexture2DArray(
      'rgba16f',
      FOAM_FIELD_CELLS,
      FOAM_FIELD_CELLS,
      FOAM_FIELD_LEVELS,
      {
        mipmapping: false
      }
    )!;
    this._array.name = '@WaterFlowMap';
    this._hydroArray = device.createTexture2DArray(
      'rgba16f',
      FOAM_FIELD_CELLS,
      FOAM_FIELD_CELLS,
      FOAM_FIELD_LEVELS,
      {
        mipmapping: false
      }
    )!;
    this._hydroArray.name = '@WaterFlowMapHydro';
    this._framebuffer = device.createFrameBuffer([this._array, this._hydroArray], null);
    this._regions.forEach((r) => r.setXYZW(0, 0, 0, 0));
    this._dirty = true;
  }
  private getDummy() {
    if (!this._dummy) {
      this._dummy = getDevice().createTexture2DArray('rgba16f', 1, 1, 1, { mipmapping: false })!;
    }
    return this._dummy;
  }
}
