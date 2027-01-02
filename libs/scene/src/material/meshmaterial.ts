import type {
  BindGroup,
  FaceMode,
  PBFunctionScope,
  PBInsideFunctionScope,
  PBShaderExp,
  RenderStateSet
} from '@zephyr3d/device';
import { ProgramBuilder } from '@zephyr3d/device';
import {
  MaterialVaryingFlags,
  QUEUE_OPAQUE,
  QUEUE_TRANSPARENT,
  RENDER_PASS_TYPE_DEPTH,
  RENDER_PASS_TYPE_LIGHT,
  RENDER_PASS_TYPE_OBJECT_COLOR,
  RENDER_PASS_TYPE_SHADOWMAP,
  RENDER_PASS_TYPE_VOXELIZE,
  RENDER_PASS_TYPE_CAPTURE,
  STENCIL_BIT_SSR_RECEIVER
} from '../values';
import { Material } from './material';
import type { DepthPass } from '../render';
import type { EnvProbeSample } from '../render/envlight';
import { type DrawContext, type ShadowMapPass } from '../render';
import { encodeNormalizedFloatToRGBA } from '../shaders/misc';
import { interleavedGradientNoise } from '../shaders/noise';
import { storeVoxelMaterial } from '../shaders/gi';
import { ShaderHelper, SURFACE_CAPTURE_PARAMS } from './shader/helper';
import type { Clonable, Immutable, Nullable } from '@zephyr3d/base';
import { Vector2, Vector3, Vector4, applyMixins, DRef, DEPTH_COMPARE_DEFAULT } from '@zephyr3d/base';
import { RenderBundleWrapper } from '../render/renderbundle_wrapper';
import { getEngine } from '../app/api';

/**
 * Blending mode for mesh materials.
 *
 * - `none`: No blending (opaque).
 * - `blend`: Standard alpha blending (srcAlpha, 1 - srcAlpha).
 * - `additive`: Additive blending (1, 1), commonly for glow/FX.
 *
 * May be combined with alpha-to-coverage and alpha test.
 * @public
 */
export type BlendMode = 'none' | 'blend' | 'additive';

/**
 * Extracts the return type of a mixin function.
 * @public
 */
export type ExtractMixinReturnType<M> = M extends (target: infer A) => infer R ? R : never;

/**
 * Produces the intersection type of multiple mixins’ return types.
 * @public
 */
export type ExtractMixinType<M> = M extends [infer First]
  ? ExtractMixinReturnType<First>
  : M extends [infer First, ...infer Rest]
    ? ExtractMixinReturnType<First> & ExtractMixinType<[...Rest]>
    : never;

/**
 * Apply material mixins to a target material class.
 *
 * Useful for composing optional capabilities (e.g., base color, normal map, PBR terms).
 *
 * @param target - The material class (constructor or prototype).
 * @param mixins - One or more mixin functions.
 * @returns The target class augmented with the mixins (intersection type).
 *
 * @example
 * class MyMaterial extends MeshMaterial \{\}
 * const Mixed = applyMaterialMixins(MyMaterial, WithBaseColor, WithNormalMap);
 * const m = new Mixed();
 * @public
 */
export function applyMaterialMixins<M extends ((target: any) => any)[], T>(target: T, ...mixins: M) {
  return applyMixins(target, ...mixins);
}

let FEATURE_ALPHATEST = 0;
let FEATURE_ALPHABLEND = 0;
let FEATURE_CULLMODE = 0;
let FEATURE_ALPHATOCOVERAGE = 0;
let FEATURE_ALPHADITHER = 0;
let FEATURE_DISABLE_TAA = 0;
let FEATURE_TRANSPARENT_MOTION_VECTOR = 0;
let FEATURE_RECEIVE_SSR = 0;

/** The global holding what {@link MeshMaterial.setSSRSpecularOcclusion} sets */
const SSR_SPECULAR_OCCLUSION = 'zSSRSpecularOcclusion';
/** The globals holding what {@link MeshMaterial.setSceneBehind} sets */
const SCENE_BEHIND_COLOR = 'zSceneBehindColor';
const SCENE_BEHIND_COVERAGE = 'zSceneBehindCoverage';

/**
 * Instance uniform data type
 * @public
 */
export type InstanceUniformType = 'float' | 'vec2' | 'vec3' | 'vec4' | 'rgb' | 'rgba';

/**
 * Base class for mesh materials.
 *
 * Key responsibilities:
 * - Defines feature-based shader variants (alpha test, blending, alpha-to-coverage, TAA toggle, etc.).
 * - Provides a material instancing mechanism (per-instance uniforms via a shared core material).
 * - Implements the base shader scaffolding for multiple render passes (LIGHT, DEPTH, OBJECT_COLOR, SHADOWMAP).
 * - Updates render states depending on pass and features (blending, depth, culling).
 * - Submits material uniforms and cooperates with OIT/TAA/SSR/motion vectors.
 *
 * Variant system:
 * - Features are stored in `_featureStates` and hashed into `_createHash()`.
 * - Changing features calls `useFeature(...)` which triggers `optionChanged(true)` to rebuild programs.
 *
 * Instancing:
 * - `defineInstanceUniform` registers per-instance fields with packed layout.
 * - `createInstance()` returns a lightweight instance that shares the core’s GPU programs and updates
 *   instance uniform buffer only. This improves batching/instancing support.
 *
 * Shader hooks:
 * - `vertexShader(scope)` and `fragmentShader(scope)` provide per-pass hook points to implement the
 *   material’s vertex/fragment logic. The base class wires up common I/O (skin, morph, instancing).
 * - `outputFragmentColor(...)` centralizes final color output across passes, handling OIT and alpha ops.
 *
 * Render states and queues:
 * - `updateRenderStates(...)` sets depth/blend/cull states based on blending, alpha-to-coverage,
 *   depth equality optimizations, pass type, and optional OIT overrides.
 * - `getQueueType()` chooses between opaque and transparent queues.
 *
 * Extending:
 * - Override `vertexShader`, `fragmentShader`, and optionally `outputFragmentColor`.
 * - Override `supportLighting`, `isTransparentPass`, `needFragmentColor`, etc., as needed.
 * - Use `uniformChanged()` when changing uniform-only values that do not alter shader variants.
 * - Use `useFeature()` when toggling options that affect shader variants.
 *
 * @public
 */
export class MeshMaterial extends Material implements Clonable<MeshMaterial> {
  private static readonly SHADER_VERSION = 3;
  /**
   * Registered instance uniforms for this material class.
   *
   * Each entry defines property name, type, and packed offset (float-aligned).
   * @internal
   */
  static INSTANCE_UNIFORMS: { prop: string; type: InstanceUniformType; offset: number; name: string }[] = [];
  /**
   * Next free feature index for subclasses to define their own feature toggles.
   * @internal
   */
  static NEXT_FEATURE_INDEX = 3;
  /**
   * Built-in per-instance uniform: object color (rgba), used for GPU picking/object-ID pass.
   * @internal
   */
  static OBJECT_COLOR_UNIFORM = this.defineInstanceUniform('objectColor', 'rgba');
  /**
   * Built-in per-instance uniform: opacity (float), used in transparent passes.
   * @internal
   */
  static OPACITY_UNIFORM = this.defineInstanceUniform('opacity', 'float', 'Opacity');
  /** @internal Feature state array (indexed by feature indices). */
  private _featureStates: unknown[];
  /** @internal Alpha test cutoff in [0, 1]. */
  private _alphaCutoff: number;
  /** @internal Whether alpha-test uses temporal dither coverage. */
  private _alphaDither: boolean;
  /** @internal Blending mode. */
  private _blendMode: BlendMode;
  /** @internal Whether transparent materials cast shadow through a masked shadow-only path. */
  private _transparentShadowCaster: boolean;
  /** @internal Alpha cutoff used by the shadow-only masked caster path. */
  private _shadowAlphaCutoff: number;
  /** @internal Face culling mode. */
  private _cullMode: FaceMode;
  /** @internal Opacity in [0, 1]. */
  private _opacity: number;
  /** @internal Whether screen-space reflections resolve this surface's reflection. */
  private _receiveSSR: boolean;
  /**
   * @internal TAA strength in [0, 1], where higher value typically means stronger accumulation
   * (here used inversely when mapping to motion vector output).
   */
  private _taaStrength: number;
  /** @internal Per-object color for object picking pass. */
  private _objectColor: Immutable<Vector4>;
  /** @internal Last draw context used for shader creation. */
  private _ctx: Nullable<DrawContext>;
  /** @internal Current material pass index during program building. */
  private _materialPass: number;
  /**
   * Create a MeshMaterial with default opaque settings.
   *
   * Defaults:
   * - `blendMode = 'none'`
   * - `cullMode = 'back'`
   * - `opacity = 1`
   * - `alphaCutoff = 0`
   * - `taaStrength = 1 - 1/16`
   */
  constructor() {
    super();
    this._featureStates = [];
    this._alphaCutoff = 0;
    this._alphaDither = false;
    this._blendMode = 'none';
    this._transparentShadowCaster = false;
    this._shadowAlphaCutoff = 0.5;
    this._cullMode = 'back';
    this._opacity = 1;
    this._receiveSSR = true;
    this._taaStrength = 1 - 1 / 16;
    this._objectColor = Vector4.one();
    this._ctx = null;
    this._materialPass = -1;
    this.useFeature(FEATURE_ALPHABLEND, this._blendMode);
    this.useFeature(FEATURE_ALPHADITHER, this._alphaDither);
    this.useFeature(FEATURE_CULLMODE, this._cullMode);
    this.useFeature(FEATURE_RECEIVE_SSR, this._receiveSSR);
  }
  /**
   * Create a shallow clone of this material.
   * Subclasses should override to copy custom fields.
   */
  clone() {
    const other = new MeshMaterial();
    other.copyFrom(this);
    return other;
  }
  /**
   * Copy common MeshMaterial properties from another material.
   * Call `super.copyFrom(other)` first when overriding in subclasses.
   *
   * @param other - Source material.
   */
  copyFrom(other: this) {
    super.copyFrom(other);
    this.alphaCutoff = other.alphaCutoff;
    this.alphaDither = other.alphaDither;
    this.blendMode = other.blendMode;
    this.transparentShadowCaster = other.transparentShadowCaster;
    this.shadowAlphaCutoff = other.shadowAlphaCutoff;
    this.cullMode = other.cullMode;
    this.receiveSSR = other.receiveSSR;
    this.opacity = other.opacity;
    this.objectColor = other.objectColor;
  }
  /**
   * Capture the active draw context for both cached and freshly-built program paths.
   *
   * The shader-building hooks access `this.drawContext`, but uniform application may also
   * consult it on subsequent frames when the GPU program is reused from cache. Updating it
   * here keeps material mixins in sync even when `createProgram()` is skipped.
   *
   * @param ctx - Current draw context.
   * @returns Whether material preparation succeeded.
   */
  apply(ctx: DrawContext) {
    this._ctx = ctx;
    this._materialPass = -1;
    return super.apply(ctx);
  }
  /**
   * Mark uniform-only changes so uniforms are re-uploaded on next apply, without
   * rebuilding shader programs.
   */
  uniformChanged() {
    this.optionChanged(false);
  }
  /**
   * Define a new feature bit/index for shader variants.
   * Subclasses may use this to add their own switches.
   */
  static defineFeature() {
    const val = this.NEXT_FEATURE_INDEX;
    this.NEXT_FEATURE_INDEX++;
    return val;
  }
  /** @internal Helper: get number of scalar components for a given instance uniform type. */
  private static getNumComponents(type: InstanceUniformType) {
    if (type === 'float') {
      return 1;
    }
    if (type === 'vec2') {
      return 2;
    }
    if (type === 'rgb' || type === 'vec3') {
      return 3;
    }
    if (type === 'rgba' || type === 'vec4') {
      return 4;
    }
    return 0;
  }
  /**
   * Define a per-instance uniform for this class.
   *
   * Returns a compact index encoding the vector index and component offset, which can be
   * used in shader code via `getInstancedUniform(...)`.
   *
   * @param prop - Property name exposed on instances.
   * @param type - Uniform data type.
   * @returns Encoded index for use in `getInstancedUniform`.
   *
   * @throws If the property is already defined or type is invalid.
   */
  static defineInstanceUniform(prop: string, type: InstanceUniformType, name = '') {
    if (this.INSTANCE_UNIFORMS.findIndex((val) => val.prop === prop) >= 0) {
      throw new Error(`${this.name}.defineInstanceUniform(): ${prop} was already defined`);
    }
    const numComponents = this.getNumComponents(type);
    if (numComponents === 0) {
      throw new Error(`${this.name}.defineInstanceUniform(): invalid uniform type ${type}`);
    }
    let index = this.INSTANCE_UNIFORMS.length;
    let offset = 0;
    if (this.INSTANCE_UNIFORMS.length > 0) {
      const lastUniform = this.INSTANCE_UNIFORMS[this.INSTANCE_UNIFORMS.length - 1];
      const finalOffset = (lastUniform.offset + 4) & ~3;
      offset = finalOffset;
      for (let i = 0; i < this.INSTANCE_UNIFORMS.length; i++) {
        const offset1 = this.INSTANCE_UNIFORMS[i].offset;
        const numComps1 = this.getNumComponents(this.INSTANCE_UNIFORMS[i].type);
        const offset2 =
          i === this.INSTANCE_UNIFORMS.length - 1 ? finalOffset : this.INSTANCE_UNIFORMS[i + 1].offset;
        if (offset1 + numComps1 + numComponents <= offset2) {
          index = i + 1;
          offset = offset1 + numComps1;
          if (offset + numComponents === offset2) {
            break;
          }
        }
      }
    }
    this.INSTANCE_UNIFORMS = this.INSTANCE_UNIFORMS.slice();
    this.INSTANCE_UNIFORMS.splice(index, 0, { prop, offset, type, name });
    return (offset << 2) | (numComponents - 1);
  }
  /**
   * Fragment-stage hook for materials that know their own ambient occlusion without a texture,
   * such as procedural grass darkening toward the root.
   *
   * Lit materials multiply it into the occlusion of the indirect (environment) lighting, on top of
   * the occlusion texture when there is one. Called inside the lighting functions of the fragment
   * shader, where varyings are readable.
   *
   * @param _scope - Current fragment shader scope
   * @returns Occlusion factor in [0, 1] (float), or null for none
   */
  getAmbientOcclusionFactor(_scope: PBInsideFunctionScope): Nullable<PBShaderExp> {
    return null;
  }
  /**
   * Fragment-stage hook for thin two-sided surfaces lit through from behind, such as leaves and
   * grass blades.
   *
   * @param _scope - Current fragment shader scope
   * @returns Subsurface color (vec3), or null for a surface that lets no light through
   */
  getSubsurfaceColor(_scope: PBInsideFunctionScope): Nullable<PBShaderExp> {
    return null;
  }
  /**
   * Fragment-stage hook for materials that read the probe volume ahead of the fragments, once for
   * many of them, instead of each fragment walking it: the irradiance and sky visibility the
   * indirect lighting takes, as {@link EnvironmentLighting.sampleProbes} returns them, with the
   * irradiance at the back too for a material lit through from behind.
   *
   * Called inside the lighting functions. Return null where the volume does not cover the draw
   * (see getProbeVolumeForDraw), as the fragment's own walk would find nothing there either.
   *
   * @param _scope - Current fragment shader scope
   * @param _viewVec - Unit vector from the fragment toward the viewer
   * @returns The sample, or null for the fragment to walk the volume itself
   */
  getProbeSample(_scope: PBInsideFunctionScope, _viewVec: PBShaderExp): Nullable<EnvProbeSample> {
    return null;
  }
  /**
   * Read an encoded per-instance uniform in shader code.
   *
   * Encoded index packs: vector index, component offset, and component count.
   *
   * @param scope - Inside-function shader scope.
   * @param uniformIndex - Encoded index from `defineInstanceUniform`.
   * @returns The shader expression reading the selected components.
   */
  getInstancedUniform(scope: PBInsideFunctionScope, uniformIndex: number) {
    const pb = scope.$builder;
    const instanceID = scope.$builtins.instanceIndex;
    const uniformName = ShaderHelper.getInstanceDataUniformName();
    const strideName = ShaderHelper.getInstanceDataStrideUniformName();
    const offsetName = ShaderHelper.getInstanceDataOffsetUniformName();
    const numComponents = (uniformIndex & 3) + 1;
    const vecIndex = uniformIndex >> 4;
    const vecOffset = (uniformIndex >> 2) & 3;
    const u = scope[uniformName].at(
      pb.add(
        pb.mul(scope[strideName], instanceID),
        ShaderHelper.MATERIAL_INSTANCE_DATA_OFFSET + vecIndex,
        scope[offsetName]
      )
    );
    const m = ['x', 'y', 'z', 'w'].slice(vecOffset, vecOffset + numComponents).join('');
    return u[m] as PBShaderExp;
  }
  /**
   * Get the list of per-instance uniforms for this material class.
   */
  getInstancedUniforms() {
    return (this.constructor as typeof MeshMaterial).INSTANCE_UNIFORMS;
  }
  /**
   * Create a material instance (preferred for GPU instancing).
   *
   * - When instancing is unsupported, falls back to cloning.
   * - Otherwise, returns a proxy instance that shares GPU programs and
   *   stores per-instance uniforms in a compact Float32Array.
   *
   * The returned instance:
   * - Exposes properties defined by `defineInstanceUniform` with getter/setter
   *   that read/write the packed buffer and notify `RenderBundleWrapper`.
   * - Delegates methods to the core material via prototype chain.
   */
  createInstance(): this {
    if (this.$isInstance) {
      return this.coreMaterial.createInstance() as this;
    }
    if (!this.supportInstancing()) {
      return this.clone() as this;
    }
    const instanceUniforms = this.getInstancedUniforms();
    const uniformsHolder =
      instanceUniforms.length > 0
        ? new Float32Array((instanceUniforms[instanceUniforms.length - 1].offset + 4) & ~3)
        : null;
    const instance = {} as any;
    const that = this;
    const coreMaterial = new DRef(that);
    let disposed = false;
    instance.isBatchable = () => true;
    instance.dispose = () => {
      if (!disposed) {
        disposed = true;
        coreMaterial.dispose();
      }
    };
    instance.$instanceUniforms = uniformsHolder;
    instance.$isInstance = true;
    Object.defineProperty(instance, 'coreMaterial', {
      get: function () {
        return coreMaterial.get();
      }
    });

    // Copy original uniform values
    for (let i = 0; i < instanceUniforms.length; i++) {
      const { prop, offset, type } = instanceUniforms[i];
      const value = that[prop as keyof typeof that];
      switch (type) {
        case 'float': {
          uniformsHolder![offset] = Number(value);
          Object.defineProperty(instance, prop, {
            get() {
              return uniformsHolder![offset];
            },
            set(value) {
              uniformsHolder![offset] = value;
              RenderBundleWrapper.materialUniformsChanged(instance);
            }
          });
          break;
        }
        case 'vec2': {
          if (!(value instanceof Vector2)) {
            throw new Error(`Instance uniform property ${prop} must be of type Vector2`);
          }
          uniformsHolder![offset] = value.x;
          uniformsHolder![offset + 1] = value.y;
          Object.defineProperty(instance, prop, {
            get() {
              return new Vector2(uniformsHolder![offset], uniformsHolder![offset + 1]);
            },
            set(value) {
              if (!(value instanceof Vector2)) {
                throw new Error(`Instance uniform property ${prop} must be of type Vector2`);
              }
              uniformsHolder![offset] = value.x;
              uniformsHolder![offset + 1] = value.y;
              RenderBundleWrapper.materialUniformsChanged(instance);
            }
          });
          break;
        }
        case 'vec3':
        case 'rgb': {
          if (!(value instanceof Vector3)) {
            throw new Error(`Instance uniform property ${prop} must be of type Vector3`);
          }
          uniformsHolder![offset] = value.x;
          uniformsHolder![offset + 1] = value.y;
          uniformsHolder![offset + 2] = value.z;
          Object.defineProperty(instance, prop, {
            get() {
              return new Vector3(
                uniformsHolder![offset],
                uniformsHolder![offset + 1],
                uniformsHolder![offset + 2]
              );
            },
            set(value) {
              if (!(value instanceof Vector3)) {
                throw new Error(`Instance uniform property ${prop} must be of type Vector3`);
              }
              uniformsHolder![offset] = value.x;
              uniformsHolder![offset + 1] = value.y;
              uniformsHolder![offset + 2] = value.z;
              RenderBundleWrapper.materialUniformsChanged(instance);
            }
          });
          break;
        }
        case 'vec4':
        case 'rgba': {
          if (!(value instanceof Vector4)) {
            throw new Error(`Instance uniform property ${prop} must be of type Vector4`);
          }
          uniformsHolder![offset] = value.x;
          uniformsHolder![offset + 1] = value.y;
          uniformsHolder![offset + 2] = value.z;
          uniformsHolder![offset + 3] = value.w;
          Object.defineProperty(instance, prop, {
            get() {
              return new Vector4(
                uniformsHolder![offset],
                uniformsHolder![offset + 1],
                uniformsHolder![offset + 2],
                uniformsHolder![offset + 3]
              );
            },
            set(value) {
              if (!(value instanceof Vector4)) {
                throw new Error(`Instance uniform property ${prop} must be of type Vector4`);
              }
              uniformsHolder![offset] = value.x;
              uniformsHolder![offset + 1] = value.y;
              uniformsHolder![offset + 2] = value.z;
              uniformsHolder![offset + 3] = value.w;
              RenderBundleWrapper.materialUniformsChanged(instance);
            }
          });
          break;
        }
      }
    }
    Object.setPrototypeOf(instance, that);
    getEngine().resourceManager.trackMaterialReference(
      instance as this,
      getEngine().resourceManager.getAssetId(that.coreMaterial)
    );
    return instance as this;
  }
  /**
   * Draw context captured during program creation, available inside shader hooks.
   *
   * @returns The last `DrawContext` used to build or apply this material.
   */
  get drawContext() {
    return this._ctx!;
  }
  /**
   * Current material pass index during program building.
   * Typically used inside shader hooks to select per-pass logic.
   *
   * @returns The active pass index while building the program, or -1 when idle.
   */
  get pass() {
    return this._materialPass;
  }
  /**
   * Alpha test cutoff in [0, 1].
   * - 0 disables alpha testing.
   * - \> 0 discards fragments with alpha \< cutoff.
   * Changing this marks uniforms dirty (no shader rebuild).
   */
  get alphaCutoff() {
    return this._alphaCutoff;
  }
  set alphaCutoff(val) {
    if (this._alphaCutoff !== val) {
      this.useFeature(FEATURE_ALPHATEST, val > 0);
      this._alphaCutoff = val;
      this.uniformChanged();
    }
  }
  /**
   * Whether alpha clipping uses frame-varying dither coverage.
   * - Effective only when alpha cutoff is enabled.
   * - Intended for masked materials (blendMode='none') to emulate soft transparency with TAA.
   */
  get alphaDither() {
    return this._alphaDither;
  }
  set alphaDither(val) {
    if (this._alphaDither !== !!val) {
      this._alphaDither = !!val;
      this.useFeature(FEATURE_ALPHADITHER, this._alphaDither);
    }
  }
  /**
   * Whether TAA is disabled for this material.
   * - When true, motion vectors encode a large sentinel to skip TAA accumulation.
   * - Managed via an internal feature toggle.
   */
  get TAADisabled() {
    return !!this.featureUsed(FEATURE_DISABLE_TAA);
  }
  set TAADisabled(val) {
    this.useFeature(FEATURE_DISABLE_TAA, !!val);
  }
  /**
   * Whether a blended material contributes motion vectors.
   *
   * @remarks
   * Off by default, and only meaningful with `blendMode !== 'none'`: blended
   * geometry is normally absent from the prepass, so it writes no velocity and a
   * temporal filter reprojects it with whatever is behind it. Turning this on
   * makes it write its own velocity in the motion-vector-only pass over the
   * transparent queue; otherwise it writes its {@link MeshMaterial.TAAStrength}
   * there and nothing else.
   *
   * Right for geometry that is dense enough to own its pixels - hair, foliage
   * cards - where one velocity per pixel is a fair summary. Wrong for genuinely
   * see-through surfaces such as glass, where the background's own velocity is
   * the one that should survive, which is why this is opt-in.
   */
  get transparentMotionVector() {
    return !!this.featureUsed(FEATURE_TRANSPARENT_MOTION_VECTOR);
  }
  set transparentMotionVector(val) {
    this.useFeature(FEATURE_TRANSPARENT_MOTION_VECTOR, !!val);
  }
  /**
   * TAA strength in [0, 1]: how much of each pixel the temporal filter takes from the earlier
   * frames, the rest coming from the current one. 1 - 1/16 by default.
   *
   * @remarks
   * Lower values keep fast or tiny things from being smeared or thinned out by the filter, at
   * the cost of more shimmer. On a blended material without
   * {@link MeshMaterial.transparentMotionVector} it applies to the pixels the material covers,
   * whatever is behind them, and only ever lowers the strength there: small moving particles,
   * which the filter would otherwise fade into the background, stay visible at 0.5 or lower, 0.5
   * taking half of the current frame.
   */
  get TAAStrength() {
    return this._taaStrength;
  }
  set TAAStrength(val) {
    val = val > 1 ? 1 : val < 0 ? 0 : val;
    if (this._taaStrength !== val) {
      this._taaStrength = val;
      this.uniformChanged();
    }
  }
  /**
   * Alpha-to-coverage toggle.
   * - Useful to approximate transparency for MSAA targets.
   * - Managed as a shader feature; toggling rebuilds variants.
   */
  get alphaToCoverage() {
    return !!this.featureUsed(FEATURE_ALPHATOCOVERAGE);
  }
  set alphaToCoverage(val) {
    this.useFeature(FEATURE_ALPHATOCOVERAGE, !!val);
  }
  /**
   * Blending mode of this material.
   * - 'none' for opaque, 'blend' for standard alpha, 'additive' for emissive FX.
   * - Changing the mode toggles an internal feature and rebuilds variants.
   */
  get blendMode() {
    return this._blendMode;
  }
  set blendMode(val) {
    if (this._blendMode !== val) {
      this._blendMode = val;
      this.useFeature(FEATURE_ALPHABLEND, this._blendMode);
    }
  }
  /**
   * Whether transparent visible materials cast shadow through a masked shadow-only path.
   * - Visible rendering stays blended.
   * - Shadow-map rendering is treated like a cutout material using `shadowAlphaCutoff`.
   */
  get transparentShadowCaster() {
    return this._transparentShadowCaster;
  }
  set transparentShadowCaster(val) {
    if (this._transparentShadowCaster !== !!val) {
      this._transparentShadowCaster = !!val;
      this.optionChanged(true);
    }
  }
  /**
   * Alpha cutoff used by the shadow-only masked caster path.
   */
  get shadowAlphaCutoff() {
    return this._shadowAlphaCutoff;
  }
  set shadowAlphaCutoff(val) {
    val = val > 1 ? 1 : val < 0 ? 0 : val;
    if (this._shadowAlphaCutoff !== val) {
      this._shadowAlphaCutoff = val;
      this.uniformChanged();
    }
  }
  /**
   * Face culling mode: 'none' | 'front' | 'back'.
   * - Does not force shader rebuild; affects rasterizer state.
   */
  get cullMode() {
    return this._cullMode;
  }
  set cullMode(val) {
    if (this._cullMode !== val) {
      this._cullMode = val;
      this.useFeature(FEATURE_CULLMODE, this._cullMode);
    }
  }
  /**
   * The faces that are culled when the surface is drawn: those of {@link MeshMaterial.cullMode},
   * unless the surface is of a kind that has to be seen from both sides.
   *
   * @internal
   */
  getDrawnCullMode(): FaceMode {
    return this._cullMode;
  }
  /**
   * Whether screen-space reflections resolve this surface's reflection of its
   * surroundings, when the camera has SSR on. Default `true`.
   *
   * @remarks
   * Only opaque materials whose shading has a split-sum environment specular term
   * (the PBR materials) can receive SSR; elsewhere this has no effect. Turning it off
   * keeps the surface's own environment reflection, and a frame in which no visible
   * surface receives SSR skips the effect altogether.
   */
  get receiveSSR() {
    return this._receiveSSR;
  }
  set receiveSSR(val) {
    if (this._receiveSSR !== !!val) {
      this._receiveSSR = !!val;
      this.useFeature(FEATURE_RECEIVE_SSR, this._receiveSSR);
    }
  }
  /**
   * Whether the shading of this material has a split-sum environment specular term
   * that screen-space reflections can stand in for. Overridden by the lighting
   * models that do.
   * @internal
   */
  supportsSSR(): boolean {
    return false;
  }
  /**
   * Whether this material receives screen-space reflections wherever SSR runs,
   * independent of the pass: what the render queue asks to decide whether a frame
   * needs the effect at all.
   * @internal
   */
  isSSRReceiver(): boolean {
    return this._receiveSSR && this.supportsSSR() && !this.needSceneColor() && !this.isTransparentPass(0);
  }
  /**
   * Whether screen-space reflections resolve this surface's reflection in the given
   * pass. When they do, the surface leaves its environment specular out of the
   * scene colour, writes its BRDF term to the roughness target and sets
   * {@link STENCIL_BIT_SSR_RECEIVER}; the reflection effect adds the reflection back.
   * All three follow from this one answer so they cannot disagree.
   * @internal
   */
  receivesSSR(ctx: DrawContext, pass: number): boolean {
    return (
      !!(ctx.materialFlags & MaterialVaryingFlags.SCENE_STORE_ROUGHNESS) &&
      ctx.renderPass?.type === RENDER_PASS_TYPE_LIGHT &&
      !ctx.lightBlending &&
      this._receiveSSR &&
      this.supportsSSR() &&
      !this.needSceneColor() &&
      !this.isTransparentPass(pass, ctx)
    );
  }
  /**
   * Hands screen-space reflections the occlusion of the environment's specular
   * reflection at the fragment, which a receiver (see {@link MeshMaterial.receivesSSR})
   * leaves out of the scene colour together with the reflection: the effect darkens the
   * environment it falls back to where its rays miss alike. Carried in the alpha of the
   * scene normal, 1 (no occlusion) unless set. Call it anywhere in the fragment shader
   * before {@link MeshMaterial.outputFragmentColor}, inside the lighting functions too.
   * @internal
   */
  setSSRSpecularOcclusion(scope: PBInsideFunctionScope, occlusion: PBShaderExp) {
    const pb = scope.$builder;
    const global = pb.getGlobalScope();
    if (!global[SSR_SPECULAR_OCCLUSION]) {
      // Global declarations precede every function in the generated source
      global[SSR_SPECULAR_OCCLUSION] = pb.float(1);
    }
    scope[SSR_SPECULAR_OCCLUSION] = occlusion;
  }
  /**
   * Hands the output what is seen of the scene behind the surface. The colour given to
   * {@link MeshMaterial.outputFragmentColor} is then the surface's own. The scene behind has all
   * of the fog up to the camera already, so only what the surface covers of it takes the fog in
   * front of the surface. Call it in the first light pass, anywhere in the fragment shader before
   * the output, inside the lighting functions too.
   *
   * @param scope - Current shader scope
   * @param color - vec3: the scene behind, times the share of it that passes the surface
   * @param coverage - vec3: one less that share
   * @internal
   */
  setSceneBehind(scope: PBInsideFunctionScope, color: PBShaderExp, coverage: PBShaderExp) {
    const pb = scope.$builder;
    const global = pb.getGlobalScope();
    if (!global[SCENE_BEHIND_COLOR]) {
      global[SCENE_BEHIND_COLOR] = pb.vec3(0);
      global[SCENE_BEHIND_COVERAGE] = pb.vec3(1);
    }
    scope[SCENE_BEHIND_COLOR] = color;
    scope[SCENE_BEHIND_COVERAGE] = coverage;
  }
  /**
   * Material opacity in [0, 1].
   * - Used in transparent passes. Changing marks uniforms dirty only.
   */
  get opacity() {
    return this._opacity;
  }
  set opacity(val) {
    val = val < 0 ? 0 : val > 1 ? 1 : val;
    if (this._opacity !== val) {
      this._opacity = val;
      this.uniformChanged();
    }
  }
  /**
   * Per-object color used for GPU picking/object-ID pass.
   * - Changing marks uniforms dirty only.
   */
  get objectColor(): Immutable<Vector4> {
    return this._objectColor;
  }
  set objectColor(val: Immutable<Vector4>) {
    if (val !== this._objectColor) {
      this._objectColor = val;
      // Uniforms only: the look is unchanged, so voxelized material caches stay valid
      this.optionChanged(false, false);
    }
  }
  /**
   * Whether this material responds to scene lighting.
   * Override to return false for unlit materials.
   *
   * @returns True if lighting affects this material; otherwise false.
   */
  supportLighting(): boolean {
    return false;
  }
  /**
   * Returns the effective blend mode for the current pass.
   * Transparent-shadow-caster materials stay blended in visible passes, but become masked in shadow passes.
   */
  protected getEffectiveBlendMode(pass: number, ctx?: DrawContext): BlendMode {
    if (
      ctx &&
      this.useTransparentShadowCasterForPass(ctx.renderPass?.type) &&
      this.featureUsed<BlendMode>(FEATURE_ALPHABLEND) !== 'none'
    ) {
      return 'none';
    }
    // The prepass records depth and velocity, neither of which is a quantity
    // that blends. Blended geometry only reaches it through the motion vector
    // pass, and there the nearest fragment should replace what is under it
    // rather than tint it.
    if (ctx && ctx.renderPass?.type === RENDER_PASS_TYPE_DEPTH) {
      return 'none';
    }
    return this.featureUsed<BlendMode>(FEATURE_ALPHABLEND);
  }
  /**
   * Whether this draw is the motion-vector-only pass over the transparent queue.
   * @internal
   */
  protected isMotionVectorOnlyPass(ctx: DrawContext) {
    return (
      ctx.renderPass?.type === RENDER_PASS_TYPE_DEPTH && !!(ctx.renderPass as DepthPass).motionVectorOnly
    );
  }
  /**
   * Returns the alpha cutoff that should be used for the current pass.
   */
  protected getActiveAlphaCutoff(ctx?: DrawContext, pass = this.pass) {
    return ctx && this.useTransparentShadowCaster(ctx, pass) ? this._shadowAlphaCutoff : this._alphaCutoff;
  }
  /**
   * Whether the current pass should use the shadow-only masked caster path.
   */
  useTransparentShadowCaster(ctx?: DrawContext, _pass = this.pass) {
    return !!ctx && this.useTransparentShadowCasterForPass(ctx.renderPass?.type);
  }
  /**
   * Whether the specified render pass type should reinterpret this transparent material as a masked shadow caster.
   */
  useTransparentShadowCasterForPass(renderPassType?: number) {
    return (
      !!this._transparentShadowCaster &&
      renderPassType === RENDER_PASS_TYPE_SHADOWMAP &&
      this.featureUsed<BlendMode>(FEATURE_ALPHABLEND) !== 'none'
    );
  }
  /**
   * Whether this pass needs an alpha-cutoff uniform bound.
   */
  protected usesAlphaCutoff(ctx: DrawContext, pass: number) {
    return this._alphaCutoff > 0 || (!!ctx && this.useTransparentShadowCaster(ctx, pass));
  }
  /**
   * Whether this pass needs fragment color inputs.
   * This stays aligned with the historical meaning of `needFragmentColor`,
   * but also allows shadow-only transparent casters to fetch alpha sources.
   */
  needFragmentColorInput(ctx?: DrawContext) {
    const drawContext = ctx ?? this.drawContext;
    return (
      this.needFragmentColor(drawContext) ||
      this.useTransparentShadowCaster(drawContext, this.pass) ||
      this.castsPartialShadow(drawContext)
    );
  }
  /**
   * Whether the current pass draws a shadow map this surface is to leave a partial shadow in, see
   * {@link MeshMaterial.getShadowOpacity}. False by default. Only for materials that
   * {@link Material.distortsSceneColor}.
   */
  castsPartialShadow(_ctx?: DrawContext): boolean {
    return false;
  }
  /**
   * Whether the surfaces of this material bound bodies, whose two sides the light passes one after the
   * other, rather than being sheets that may have only one. False by default. Only asked for where
   * {@link MeshMaterial.castsPartialShadow} is true.
   */
  castsShadowAsBody(): boolean {
    return false;
  }
  /**
   * Share of the light that one face of the surface keeps from passing in a shadow map. Shadows have
   * no colour. Only asked for where {@link MeshMaterial.castsPartialShadow} is true.
   *
   * @param scope - Inside-function shader scope.
   * @param worldPos - Fragment world-space position expression.
   * @returns Value from 0 to 1, or `null` if all of it is.
   */
  getShadowOpacity(_scope: PBInsideFunctionScope, _worldPos: PBShaderExp): Nullable<PBShaderExp> {
    return null;
  }
  /**
   * Whether most of the light passes the surface instead of ending there, so that a mesh made of it
   * is not in the way of the light in the distance field of the scene unless it is told to be, see
   * {@link Mesh.sdfMode}. False by default.
   */
  letsLightThrough(): boolean {
    return false;
  }
  /**
   * Update render states per pass and draw context.
   * Sets blending, alpha-to-coverage, depth test/write, cull mode, color mask, and cooperates with OIT.
   *
   * @param pass - Current material pass index.
   * @param stateSet - Render state set to update.
   * @param ctx - Current draw context.
   * @returns void
   */
  protected updateRenderStates(pass: number, stateSet: RenderStateSet, ctx: DrawContext) {
    if (ctx.renderPass!.type === RENDER_PASS_TYPE_VOXELIZE) {
      // Every fragment of every face stores its voxel; the colour attachment is scratch
      stateSet.defaultBlendingState();
      stateSet.useDepthState().enableTest(false).enableWrite(false);
      stateSet.useRasterizerState().setCullMode('none');
      stateSet.useColorState().setColorMask(false, false, false, false);
      stateSet.defaultStencilState();
      return;
    }
    if (ctx.renderPass!.type === RENDER_PASS_TYPE_CAPTURE) {
      // The nearest surface of either side, opaque: what an impostor shows from that way
      stateSet.defaultBlendingState();
      stateSet.useDepthState().setCompareFunc(DEPTH_COMPARE_DEFAULT).enableTest(true).enableWrite(true);
      stateSet.useRasterizerState().setCullMode('none');
      stateSet.useColorState().setColorMask(true, true, true, true);
      stateSet.defaultStencilState();
      return;
    }
    const isObjectColorPass = ctx.renderPass!.type === RENDER_PASS_TYPE_OBJECT_COLOR;
    const blendMode = this.getEffectiveBlendMode(pass, ctx);
    const blending = !isObjectColorPass && (blendMode !== 'none' || ctx.lightBlending);
    const a2c =
      !isObjectColorPass &&
      this.featureUsed<boolean>(FEATURE_ALPHATOCOVERAGE) &&
      !this.useTransparentShadowCaster(ctx, pass);
    const ztestEq =
      ctx.renderPass!.type === RENDER_PASS_TYPE_LIGHT &&
      ctx.queue === QUEUE_OPAQUE &&
      !!ctx.depthPrepassAttachment &&
      !ctx.sceneColorTexture;
    if (this.isMotionVectorOnlyPass(ctx)) {
      // Tested against the opaque depth, so anything behind the scene is
      // rejected, but never written: the prepass depth is what the light pass
      // and every screen-space effect read, and blended geometry does not
      // belong in it.
      if (this.featureUsed(FEATURE_TRANSPARENT_MOTION_VECTOR)) {
        stateSet.defaultBlendingState();
        stateSet.defaultColorState();
      } else {
        // The TAA strength alone, in w, which every other writer sets to 1; the velocity and
        // the strength of what is behind are left as they are. The smallest strength of the
        // blended layers covering a pixel wins.
        stateSet.useBlendingState().enable(true).setBlendFunc('one', 'one').setBlendEquation('min', 'min');
        stateSet.useColorState().setColorMask(false, false, false, true);
      }
      stateSet.useDepthState().enableTest(true).enableWrite(false);
      if (ctx.forceCullMode || this.getDrawnCullMode() !== 'back') {
        stateSet.useRasterizerState().cullMode = ctx.forceCullMode || this.getDrawnCullMode();
      } else {
        stateSet.defaultRasterizerState();
      }
      stateSet.defaultStencilState();
      return;
    }
    if (blending || a2c) {
      const blendingState = stateSet.useBlendingState();
      if (blending) {
        blendingState.enable(true);
        blendingState.setBlendFuncAlpha('zero', 'one');
        blendingState.setBlendEquation('add', 'add');
        if (blendMode === 'additive' || ctx.lightBlending) {
          blendingState.setBlendFuncRGB('one', 'one');
        } else {
          blendingState.setBlendFuncRGB('one', 'inv-src-alpha');
        }
      } else {
        blendingState.enable(false);
      }
      blendingState.enableAlphaToCoverage(a2c);
      if (ztestEq) {
        stateSet.useDepthState().setCompareFunc('eq').enableTest(true).enableWrite(false);
      } else if (blendingState.enabled) {
        stateSet.useDepthState().enableTest(true).enableWrite(false);
      } else {
        stateSet.defaultDepthState();
      }
    } else {
      stateSet.defaultBlendingState();
      if (ztestEq) {
        stateSet.useDepthState().setCompareFunc('eq').enableTest(true).enableWrite(false);
      } else {
        stateSet.defaultDepthState();
      }
    }
    if (ctx.forceCullMode || this.getDrawnCullMode() !== 'back') {
      stateSet.useRasterizerState().cullMode = ctx.forceCullMode || this.getDrawnCullMode();
    } else if (ctx.renderPass!.type === RENDER_PASS_TYPE_SHADOWMAP) {
      stateSet.useRasterizerState().cullMode = 'none';
    } else {
      stateSet.defaultRasterizerState();
    }
    if (ctx.forceColorState) {
      stateSet.useColorState(ctx.forceColorState);
    } else {
      stateSet.defaultColorState();
    }
    if (
      ctx.renderPass!.type === RENDER_PASS_TYPE_LIGHT &&
      ctx.materialFlags & MaterialVaryingFlags.SCENE_STORE_ROUGHNESS &&
      !ctx.lightBlending &&
      !this.isTransparentPass(pass, ctx)
    ) {
      // Every opaque surface writes the receiver bit, set or clear, so the mask is
      // exact whatever the draw order; depth-tested, only the visible surface's stays.
      // Set or clear is the pipeline's pass op, not the reference: render bundles
      // replay with one reference for all their draws, see the WebGPU device
      const receives = this.receivesSSR(ctx, pass);
      const stencil = stateSet.useStencilState();
      stencil.enable(true);
      stencil.setFrontCompareFunc('always');
      stencil.setBackCompareFunc('always');
      stencil.setFrontOp('keep', 'keep', receives ? 'replace' : 'zero');
      stencil.setBackOp('keep', 'keep', receives ? 'replace' : 'zero');
      stencil.setReference(STENCIL_BIT_SSR_RECEIVER);
      stencil.setWriteMask(STENCIL_BIT_SSR_RECEIVER);
      stencil.setReadMask(STENCIL_BIT_SSR_RECEIVER);
    } else {
      stateSet.defaultStencilState();
    }
    if (ctx.oit) {
      ctx.oit.setRenderStates(stateSet);
    }
    if (ctx.renderPass!.type === RENDER_PASS_TYPE_SHADOWMAP) {
      // Gives the shadow implementation the last say, the same way OIT gets it on
      // the transparent pass. Single-pass techniques leave the states alone; an
      // accumulating one (deep opacity maps) needs blending on and depth write
      // off, which the branches above would otherwise never produce for a caster.
      const shadowMapParams = ctx.shadowMapInfo?.get((ctx.renderPass as ShadowMapPass).light!);
      shadowMapParams?.impl?.setCasterRenderStates(shadowMapParams, stateSet);
    }
  }
  /**
   * Submit material uniforms/resources to the material bind group (set 2).
   * Handles alpha cutoff, opacity (non-instanced transparent), OIT, object color, and TAA strength.
   *
   * @param bindGroup - The material bind group to write into.
   * @param ctx - Current draw context.
   * @param pass - Current material pass index.
   * @returns void
   */
  applyUniformValues(bindGroup: BindGroup, ctx: DrawContext, pass: number) {
    if (this.usesAlphaCutoff(ctx, pass)) {
      bindGroup.setValue('zAlphaCutoff', this.getActiveAlphaCutoff(ctx, pass));
    }
    if (
      this.isTransparentPass(pass, ctx) &&
      ctx.renderPass!.type === RENDER_PASS_TYPE_LIGHT &&
      !(ctx.materialFlags & MaterialVaryingFlags.INSTANCING)
    ) {
      bindGroup.setValue('zOpacity', this._opacity);
    }
    if (ctx.renderPass!.type === RENDER_PASS_TYPE_DEPTH && ctx.motionVectors) {
      bindGroup.setValue('zTAAStrength', (1 - this._taaStrength) * 50000);
    }
  }
  /**
   * Determine the render queue for this material.
   * Transparent materials are queued as `QUEUE_TRANSPARENT`, otherwise `QUEUE_OPAQUE`.
   *
   * @returns The queue type constant.
   */
  getQueueType(): number {
    return this.isTransparentPass(0) ? QUEUE_TRANSPARENT : QUEUE_OPAQUE;
  }
  /**
   * Whether the given pass is transparent.
   * Default returns true when `blendMode !== 'none'`.
   *
   * @param pass - Material pass index.
   * @returns True if the pass is transparent; otherwise false.
   */
  /**
   * Whether an opaque light pass keeps the alpha this material computed.
   *
   * @remarks
   * Opaque geometry normally forces `SceneColor.a` to 1, since nothing reads it.
   * A material that encodes data there for a later screen-space pass — as
   * {@link SSSMaterial} does with its diffuse luminance — overrides this to opt
   * out. Only affects opaque passes; transparent alpha handling is unchanged.
   *
   * @param ctx - The current draw context.
   * @returns `true` to keep the computed alpha. Defaults to `false`.
   */
  protected preservesOpaqueAlpha(ctx: DrawContext): boolean {
    void ctx;
    return false;
  }

  isTransparentPass(pass: number, ctx?: DrawContext) {
    return this.getEffectiveBlendMode(pass, ctx) !== 'none';
  }
  /**
   * Create the GPU program for a given pass and draw context.
   * Enables depth-clamp emulation for shadow map passes when required by the light, then delegates to `_createProgram`.
   *
   * @param ctx - Current draw context.
   * @param pass - Material pass index.
   * @returns The created `GPUProgram`.
   * @internal
   */
  protected createProgram(ctx: DrawContext, pass: number) {
    const pb = new ProgramBuilder(ctx.device);
    if (ctx.renderPass!.type === RENDER_PASS_TYPE_SHADOWMAP) {
      const shadowMapParams = ctx.shadowMapInfo!.get((ctx.renderPass as ShadowMapPass).light!)!;
      pb.emulateDepthClamp = !!shadowMapParams.depthClampEnabled;
    }
    return this._createProgram(pb, ctx, pass);
  }
  /**
   * Query a feature flag’s current value.
   *
   * @typeParam T - Expected value type.
   * @param feature - The feature index.
   * @returns The current value for the feature, typed as `T`.
   */
  featureUsed<T = unknown>(feature: number): T {
    return this._featureStates[feature] as T;
  }
  /**
   * Enable or disable a feature and trigger variant rebuild when changed.
   * Calls `optionChanged(true)` internally on change.
   *
   * @param feature - The feature index to set.
   * @param use - The new feature value (typed by convention).
   * @returns void
   */
  useFeature(feature: number, use: unknown) {
    if (this._featureStates[feature] !== use) {
      this._featureStates[feature] = use;
      this.optionChanged(true);
    }
  }
  /**
   * Create the material-specific hash fragment from feature state.
   * Contributes to program variant hashing.
   *
   * @returns The hash fragment string.
   * @internal
   */
  protected _createHash() {
    return `${MeshMaterial.SHADER_VERSION}|${this._featureStates
      .map((val) => (val === undefined ? '' : val))
      .join('|')}|${Number(this._transparentShadowCaster)}`;
  }
  /**
   * Apply material uniforms to the bind group (set 2).
   * Default implementation delegates to `applyUniformValues`.
   *
   * @param bindGroup - The material bind group to update.
   * @param ctx - Current draw context.
   * @param pass - Current material pass index.
   * @returns void
   * @internal
   */
  protected _applyUniforms(bindGroup: BindGroup, ctx: DrawContext, pass: number) {
    this.applyUniformValues(bindGroup, ctx, pass);
  }
  protected isMaterialTextureEnabled(_name: string) {
    return true;
  }
  /**
   * Whether the fragment shader needs to compute color.
   * Returns true for LIGHT pass, or when alpha test or alpha-to-coverage is enabled.
   * Override if the material writes color in other passes.
   *
   * @param ctx - Optional draw context; defaults to the last captured `drawContext`.
   * @returns True if fragment color computation is needed; otherwise false.
   */
  needFragmentColor(ctx?: DrawContext) {
    const drawContext = ctx ?? this.drawContext;
    if (!drawContext?.renderPass) {
      return this._alphaCutoff > 0 || this.alphaToCoverage;
    }
    return (
      drawContext.renderPass!.type === RENDER_PASS_TYPE_LIGHT ||
      drawContext.renderPass!.type === RENDER_PASS_TYPE_VOXELIZE ||
      drawContext.renderPass!.type === RENDER_PASS_TYPE_CAPTURE ||
      this._alphaCutoff > 0 ||
      this.alphaToCoverage
    );
  }
  /**
   * Whether the material can be voxelized for global illumination: in the voxelize
   * pass its fragment shader must hand {@link MeshMaterial.outputFragmentColor} its
   * albedo (and alpha) as the colour. False by default.
   */
  supportsVoxelization(): boolean {
    return false;
  }
  /** Whether instances of this pass may be dithered in or out, see Mesh.drawDistanceFade */
  protected usesLodDither() {
    const type = this.drawContext.renderPass!.type;
    return (
      !!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING) &&
      type !== RENDER_PASS_TYPE_VOXELIZE &&
      type !== RENDER_PASS_TYPE_CAPTURE
    );
  }
  /**
   * Whether the material hands its surface attributes to {@link MeshMaterial.outputSurfaceCapture}
   * in the surface capture pass, which bakes impostors. Otherwise only its colour is captured,
   * with the normal of the captured bounds. False by default.
   */
  supportsSurfaceCapture(): boolean {
    return false;
  }
  /**
   * Writes the surface attributes of a fragment in the surface capture pass, see
   * {@link RENDER_PASS_TYPE_CAPTURE}: base colour and opacity, then the normal in the space the
   * mesh is captured in and the depth towards the capture camera across the captured bounds
   * (1 nearest), then occlusion, roughness and metallic, then the colour of the light passing
   * through from behind (see MeshMaterial.getSubsurfaceColor), black for none. Fragments under the
   * alpha cutoff are discarded.
   *
   * @param scope - Fragment shader scope
   * @param worldPos - Fragment position
   * @param albedo - Base colour and opacity
   * @param normal - Shading normal, normalized
   * @param occlusion - Ambient occlusion, 1 for none
   * @param roughness - Perceptual roughness
   * @param metallic - Metalness
   */
  outputSurfaceCapture(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    albedo: PBShaderExp,
    normal: PBShaderExp,
    occlusion: PBShaderExp | number,
    roughness: PBShaderExp | number,
    metallic: PBShaderExp | number
  ) {
    const pb = scope.$builder;
    const that = this;
    pb.func(
      'Z_outputSurfaceCapture',
      [
        pb.vec3('worldPos'),
        pb.vec4('albedo'),
        pb.vec3('normal'),
        pb.float('occlusion'),
        pb.float('roughness'),
        pb.float('metallic')
      ],
      function () {
        if (that.usesAlphaCutoff(that.drawContext, that.pass)) {
          this.$if(pb.lessThan(this.albedo.a, this.zAlphaCutoff), function () {
            pb.discard();
          });
        }
        this.$l.bounds = this[SURFACE_CAPTURE_PARAMS].at(0);
        this.$l.toCamera = this[SURFACE_CAPTURE_PARAMS].at(1).xyz;
        this.$l.depth = pb.clamp(
          pb.add(
            pb.mul(pb.div(pb.dot(pb.sub(this.worldPos, this.bounds.xyz), this.toCamera), this.bounds.w), 0.5),
            0.5
          ),
          0,
          1
        );
        this.$outputs.zFragmentOutput = pb.vec4(this.albedo.rgb, pb.clamp(this.albedo.a, 0, 1));
        this.$outputs.zCaptureNormalDepth = pb.vec4(
          pb.add(pb.mul(this.normal, 0.5), pb.vec3(0.5)),
          this.depth
        );
        this.$outputs.zCaptureORM = pb.vec4(
          pb.clamp(this.occlusion, 0, 1),
          pb.clamp(this.roughness, 0, 1),
          pb.clamp(this.metallic, 0, 1),
          1
        );
        const subsurface = that.getSubsurfaceColor(this);
        this.$outputs.zCaptureSubsurface = pb.vec4(
          subsurface ? pb.clamp(subsurface, pb.vec3(0), pb.vec3(1)) : pb.vec3(0),
          1
        );
      }
    );
    scope.$g['Z_outputSurfaceCapture'](worldPos, albedo, normal, occlusion, roughness, metallic);
  }
  /**
   * Vertex shader hook.
   * Prepares common inputs (skin/morph/instancing), varyings, and pass-dependent outputs.
   * Override to implement per-vertex logic; use `ShaderHelper` as needed.
   *
   * @param scope - Vertex shader function scope.
   * @returns void
   */
  vertexShader(scope: PBFunctionScope) {
    const pb = scope.$builder;
    ShaderHelper.prepareVertexShader(pb, this.drawContext);
    if (this.drawContext.materialFlags & MaterialVaryingFlags.SKIN_ANIMATION) {
      scope.$inputs.zBlendIndices = pb.vec4().attrib('blendIndices');
      scope.$inputs.zBlendWeights = pb.vec4().attrib('blendWeights');
      ShaderHelper.prepareSkinAnimation(scope);
    }
    if (this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING) {
      if (this.usesLodDither()) {
        // Written by GPU instance culling, see Mesh.drawDistanceFade
        scope.$outputs.zLodDither = ShaderHelper.getInstanceLodDither(scope);
      }
      if (this.drawContext.renderPass!.type === RENDER_PASS_TYPE_OBJECT_COLOR) {
        scope.$outputs.zObjectColor = this.getInstancedUniform(scope, MeshMaterial.OBJECT_COLOR_UNIFORM);
      }
      if (this.isTransparentPass(this.pass, this.drawContext)) {
        scope.$outputs.zOpacity = this.getInstancedUniform(scope, MeshMaterial.OPACITY_UNIFORM);
      }
    } else {
      if (this.drawContext.renderPass!.type === RENDER_PASS_TYPE_OBJECT_COLOR) {
        scope.$outputs.zObjectColor = scope[ShaderHelper.getObjectColorUniformName()];
      }
    }
  }
  /**
   * Fragment shader hook.
   * Declares pass-dependent uniforms (e.g., opacity, objectColor, alphaCutoff).
   * Override to implement per-fragment logic, and call `outputFragmentColor` to finalize writes.
   *
   * @param scope - Fragment shader function scope.
   * @returns void
   */
  fragmentShader(scope: PBFunctionScope) {
    const pb = scope.$builder;
    ShaderHelper.prepareFragmentShader(pb, this.drawContext);
    if (this.usesAlphaCutoff(this.drawContext, this.pass)) {
      scope.zAlphaCutoff = pb.float().uniform(2);
    }
    if (this.drawContext.renderPass!.type === RENDER_PASS_TYPE_LIGHT) {
      if (
        this.isTransparentPass(this.pass, this.drawContext) &&
        !(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING)
      ) {
        scope.zOpacity = pb.float().uniform(2);
      }
    }
  }
  /**
   * Build and return the GPU program for this pass.
   * Wires `vertexShader` and `fragmentShader`; sets up pass-dependent outputs (OIT, SSR, motion vectors, distance/object color).
   *
   * @param pb - Program builder.
   * @param ctx - Current draw context.
   * @param pass - Material pass index.
   * @returns The created `GPUProgram`.
   * @internal
   */
  protected _createProgram(pb: ProgramBuilder, ctx: DrawContext, pass: number) {
    const that = this;
    this._ctx = ctx;
    this._materialPass = pass;
    const program = pb.buildRenderProgram({
      vertex(pb) {
        pb.main(function () {
          that.vertexShader(this);
        });
      },
      fragment(pb) {
        if (that.drawContext.oit) {
          that.drawContext.oit.setupFragmentOutput(this);
        } else if (that.isMotionVectorOnlyPass(ctx)) {
          // One attachment, so the motion vector has to be the first output
          // declared rather than the second - the framebuffer this pass runs
          // against carries no linear depth target to write.
          this.$outputs.zMotionVector = pb.vec4();
          this.zTAAStrength = pb.float().uniform(2);
        } else {
          this.$outputs.zFragmentOutput = pb.vec4();
          if (ctx.materialFlags & MaterialVaryingFlags.SCENE_STORE_ROUGHNESS) {
            this.$outputs.zSSRRoughness = pb.vec4();
          }
          if (ctx.materialFlags & MaterialVaryingFlags.SCENE_STORE_NORMAL) {
            this.$outputs.zSSRNormal = pb.vec4();
          }
          if (ctx.materialFlags & MaterialVaryingFlags.SSS_STORE_PROFILE) {
            this.$outputs.zSSSProfile = pb.vec4();
            this.$outputs.zSSSParams = pb.vec4();
          }
          if (ctx.materialFlags & MaterialVaryingFlags.SSS_STORE_DIFFUSE) {
            this.$outputs.zSSSDiffuse = pb.vec4();
          }
          if (ctx.materialFlags & MaterialVaryingFlags.SSS_STORE_TRANSMISSION) {
            this.$outputs.zSSSTransmission = pb.vec4();
          }
          if (ctx.materialFlags & MaterialVaryingFlags.SKIN_SSS_STORE) {
            this.$outputs.zPostSSS = pb.vec4();
          }
          if (ctx.renderPass!.type === RENDER_PASS_TYPE_DEPTH && ctx.motionVectors) {
            this.$outputs.zMotionVector = pb.vec4();
            this.zTAAStrength = pb.float().uniform(2);
          }
          // Declared after the motion vector, because the declaration order is
          // the MRT order and the prepass framebuffer appends this attachment
          // last (render/rendergraph/forward_plus_builder.ts, DepthPrepassModule).
          if (ctx.renderPass!.type === RENDER_PASS_TYPE_DEPTH && ctx.sssProfileId) {
            this.$outputs.zSSSProfileId = pb.vec4();
          }
          if (ctx.renderPass!.type === RENDER_PASS_TYPE_OBJECT_COLOR) {
            this.$outputs.zDistance = pb.vec4();
          }
          if (ctx.renderPass!.type === RENDER_PASS_TYPE_CAPTURE) {
            this.$outputs.zCaptureNormalDepth = pb.vec4();
            this.$outputs.zCaptureORM = pb.vec4();
            this.$outputs.zCaptureSubsurface = pb.vec4();
          }
        }
        pb.main(function () {
          that.fragmentShader(this);
        });
      }
    });
    return program;
  }
  /**
   * Per-pixel subsurface profile id this material contributes to the depth prepass.
   *
   * @remarks
   * `null` (the default) means "not skin", which is what every material other than
   * {@link SSSMaterial} wants; otherwise the normalized `SSSProfile.encodedId`.
   *
   * It lives on the prepass rather than the light pass because the transmission
   * thickness pass needs it and runs earlier, and because that frees the skin mask
   * buffer's alpha to carry the subsurface opacity.
   *
   * @param scope - Inside-function shader scope.
   * @returns Normalized profile id expression, or `null` for non-skin materials.
   */
  protected getDepthPassProfileId(scope: PBInsideFunctionScope): Nullable<PBShaderExp> {
    void scope;
    return null;
  }
  /**
   * Centralized final color write and per-pass output composition.
   *
   * Behavior by pass:
   * - LIGHT: clipping, alpha handling, optional OIT integration, fog application, color output encoding.
   * - DEPTH: encoded depth; optional motion vectors (TAA enabled/disabled handling).
   * - OBJECT_COLOR: object color and distance output (linear depth or world-pos + distance).
   * - SHADOWMAP: writes shadow depth via light’s shadow implementation.
   *
   * Also writes SSR roughness/normal buffers when requested via material flags.
   *
   * @param scope - Inside-function shader scope.
   * @param worldPos - Fragment world-space position expression.
   * @param color - Lit fragment color expression; may be undefined for depth-only paths.
   * @param ssrRoughness - Optional SSR roughness output expression.
   * @param ssrNormal - Optional SSR normal output expression.
   * @param sssProfile - Optional SSS profile output expression.
   * @param sssParams - Optional SSS packed params output expression.
   * @param sssProfileEnabled - True only when this material should write SSS profile data.
   * @param sssDiffuse - Optional diffuse-only lighting color for SSS composition.
   * @param sssTransmission - Optional thin-shell transmission lighting color for SSS composition.
   * @returns void
   */
  outputFragmentColor(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    color: Nullable<PBShaderExp>,
    ssrRoughness?: PBShaderExp,
    ssrNormal?: PBShaderExp,
    sssProfile?: PBShaderExp,
    sssParams?: PBShaderExp,
    sssDiffuse?: PBShaderExp,
    sssTransmission?: PBShaderExp,
    sssProfileEnabled = false,
    postSSS?: PBShaderExp
  ) {
    const pb = scope.$builder;
    const that = this;
    const funcName = 'Z_outputFragmentColor';
    const alphaClipFuncName = 'Z_shouldDiscardAlpha';
    // Threshold from 0 to 15/16 that stands for a partial shadow: what is drawn is that share of the
    // texels, which the filter of the shadow makes a shade of
    const shadowDither = function (this: PBInsideFunctionScope, layered: boolean) {
      if (!pb.getGlobalScope().Z_shadowDither4x4) {
        pb.getGlobalScope().Z_shadowDither4x4 = [
          pb.float(0 / 16),
          pb.float(8 / 16),
          pb.float(2 / 16),
          pb.float(10 / 16),
          pb.float(12 / 16),
          pb.float(4 / 16),
          pb.float(14 / 16),
          pb.float(6 / 16),
          pb.float(3 / 16),
          pb.float(11 / 16),
          pb.float(1 / 16),
          pb.float(9 / 16),
          pb.float(15 / 16),
          pb.float(7 / 16),
          pb.float(13 / 16),
          pb.float(5 / 16)
        ];
      }
      this.$l.pixel = pb.mod(pb.floor(this.$builtins.fragCoord.xy), pb.vec2(4));
      if (!layered) {
        return this.Z_shadowDither4x4.at(
          pb.uint(pb.add(pb.mul(this.pixel.y, 4), this.pixel.x))
        ) as PBShaderExp;
      }
      // Scramble the ordered dither with shadow depth so overlapping masked layers
      // at the same texel do not all discard the exact same coverage bits.
      this.$l.layerJitter = pb.floor(pb.mul(pb.fract(pb.mul(this.$builtins.fragCoord.z, 131.37)), 16));
      this.$l.ditherIndex = pb.mod(
        pb.add(pb.add(pb.mul(this.pixel.y, 4), this.pixel.x), this.layerJitter),
        16
      );
      return this.Z_shadowDither4x4.at(pb.uint(this.ditherIndex)) as PBShaderExp;
    };
    pb.func(alphaClipFuncName, [pb.float('alpha'), pb.float('cutoff')], function () {
      const shadowMaskedCaster = that.useTransparentShadowCaster(that.drawContext, that.pass);
      const shadowAlphaClip =
        that.drawContext.renderPass!.type === RENDER_PASS_TYPE_SHADOWMAP &&
        (shadowMaskedCaster || !that.isTransparentPass(that.pass, that.drawContext));
      if (shadowAlphaClip) {
        this.$l.alphaWidth = pb.max(pb.fwidth(this.alpha), 1e-4);
        this.$l.shadowCutoff = pb.max(pb.sub(this.cutoff, pb.min(0.18, pb.mul(this.alphaWidth, 2))), 0);
        this.$l.coverage = pb.clamp(
          pb.add(pb.div(pb.sub(this.alpha, this.shadowCutoff), this.alphaWidth), 0.5),
          0,
          1
        );
        this.$l.noise = shadowDither.call(this, true);
        this.$return(pb.lessThan(this.coverage, this.noise));
      } else if (
        that.featureUsed<boolean>(FEATURE_ALPHADITHER) &&
        !that.isTransparentPass(that.pass, that.drawContext)
      ) {
        this.$l.frameId = pb.mod(pb.float(ShaderHelper.getFramestamp(this)), 64);
        this.$l.layerJitter = pb.fract(pb.mul(this.$builtins.fragCoord.z, 131.37));
        this.$l.phase = pb.add(
          this.$builtins.fragCoord.xy,
          pb.add(pb.mul(pb.vec2(47, 17), 0.695, this.frameId), pb.mul(pb.vec2(13.7, 29.3), this.layerJitter))
        );
        this.$l.noise = interleavedGradientNoise(this, this.phase);
        this.$l.coverage = pb.clamp(
          pb.div(pb.sub(this.alpha, this.cutoff), pb.max(pb.sub(1, this.cutoff), 1e-4)),
          0,
          1
        );
        this.$return(pb.lessThan(this.coverage, this.noise));
      } else {
        this.$return(pb.lessThan(this.alpha, this.cutoff));
      }
    });
    pb.func(funcName, color ? [pb.vec3('worldPos'), pb.vec4('color')] : [pb.vec3('worldPos')], function () {
      if (that.usesLodDither() && this.$inputs.zLodDither) {
        // LOD dither: a fixed random value per pixel; fading
        // out (0 to 1) keeps it above the amount, fading in (-1 to 0) below the amount + 1, so
        // the two sides of a swap cover complementary pixels
        this.$l.lodDither = this.$inputs.zLodDither;
        this.$if(pb.greaterThan(pb.abs(this.lodDither), 0.001), function () {
          this.$l.ditherArg = pb.dot(
            pb.floor(this.$builtins.fragCoord.xy),
            pb.vec2(347.83451793, 3343.28371963)
          );
          this.$l.ditherRand = pb.fract(pb.mul(pb.cos(pb.mod(this.ditherArg, 10000)), 1000));
          this.$if(
            pb.or(
              pb.and(
                pb.lessThan(this.lodDither, 0),
                pb.lessThanEqual(pb.add(this.lodDither, 1), this.ditherRand)
              ),
              pb.and(pb.greaterThan(this.lodDither, 0), pb.greaterThanEqual(this.lodDither, this.ditherRand))
            ),
            function () {
              pb.discard();
            }
          );
        });
      }
      this.$l.outColor = color ? this.color : pb.vec4();
      if (that.drawContext.renderPass!.type === RENDER_PASS_TYPE_LIGHT) {
        let output = true;
        if (
          !that.isTransparentPass(that.pass, that.drawContext) &&
          !that.alphaToCoverage &&
          !that.preservesOpaqueAlpha(that.drawContext)
        ) {
          this.outColor.a = 1;
        } else if (that.isTransparentPass(that.pass, that.drawContext)) {
          const opacity =
            that.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING
              ? this.$inputs.zOpacity
              : this.zOpacity;
          this.outColor.a = pb.mul(this.outColor.a, opacity);
        }
        // Whether outColor.rgb is premultiplied by coverage when fog is applied.
        let premultiplied = true;
        const sceneBehind = pb.getGlobalScope()[SCENE_BEHIND_COLOR] as Nullable<PBShaderExp>;
        const sceneBehindCoverage = pb.getGlobalScope()[SCENE_BEHIND_COVERAGE] as Nullable<PBShaderExp>;
        if (sceneBehind) {
          this.$l.sceneBehind = sceneBehind;
        }
        const addSceneBehind = function (this: PBInsideFunctionScope) {
          if (sceneBehind) {
            this.outColor = pb.vec4(pb.add(this.outColor.rgb, this.sceneBehind), this.outColor.a);
          }
        };
        if (that.isTransparentPass(that.pass, that.drawContext)) {
          if (this.zAlphaCutoff) {
            this.$if(pb.getGlobalScope()[alphaClipFuncName](this.outColor.a, this.zAlphaCutoff), function () {
              pb.discard();
            });
          }
          if (
            that.drawContext.oit &&
            that.drawContext.lightBlending &&
            !(that.drawContext.oit.wantsAdditiveLightPassAlpha?.() ?? false)
          ) {
            // For OIT with multi-light decomposition, keep additive light passes
            // color-only to avoid duplicating per-fragment transmittance.
            this.outColor = pb.vec4(this.outColor.rgb, 0);
          } else if (!that.drawContext.oit || that.drawContext.oit.wantsPremultipliedAlpha()) {
            if (sceneBehind) {
              this.sceneBehind = pb.mul(this.sceneBehind, this.outColor.a);
            }
            this.outColor = pb.vec4(
              pb.mul(this.outColor.rgb, this.outColor.a),
              that.featureUsed<BlendMode>(FEATURE_ALPHABLEND) === 'additive' ? 0 : this.outColor.a
            );
          } else {
            premultiplied = false;
          }
          // Fog before handing the fragment to OIT, which otherwise consumes it unfogged.
          ShaderHelper.applyFog(
            this,
            this.worldPos,
            this.outColor,
            that.drawContext,
            premultiplied,
            sceneBehindCoverage
          );
          addSceneBehind.call(this);
          output =
            !that.drawContext.oit ||
            !that.drawContext.oit.outputFragmentColor(this, this.outColor, that.drawContext);
        } else {
          ShaderHelper.applyFog(
            this,
            this.worldPos,
            this.outColor,
            that.drawContext,
            true,
            sceneBehindCoverage
          );
          addSceneBehind.call(this);
        }
        if (output) {
          this.$outputs.zFragmentOutput = ShaderHelper.encodeColorOutput(this, this.outColor);
        }
      } else if (that.drawContext.renderPass!.type === RENDER_PASS_TYPE_DEPTH) {
        if (color) {
          if (this.zAlphaCutoff) {
            this.$if(pb.getGlobalScope()[alphaClipFuncName](this.outColor.a, this.zAlphaCutoff), function () {
              pb.discard();
            });
          }
        }
        const depthPass = that.drawContext.renderPass! as DepthPass;
        // The whole transparent queue is submitted to the motion-vector-only pass; a material
        // that has not opted in leaves the velocity underneath it alone, which for a see-through
        // surface is the right answer, and writes its TAA strength only (see updateRenderStates)
        const strengthOnly =
          depthPass.motionVectorOnly && !that.featureUsed(FEATURE_TRANSPARENT_MOTION_VECTOR);
        if (!depthPass.motionVectorOnly) {
          this.$l.depth = ShaderHelper.nonLinearDepthToLinearNormalized(this, this.$builtins.fragCoord.z);
          if (depthPass.encodeDepth) {
            this.$outputs.zFragmentOutput = encodeNormalizedFloatToRGBA(this, this.depth);
          } else {
            this.$outputs.zFragmentOutput = pb.vec4(this.depth, 0, 0, 1);
          }
        }
        if (that.drawContext.motionVectors) {
          if (strengthOnly) {
            // Only w gets through the color mask; opted out of TAA, the current frame alone
            this.$outputs.zMotionVector = pb.vec4(
              0,
              0,
              0,
              that.featureUsed(FEATURE_DISABLE_TAA) ? 0 : pb.sub(1, pb.div(this.zTAAStrength, 50000))
            );
          } else if (that.featureUsed(FEATURE_DISABLE_TAA)) {
            this.$outputs.zMotionVector = pb.vec4(6e4, 6e4, 1, 1);
          } else {
            if (this.$inputs.zMotionVectorPosCurrent && this.$inputs.zMotionVectorPosPrev) {
              this.$outputs.zMotionVector = pb.vec4(
                pb.mul(
                  pb.sub(
                    pb.div(this.$inputs.zMotionVectorPosCurrent.xy, this.$inputs.zMotionVectorPosCurrent.w),
                    pb.div(this.$inputs.zMotionVectorPosPrev.xy, this.$inputs.zMotionVectorPosPrev.w)
                  ),
                  0.5
                ),
                this.zTAAStrength,
                1
              );
            } else {
              this.$outputs.zMotionVector = pb.vec4(0, 0, 1, 1);
            }
          }
        }
        // Not in the motion-vector-only pass, whose framebuffer carries a single
        // attachment: assigning to `$outputs` declares the output implicitly, so
        // writing here regardless would give that pass one the framebuffer has no
        // target for. It is also right on its own terms - the profile id is a
        // prepass product and the prepass draws only opaque geometry.
        if (that.drawContext.sssProfileId && !depthPass.motionVectorOnly) {
          // Every material in the prepass writes this attachment, so non-skin ones
          // must write the "no profile" id: the target is shared, and a stale texel
          // would be read as a real profile row.
          const profileId = that.getDepthPassProfileId(this);
          this.$outputs.zSSSProfileId = pb.vec4(profileId ?? pb.float(0));
        }
      } else if (that.drawContext.renderPass!.type === RENDER_PASS_TYPE_VOXELIZE) {
        // No alpha test: the distance field ignores masking, so rays hit the whole
        // card and need material everywhere. The colour handed in is the albedo (see supportsVoxelization)
        const emissiveMaterial = that as unknown as {
          calculateEmissiveColor?: (scope: PBInsideFunctionScope) => PBShaderExp;
        };
        const emissive = emissiveMaterial.calculateEmissiveColor?.(this) ?? pb.vec3(0);
        storeVoxelMaterial(this, this.worldPos, color ? this.outColor.rgb : pb.vec3(0.5), emissive);
        this.$outputs.zFragmentOutput = pb.vec4(0);
      } else if (that.drawContext.renderPass!.type === RENDER_PASS_TYPE_CAPTURE) {
        // A material without surface capture: its colour, and the normal of the captured bounds
        this.$l.captureBounds = this[SURFACE_CAPTURE_PARAMS].at(0);
        that.outputSurfaceCapture(
          this,
          this.worldPos,
          color ? this.outColor : pb.vec4(0.5, 0.5, 0.5, 1),
          pb.normalize(pb.sub(this.worldPos, this.captureBounds.xyz)),
          1,
          1,
          0
        );
      } else if (that.drawContext.renderPass!.type === RENDER_PASS_TYPE_OBJECT_COLOR) {
        if (color) {
          this.$if(pb.getGlobalScope()[alphaClipFuncName](this.outColor.a, this.zAlphaCutoff), function () {
            pb.discard();
          });
        }
        this.$outputs.zFragmentOutput = scope.$inputs.zObjectColor;
        this.$outputs.zDistance = pb.vec4(
          this.worldPos,
          pb.distance(ShaderHelper.getCameraPosition(this), this.worldPos)
        );
      } /*if (that.drawContext.renderPass.type === RENDER_PASS_TYPE_SHADOWMAP)*/ else {
        const shadowMapParams = that.drawContext.shadowMapInfo!.get(
          (that.drawContext.renderPass as ShadowMapPass).light!
        )!;
        const shadowOpacity =
          color && that.castsPartialShadow(that.drawContext)
            ? that.getShadowOpacity(this, this.worldPos)
            : null;
        if (shadowOpacity) {
          this.$l.shadowOpacity = shadowOpacity;
        }
        // Coverage-accumulating implementations read the alpha rather than test
        // it, and clipping first would consume the very quantity they integrate.
        if (color && shadowMapParams.impl!.clipsCasterAlpha(shadowMapParams)) {
          if (this.zAlphaCutoff) {
            this.$if(pb.getGlobalScope()[alphaClipFuncName](this.outColor.a, this.zAlphaCutoff), function () {
              pb.discard();
            });
          }
          if (shadowOpacity) {
            this.$l.dither = shadowDither.call(this, false);
            // Rounded to the nearest of the 16 levels there are. The two faces of a body, which are
            // about as dark as each other, take their steps in turn: half as high, twice as many
            const body = that.castsShadowAsBody();
            this.$l.rounding = pb.float(body ? 1 / 64 : 1 / 32);
            // Light passes two faces one after the other: with the base 4 digits of the threshold
            // swapped for one of them, and moved on by half the range, the texels left open by both
            // are close to the product of their shares
            this.$if(pb.not(this.$builtins.frontFacing), function () {
              this.$l.digit = pb.floor(pb.mul(this.dither, 4));
              this.dither = pb.fract(
                pb.add(pb.sub(pb.mul(this.dither, 4), this.digit), pb.div(this.digit, 16), 0.5)
              );
              this.rounding = pb.float(body ? 3 / 64 : 1 / 32);
            });
            this.$if(pb.lessThan(this.shadowOpacity, pb.add(this.dither, this.rounding)), function () {
              pb.discard();
            });
          }
        } else if (shadowOpacity) {
          this.outColor.a = pb.mul(this.outColor.a, this.shadowOpacity);
        }
        this.$outputs.zFragmentOutput = shadowMapParams.impl!.computeShadowMapDepth(
          shadowMapParams,
          this,
          this.worldPos,
          // Null, not a zero alpha, when no colour was computed: `outColor` is a
          // zero vector in that case, and a technique that reads alpha as coverage
          // would take it for a fully transparent fragment.
          color ? this.outColor.a : null
        );
      }
    });
    if (color) {
      pb.getGlobalScope()[funcName](worldPos, color);
    } else {
      pb.getGlobalScope()[funcName](worldPos);
    }
    const writeSceneRoughness = !!(
      that.drawContext.materialFlags & MaterialVaryingFlags.SCENE_STORE_ROUGHNESS
    );
    const writeSceneNormal = !!(that.drawContext.materialFlags & MaterialVaryingFlags.SCENE_STORE_NORMAL);
    if (writeSceneRoughness || writeSceneNormal) {
      // Transparent/blended passes (and materials that depend on scene color like transmission)
      // do not have a stable depth match for SSR, so force-disable SSR contribution on those pixels.
      const disableSSR =
        that.isTransparentPass(that.pass, that.drawContext) &&
        that.drawContext.renderPass!.type === RENDER_PASS_TYPE_LIGHT;
      const disableSceneColorSSR =
        that.needSceneColor() && that.drawContext.renderPass!.type === RENDER_PASS_TYPE_LIGHT;
      if (disableSSR || disableSceneColorSSR) {
        if (writeSceneRoughness) {
          scope.$outputs.zSSRRoughness = pb.vec4(0, 0, 0, 1);
        }
        if (writeSceneNormal) {
          scope.$outputs.zSSRNormal = pb.vec4(0);
        }
      } else {
        if (writeSceneRoughness) {
          // The BRDF term only where SSR resolves this surface's reflection: the
          // effect adds term x reflection to every pixel, and anywhere else the
          // surface kept its own environment specular or has none. The roughness
          // stays for the other readers of the target (screen-space SSS)
          scope.$outputs.zSSRRoughness = !ssrRoughness
            ? pb.vec4(0, 0, 0, 1)
            : that.receivesSSR(that.drawContext, that.pass)
              ? ssrRoughness
              : pb.vec4(0, 0, 0, ssrRoughness.a);
        }
        if (writeSceneNormal) {
          const sceneNormal = ssrNormal
            ? ssrNormal
            : scope.$inputs.wNorm
              ? pb.vec4(pb.add(pb.mul(pb.normalize(scope.$inputs.wNorm), 0.5), pb.vec3(0.5)), 1)
              : pb.vec4(0.5, 0.5, 1, 1);
          // The alpha carries the specular occlusion to SSR, see setSSRSpecularOcclusion
          const specularOcclusion = pb.getGlobalScope()[SSR_SPECULAR_OCCLUSION] as Nullable<PBShaderExp>;
          scope.$outputs.zSSRNormal = specularOcclusion
            ? pb.vec4(sceneNormal.rgb, specularOcclusion)
            : sceneNormal;
        }
      }
    }
    if (that.drawContext.materialFlags & MaterialVaryingFlags.SSS_STORE_PROFILE) {
      const disableSSS =
        that.drawContext.renderPass!.type === RENDER_PASS_TYPE_LIGHT &&
        ((that.isTransparentPass(that.pass, that.drawContext) && !that.alphaToCoverage) ||
          that.needSceneColor());
      const writeSSSProfile = sssProfileEnabled && !disableSSS;
      scope.$outputs.zSSSProfile = writeSSSProfile ? (sssProfile ?? pb.vec4(0)) : pb.vec4(0);
      scope.$outputs.zSSSParams = writeSSSProfile ? (sssParams ?? pb.vec4(0)) : pb.vec4(0);
    }
    if (that.drawContext.materialFlags & MaterialVaryingFlags.SSS_STORE_DIFFUSE) {
      const disableSSS =
        that.drawContext.renderPass!.type !== RENDER_PASS_TYPE_LIGHT ||
        (that.isTransparentPass(that.pass, that.drawContext) && !that.alphaToCoverage) ||
        that.needSceneColor();
      scope.$outputs.zSSSDiffuse = disableSSS ? pb.vec4(0) : (sssDiffuse ?? pb.vec4(0));
    }
    if (that.drawContext.materialFlags & MaterialVaryingFlags.SSS_STORE_TRANSMISSION) {
      const disableSSS =
        that.drawContext.renderPass!.type !== RENDER_PASS_TYPE_LIGHT ||
        (that.isTransparentPass(that.pass, that.drawContext) && !that.alphaToCoverage) ||
        that.needSceneColor();
      scope.$outputs.zSSSTransmission = disableSSS ? pb.vec4(0) : (sssTransmission ?? pb.vec4(0));
    }
    if (that.drawContext.materialFlags & MaterialVaryingFlags.SKIN_SSS_STORE) {
      const disablePostSSS =
        that.drawContext.renderPass!.type !== RENDER_PASS_TYPE_LIGHT ||
        (that.isTransparentPass(that.pass, that.drawContext) && !that.alphaToCoverage) ||
        that.needSceneColor();
      scope.$outputs.zPostSSS = disablePostSSS ? pb.vec4(0) : (postSSS ?? pb.vec4(0));
    }
  }
}
FEATURE_ALPHATEST = MeshMaterial.defineFeature();
FEATURE_ALPHABLEND = MeshMaterial.defineFeature();
FEATURE_CULLMODE = MeshMaterial.defineFeature();
FEATURE_ALPHATOCOVERAGE = MeshMaterial.defineFeature();
FEATURE_ALPHADITHER = MeshMaterial.defineFeature();
FEATURE_RECEIVE_SSR = MeshMaterial.defineFeature();
FEATURE_DISABLE_TAA = MeshMaterial.defineFeature();
FEATURE_TRANSPARENT_MOTION_VECTOR = MeshMaterial.defineFeature();
