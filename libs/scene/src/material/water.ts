import type {
  BindGroup,
  PBFunctionScope,
  PBInsideFunctionScope,
  PBShaderExp,
  Texture2D,
  Texture2DArray
} from '@zephyr3d/device';
import { applyMaterialMixins, MeshMaterial } from './meshmaterial';
import type { DrawContext, Primitive, WaveGenerator } from '../render';
import type { WaterInteraction } from '../render/water_interaction';
import { InteractiveWaveGenerator } from '../render/water_interaction';
import { ShoreWaveGenerator } from '../render/shore_wave_generator';
import type { ShoreWaveSettings } from '../render/shore_wave_generator';
import { FoamFieldWaveGenerator, WaterFoamField, WaveFoamSource } from '../render/water_foam';
import type { FoamFieldSource } from '../render/water_foam';
import type { WaterFlowMap } from '../render/water_flow';
import { FlowWaveGenerator } from '../render/flow_wave_generator';
import { FlowFoamSource } from '../render/flow_foam';
import type { GlobalSDF } from '../render/sdf/global_sdf';
import { LIGHT_TYPE_DIRECTIONAL, MaterialVaryingFlags, SCENE_COLOR_MAX_LOD } from '../values';
import { ShaderHelper } from './shader/helper';
import type { Nullable } from '@zephyr3d/base';
import { DRef, Vector2, Vector3, Vector4 } from '@zephyr3d/base';
import {
  screenSpaceRayTracing_HiZ,
  screenSpaceRayTracing_Linear2D,
  SSR_interleavedGradientNoise
} from '../shaders/ssr';
import { fetchSampler } from '../utility/misc';
import { PHYSICAL_BAKE_EXPOSURE } from '../utility/physical';
import { mixinLight } from './mixins/lit';
import { distributionGGX, fresnelSchlick, visGGX } from '../shaders/pbr';
import { waterScatterPhase } from '../shaders/water_medium';
import { evaluateLTCRectLightTerms } from '../shaders/ltc_rect';
import { getLTCLUT } from '../utility/textures/ltclut';
import {
  declareFoamPattern,
  foamTexelSize,
  getDefaultFoamTexture,
  sampleFoamPattern,
  sampleFoamTexture
} from '../utility/textures/foam';
import type { FoamPattern } from '../utility/textures/foam';
import { RenderGraphExecutor } from '../render/rendergraph/executor';
import { getDevice } from '../app/api';

/**
 * How the refracted view sample is located.
 *
 * - `march`: walk the refracted ray against the scene depth buffer and sample at
 *   the first crossing, at the cost of {@link REFRACT_MARCH_STEPS} depth fetches
 *   per water pixel.
 * - `offset`: displace the screen UV by the refraction of the wave normal alone,
 *   with no search. Much cheaper, but the sample does not land where the ray
 *   actually goes and the medium tint uses the straight-line distance.
 *
 * The two agree on calm water viewed from above and diverge with wave steepness
 * and view angle.
 *
 * @public
 */
export type WaterRefractionMode = 'march' | 'offset';

/**
 * Where the still water of a mesh surface lies (see {@link Water.restSurface}).
 *
 * - `level`: on the mesh's local y = 0 plane, at the node's height. The water
 *   is level; heights the vertices have are ignored.
 * - `mesh`: on the mesh itself, a surface that may slope gently, as a river
 *   descending its course does. The waves ride it.
 *
 * @public
 */
export type WaterRestSurface = 'level' | 'mesh';

/** Global of the fragment shader holding the still water's normal on a sloped rest surface. */
const REST_NORMAL_GLOBAL = 'zWaterRestNormal';

/**
 * The normal of waves raised over a sloped still surface: the waves' height is
 * added to the surface's along world Y, so their slopes add.
 *
 * @param waveNormal - The waves' normal over level water.
 * @param restNormal - The still surface's normal, facing up.
 */
function composeRestNormal(scope: PBInsideFunctionScope, waveNormal: PBShaderExp, restNormal: PBShaderExp) {
  const pb = scope.$builder;
  // (n.x / n.y + r.x / r.y, 1, n.z / n.y + r.z / r.y), times n.y r.y
  return pb.normalize(
    pb.vec3(
      pb.add(pb.mul(waveNormal.x, restNormal.y), pb.mul(restNormal.x, waveNormal.y)),
      pb.mul(waveNormal.y, restNormal.y),
      pb.add(pb.mul(waveNormal.z, restNormal.y), pb.mul(restNormal.z, waveNormal.y))
    )
  );
}

/**
 * Debug view of the water shading, replacing the final colour with one of its
 * intermediate terms.
 *
 * - `none`: normal shading.
 * - `normal`: wave normal, remapped to [0,1].
 * - `foam`: foam coverage after the amount/falloff ramp, as grey.
 * - `waterDepth`: height of the surface above the scene point behind it, in
 *   metres / 10, as grey.
 * - `fresnel`: reflection weight after foam suppression, as grey.
 * - `reflection`: what the surface reflects (SSR blended over the sky).
 * - `refraction`: the scene sample behind the water, before the medium tint.
 * - `absorption`: medium transmittance over the refracted path.
 * - `scattering`: ambient in-scattering from the water body.
 * - `sunScattering`: directional in-scattering from the lights.
 * - `subsurface`: the backlit-crest translucency term.
 * - `subsurfaceThickness`: the crest gate that term is scaled by, bright on
 *   crests and absorbed in troughs. Independent of the lights.
 * - `shadow`: the lights' shadow factor on the surface, as grey; white with
 *   no shadowed light.
 * - `specular`: the lights' mirror highlights, shadowed, with nothing else.
 * - `depth`: refracted path length through the medium, metres / 10.
 * - `interaction`: the {@link WaterInteraction} field on its own, mid grey at
 *   rest and reaching black and white at its amplitude clamp; dimmed outside
 *   the field's window.
 * - `foamField`: the foam field on its own, its density as grey, black with no
 *   foam; mid grey off the field, where foam does not linger.
 * - `shoreRegions`: raw carrier geometry, without wet-edge clipping or ground
 *   projection. Blue is the base water, cyan the offshore shore-wave region,
 *   orange the wet inland swash and magenta its dry support. Smooth colour
 *   transitions show the shore-wave envelope, not separate meshes.
 * - `shoreLevels`: which level of the shore field answers, red, green, blue
 *   and yellow from the finest, blended where levels hand over and darkening
 *   towards the edge of the coarsest; bands every 2 metres of the distance to
 *   the waterline, which should run on unbroken across the handovers. Dark grey
 *   off the field.
 * - `swashHandover`: red is carrier wet coverage, green is reconstructed
 *   ground wet coverage and blue is the ground-foam replacement weight.
 *   Magenta identifies wet carrier pixels being replaced by dry ground.
 * - `swashFoamSources`: red is carrier foam density, green is wet ground
 *   field density and blue is the surf's foam on the wet ground, before
 *   texture cutting.
 * - `swashFoamCuts`: red is surface foam opacity, green is ground foam
 *   opacity and blue is the ground replacement weight, after texture cutting.
 * - `swashVisibility`: reveals discarded beach fragments in red and fragments
 *   whose selected depth lies behind the opaque surface in green. Blue is the
 *   projected ground foam density. Bypasses wet clipping and uses ground depth on
 *   valid beach pixels so otherwise invisible fragments can be inspected.
 *
 * - `swashGroundSupport`: red is the beach-bed mask, green the foam-field
 *   coverage and blue the wet ground coverage. Like `swashVisibility`, reveals
 *   clipped fragments at the ground depth to inspect the handover's support.
 *
 * Each value is a separate shader variant; the `none` variant carries no trace
 * of the others.
 *
 * @public
 */
export type WaterDebugOutput =
  | 'none'
  | 'normal'
  | 'foam'
  | 'waterDepth'
  | 'fresnel'
  | 'reflection'
  | 'refraction'
  | 'absorption'
  | 'scattering'
  | 'sunScattering'
  | 'subsurface'
  | 'subsurfaceThickness'
  | 'shadow'
  | 'specular'
  | 'depth'
  | 'interaction'
  | 'foamField'
  | 'flow'
  | 'shoreRegions'
  | 'shoreLevels'
  | 'swashHandover'
  | 'swashFoamSources'
  | 'swashFoamCuts'
  | 'swashVisibility'
  | 'swashGroundSupport';

/** Label/value pairs for {@link WaterDebugOutput}, for editor enumerations. */
export const WATER_DEBUG_OUTPUTS = [
  { label: 'None', value: 'none' },
  { label: 'Normal', value: 'normal' },
  { label: 'Foam', value: 'foam' },
  { label: 'Water depth', value: 'waterDepth' },
  { label: 'Fresnel', value: 'fresnel' },
  { label: 'Reflection', value: 'reflection' },
  { label: 'Refraction', value: 'refraction' },
  { label: 'Absorption', value: 'absorption' },
  { label: 'Scattering', value: 'scattering' },
  { label: 'Sun scattering', value: 'sunScattering' },
  { label: 'Shadow', value: 'shadow' },
  { label: 'Subsurface', value: 'subsurface' },
  { label: 'Subsurface thickness', value: 'subsurfaceThickness' },
  { label: 'Specular', value: 'specular' },
  { label: 'Depth', value: 'depth' },
  { label: 'Interaction', value: 'interaction' },
  { label: 'Foam field', value: 'foamField' },
  { label: 'Flow (hue direction, brightness speed)', value: 'flow' },
  { label: 'Shore regions (geometry)', value: 'shoreRegions' },
  { label: 'Shore field levels', value: 'shoreLevels' },
  { label: 'Swash handover (RGB)', value: 'swashHandover' },
  { label: 'Swash foam sources (RGB)', value: 'swashFoamSources' },
  { label: 'Swash foam cuts (RGB)', value: 'swashFoamCuts' },
  { label: 'Swash visibility (RGB)', value: 'swashVisibility' },
  { label: 'Swash ground support (RGB)', value: 'swashGroundSupport' }
] as const;

/** Fresnel reflectance of water at normal incidence, n = 1.333. */
const WATER_F0 = 0.02;
/** Specular roughness with the waves resolved. */
const WATER_BASE_ROUGHNESS = 0.04;
/** Specular roughness once distance has flattened the wave normals. */
const WATER_DISTANT_ROUGHNESS = 0.35;
/**
 * Largest finite half float, which the water's colour is clamped to. The sun's
 * glint off a smooth surface can exceed it, and a half float colour target then
 * stores infinity, or on some implementations loses the whole 2x2 quad to NaN.
 */
const WATER_MAX_RADIANCE = 65504;
/**
 * Slope variance of a wind-driven sea for the mean Fresnel of the slopes
 * distance flattens out of the normals, from the clean-surface fit of Cox &
 * Munk, "Measurement of the roughness of the sea surface from photographs of
 * the sun's glitter" (JOSA 44(11), 1954): upwind sigma_u^2 = 3.16e-3 U and
 * crosswind sigma_c^2 = 0.003 + 1.92e-3 U, U the wind speed in m/s.
 */
const COX_MUNK_UPWIND = 3.16e-3;
const COX_MUNK_CROSSWIND_BASE = 0.003;
const COX_MUNK_CROSSWIND = 1.92e-3;
/**
 * Roughness over which the sky reflection hands over from the sharp baked sky
 * to the environment's GGX-prefiltered radiance map.
 */
const SKY_PREFILTER_START = 0.06;
const SKY_PREFILTER_FULL = 0.15;
/** Wrap of the foam's diffuse lighting, `(N.L + w) / (1 + w)`. At 0 a lee slope is unlit. */
const FOAM_LIGHT_WRAP = 0.5;
/**
 * Share of the edge fade width over which the foam on a thin sheet fades: the
 * foam outlasts the water it floats on, down to the last centimetre or so.
 */
const FOAM_EDGE_FADE_SHARE = 0.2;
/** Index of refraction of water. Must match the caustics pass. */
const WATER_IOR = 1.333;
const AIR_TO_WATER_ETA = 1 / WATER_IOR;
const WATER_TO_AIR_ETA = WATER_IOR;
/** Cap on the refracted path, as a multiple of the straight-line distance. */
const REFRACT_MAX_PATH_RATIO = 4;
/** Steps of the refracted-ray march over {@link REFRACT_MAX_PATH_RATIO}. */
const REFRACT_MARCH_STEPS = 24;
/** Depth tolerance, in meters, for a march step to count as a hit. */
const REFRACT_MARCH_THICKNESS = 0.05;
/**
 * Frames the reflection march's step offset cycles over before it repeats, as the SSR post
 * effect's does.
 */
const SSR_STEP_OFFSET_FRAMES = 1024;
/**
 * Steps of the reflection march through the depth pyramid. They are spread evenly over the ray on
 * screen and only a hit ends the march early, so every ray that reflects the sky takes all of them.
 * Fewer steps lose thin detail such as grass blades from the reflection, which the waves hide.
 */
const SSR_MARCH_STEPS = 32;
/**
 * Fraction of the far plane an infinite surface is pulled in to. Must stay
 * below 1: the cleared depth value is tested for by equality.
 */
const INFINITE_DEPTH_PULLIN = 0.99;
/** Minimum reflection y for the sky bake lookup; its lower hemisphere is black. */
const HORIZON_REFLECT_BIAS = 0.08;
/** UV width of the band the refraction offset fades over at the screen border. */
const REFRACT_EDGE_FADE = 0.06;
/** Normalized depth at or above which the scene behind the water is sky. */
const SCENE_SKY_DEPTH01 = 0.999;
/**
 * Meters a water fragment must lie behind the depth prepass to count as hidden and go unshaded.
 * Above the 1 mm the ground foam is drawn in front of the ground.
 */
const HIDDEN_WATER_DEPTH_MARGIN = 0.05;
/** Medium path, in meters, through water with only sky behind it: deep enough to absorb everything. */
const SKY_MEDIUM_PATH = 1e4;
/** Floor on the subsurface term's sun-alignment factor. */
const SSS_SUN_ALIGN_FLOOR = 0.15;
/** Floor on the subsurface term's grazing-view factor. */
const SSS_GRAZING_FLOOR = 0.1;
/** Softplus width of the crest gate, as a fraction of the crest height. */
const SSS_HEIGHT_SOFTNESS = 0.6;
/** Least crest height the gate is worked out over, in metres. See {@link WaterMaterial.subsurfaceCrestHeight}. */
const SSS_CREST_HEIGHT_MIN = 0.05;
/** Floor on the crest gate's path length. */
const SSS_CREST_PATH_FLOOR = 0.2;
/** Extinction multiplier of the crest gate over a unit path. */
const SSS_ABSORPTION_SCALE = 3;
/**
 * Mean cosine of one scattering event. Real sea water is near 0.9, at which
 * almost nothing returns to a camera looking down.
 */
export const DEFAULT_SCATTER_ANISOTROPY = 0.7;
/** Floor on the refracted sun ray's descent; only reached by a sun below the horizon. */
const MIN_SUN_SLOPE = 0.05;
/** Refraction blur per meter of path from geometry alone, in mip widths. */
const REFRACT_BLUR_GEOMETRIC = 0.02;
/** Maps the scattering coefficient (1/m) onto refraction blur mip widths per meter. */
const REFRACT_BLUR_DENSITY = 1.5;
/** Cap on the refraction blur LOD. */
export const REFRACT_BLUR_MAX_LOD = SCENE_COLOR_MAX_LOD;
/**
 * Foam look: a white foam layer cut from the foam texture by the foam
 * density with a feathered black point, lit through a normal taken from the slope of that
 * cut over a step of a quarter texel per metre of view depth, with a narrow
 * glint; and beneath it bubbles, the same texture blurred three mips and
 * seen through the surface at a depth, tinted and lit by the sky.
 *
 * The white foam's texture drifts at FOAM_DRIFT_VELOCITY metres per second
 * where nothing carries it (see sampleFoamPattern). The bubbles drift apart
 * from it, at FOAM_BUBBLE_DRIFT metres per second down the wind, or along
 * FOAM_BUBBLE_DIRECTION without one: under the surface they are not pushed as
 * the foam on it is, and a pattern moving with the white foam reads as its
 * blurred shadow.
 */
const FOAM_DRIFT_VELOCITY = new Vector2(-0.1, -0.1);
const FOAM_BUBBLE_DRIFT = 0.5;
const FOAM_BUBBLE_DIRECTION = new Vector2(0.866, 0.5);
const FOAM_BUBBLE_MIP_SCALE = 8;
const FOAM_SPECULAR_POWER = 293;
const FOAM_SPECULAR_BOOST = 0.15;

export class WaterMaterial extends applyMaterialMixins(MeshMaterial, mixinLight) {
  private static readonly FEATURE_REFRACTION_MODE = this.defineFeature();
  private static readonly FEATURE_INFINITE = this.defineFeature();
  private static readonly FEATURE_DEBUG_OUTPUT = this.defineFeature();
  private static readonly FEATURE_SURFACE = this.defineFeature();
  private static readonly FEATURE_REST_SURFACE = this.defineFeature();
  /** The pass drawing the open water, see {@link WaterMaterial.splitsOpenWater} */
  static readonly OPEN_WATER_PASS = 1;
  private static readonly _waveUpdateState: WeakMap<WaveGenerator, number> = new WeakMap();
  private static readonly _interactionUpdateState: WeakMap<WaterInteraction, number> = new WeakMap();
  private readonly _region: Vector4;
  private _refractionScale: number;
  private _reflectionStrength: number;
  private readonly _waveGenerator: DRef<WaveGenerator>;
  private readonly _interaction: DRef<WaterInteraction>;
  /**
   * The generator the shaders and every other consumer of the surface use: the
   * base generator wrapped with the interaction field while one is attached,
   * the base generator itself otherwise.
   */
  private _effectiveWaveGenerator: Nullable<WaveGenerator>;
  /** Settings of the shore waves, shared by reference with their generator. */
  private readonly _shoreWaves: ShoreWaveSettings = {
    height: 0,
    wavelength: 8,
    period: 6,
    zone: 20,
    sharpness: 0.7,
    lean: 0.5,
    irregularity: 0.6,
    waveFoamStrength: 1,
    waveFoamCoverage: 0.55,
    shorelineFoamMaxDepth: 0.65,
    shorelineFoamStrength: 2,
    wallFoamStrength: 1,
    wallFoamMinSpeed: 0.2,
    wallFoamMaxSpeed: 1.5,
    wallFoamDrift: 0.3,
    surfFoamDuration: 1.5,
    foamSettleDepth: 0.02,
    foamDriftDepth: 0.3,
    settledFoamFade: 0.25
  };
  /** The shore wave layer of the effective generator, while the waves are on. */
  private _shoreWaveGenerator: Nullable<ShoreWaveGenerator> = null;
  /** Foam with memory, carried by the water; kept across rebuilds of the generators. */
  private readonly _foamField = new WaterFoamField();
  /** The foam field layered over the base generator, innermost in the effective generator. */
  private _foamFieldGenerator: Nullable<FoamFieldWaveGenerator> = null;
  /** The water's flow, see {@link WaterMaterial.flowMap}. */
  private _flowMap: Nullable<WaterFlowMap> = null;
  /** Seconds each phase of the flowing waves lasts, see {@link FlowWaveGenerator.period}. */
  private _flowPeriod = 2;
  /** Carries the base generator's normals along the flow, under the foam field, while there is a flow map. */
  private _flowGenerator: Nullable<FlowWaveGenerator> = null;
  /** Scales of the foam the flow makes: (whitewater, confluence, obstacles, 0), see {@link FlowFoamSource}. */
  private readonly _flowFoam = new Vector4(1, 1, 1, 0);
  /** The foam the flow makes, over the waves' foam, while there is a flow map. */
  private _flowFoamSource: Nullable<FlowFoamSource> = null;
  /**
   * The interaction layer of the effective generator while a field is attached,
   * wherever it sits in the chain (the shore waves wrap it when they are on).
   */
  private _interactiveWaveGenerator: Nullable<InteractiveWaveGenerator> = null;
  /** What feeds the foam field: the shore waves while they are on, else the open water. */
  private _foamSource: Nullable<FoamFieldSource> = null;
  /** Frame the foam field was last stepped in. */
  private _foamFrameId = -1;
  /** Frame of the last update. */
  private _frameId = 0;
  private _edgeFadeWidth = 0.05;
  /**
   * Thickness in metres over which a thin sheet of water fades in from the
   * ground under it, so swash running up the sand shows the sand through it.
   * 0 disables it.
   */
  get edgeFadeWidth() {
    return this._edgeFadeWidth;
  }
  set edgeFadeWidth(val: number) {
    val = Math.max(0, val);
    if (val !== this._edgeFadeWidth) {
      this._edgeFadeWidth = val;
      this.uniformChanged();
    }
  }
  /** Seconds of water clock at the last update, for the shore waves. */
  private _waveClock = 0;
  /** Wave uniform version last written, per bind group. */
  private _waveVersionByBindGroup: WeakMap<BindGroup, number>;
  private readonly _clipmapInfo: Vector4;
  private readonly _clipmapGridInfo: Vector4;
  /** (mesh vertex spacing in metres, 0, 0, 0), for a mesh surface. */
  private readonly _surfaceParams: Vector4;
  private _skirtDistance: number;
  /**
   * (max distance, iterations, thickness, pixel stride) of the reflection march used without a
   * depth pyramid
   */
  private readonly _ssrParams: Vector4;
  /** (wind direction x, z, Cox-Munk upwind slope variance, crosswind slope variance) */
  private readonly _unresolvedSlope: Vector4;
  /** sigma_a, 1/m, per RGB channel. */
  private readonly _absorption: Vector3;
  /** sigma_s, 1/m, per RGB channel. */
  private readonly _scattering: Vector3;
  /** sigma_t = sigma_a + sigma_s. */
  private readonly _extinction: Vector3;
  /** sigma_s / sigma_t. */
  private readonly _scatterAlbedo: Vector3;
  private _absorptionScale: number;
  private _scatteringScale: number;
  private _causticsEnabled: boolean;
  private _causticsIntensity: number;
  private _causticsDepth: number;
  private _causticsRange: number;
  private _causticsFadeDistance: number;
  private _causticsWarp: number;
  private _causticsMinDepth: number;
  private _causticsSceneDepth: boolean;
  private _causticsDefocus: number;
  private _causticsResolution: number;
  private _causticsPhotonResolution: number;
  private _causticsBlurPasses: number;
  private _causticsTemporalStrength: number;
  private _underwaterEnabled: boolean;
  private _underwaterAmbientIntensity: number;
  private _underwaterGodRays: boolean;
  private _underwaterGodRayIntensity: number;
  private _underwaterGodRaySteps: number;
  private _underwaterGodRayShadow: boolean;
  private _underwaterHysteresis: number;
  private _subsurfaceIntensity: number;
  private _subsurfaceCrestHeight: number;
  private readonly _subsurfaceTint: Vector3;
  private readonly _subsurfaceParams: Vector4;
  private _sunScatteringIntensity: number;
  private _scatterAnisotropy: number;
  private readonly _sunScatterParams: Vector4;
  private _refractionBlur: number;
  private _cheapRefractionDepth: number;
  private _foamAmount: number;
  private _foamFalloff: number;
  private readonly _foamColor: Vector3;
  private readonly _foamParams: Vector4;
  private _foamFeather: number;
  private _foamNormalStrength: number;
  private readonly _foamBubbleColor: Vector3;
  private _foamBubbleCoverage: number;
  private _foamBubbleDepth: number;
  private readonly _foamBubbleDrift: Vector2;
  private readonly _foamLookParams: Vector4;
  private readonly _foamTexture: DRef<Texture2D>;
  private _foamTextureSize = 4;
  constructor() {
    super();
    this._region = new Vector4(-99999, -99999, 99999, 99999);
    this._absorption = new Vector3(1.0, 0.25, 0.15);
    this._scattering = new Vector3(0.05, 0.12, 0.18);
    this._extinction = new Vector3();
    this._scatterAlbedo = new Vector3();
    this._absorptionScale = 1;
    this._scatteringScale = 1;
    this._updateMediumCoefficients();
    this._clipmapInfo = new Vector4();
    this._clipmapGridInfo = new Vector4();
    this._surfaceParams = new Vector4();
    this._skirtDistance = 0;
    this._waveGenerator = new DRef();
    this._interaction = new DRef();
    this._effectiveWaveGenerator = null;
    this._waveVersionByBindGroup = new WeakMap();
    this._ssrParams = new Vector4(1000, 160, 0.5, 2);
    this._unresolvedSlope = new Vector4();
    this._refractionScale = 1;
    this._reflectionStrength = 1;
    this._causticsEnabled = true;
    this._causticsIntensity = 1;
    this._causticsDepth = 4;
    this._causticsRange = 60;
    this._causticsFadeDistance = 0;
    this._causticsWarp = 1.5;
    this._causticsMinDepth = 0.15;
    this._causticsSceneDepth = true;
    this._causticsDefocus = 0.12;
    this._causticsResolution = 1024;
    this._causticsPhotonResolution = 0;
    this._causticsBlurPasses = 2;
    this._causticsTemporalStrength = 0.85;
    this._underwaterEnabled = true;
    this._underwaterAmbientIntensity = 1;
    this._underwaterGodRays = true;
    this._underwaterGodRayIntensity = 1;
    this._underwaterGodRaySteps = 24;
    this._underwaterGodRayShadow = false;
    this._underwaterHysteresis = 0.05;
    this._subsurfaceIntensity = 0.5;
    this._subsurfaceCrestHeight = 1.5;
    this._subsurfaceTint = new Vector3(0.86, 0.98, 0.71);
    this._subsurfaceParams = new Vector4();
    this._sunScatteringIntensity = 1;
    this._scatterAnisotropy = DEFAULT_SCATTER_ANISOTROPY;
    this._sunScatterParams = new Vector4();
    this._refractionBlur = 1;
    this._cheapRefractionDepth = 1;
    this._foamAmount = 1;
    this._foamFalloff = 1.5;
    this._foamColor = new Vector3(0.92, 0.95, 0.97);
    this._foamParams = new Vector4();
    // Foam look defaults
    this._foamFeather = 0.4;
    this._foamNormalStrength = 3.5;
    this._foamBubbleColor = new Vector3(0.64, 0.83, 0.82);
    this._foamBubbleCoverage = 1.68;
    this._foamBubbleDepth = 0.14;
    this._foamBubbleDrift = new Vector2();
    this._foamLookParams = new Vector4();
    this._foamTexture = new DRef();
    this.cullMode = 'none';
    this.useFeature(WaterMaterial.FEATURE_REFRACTION_MODE, 'march' as WaterRefractionMode);
    this.useFeature(WaterMaterial.FEATURE_INFINITE, false);
    this.useFeature(WaterMaterial.FEATURE_DEBUG_OUTPUT, 'none' as WaterDebugOutput);
    this.useFeature(WaterMaterial.FEATURE_SURFACE, 'clipmap');
    this.useFeature(WaterMaterial.FEATURE_REST_SURFACE, 'level' as WaterRestSurface);
    this.numPasses = 2;
  }
  /** {@inheritDoc Material.onDispose} */
  protected onDispose() {
    super.onDispose();
    this._waveGenerator.dispose();
    this._interaction.dispose();
    this._shoreWaveGenerator?.dispose();
    this._shoreWaveGenerator = null;
    this._foamFieldGenerator?.dispose();
    this._foamFieldGenerator = null;
    this._flowGenerator?.dispose();
    this._flowGenerator = null;
    // Owned by the water that set it
    this._flowMap = null;
    this._foamSource = null;
    this._interactiveWaveGenerator = null;
    this._foamField.dispose();
    this._effectiveWaveGenerator = null;
    this._foamTexture.dispose();
  }
  /** @internal */
  get region() {
    return this._region;
  }
  /** @internal */
  set region(val: Vector4) {
    if (!val.equalsTo(this._region)) {
      this._region.set(val);
      this.uniformChanged();
    }
  }
  /**
   * The wave generator the surface is evaluated with.
   *
   * While an {@link interaction} is attached this is a wrapper that layers the
   * interaction field over {@link baseWaveGenerator}; every consumer of the
   * surface (the shaders, the surface-point query, the caustics) goes through
   * it and sees one displaced surface. Setting it sets the base generator.
   */
  get waveGenerator() {
    return this._effectiveWaveGenerator;
  }
  set waveGenerator(waveGenerator: Nullable<WaveGenerator>) {
    if (this._waveGenerator.get() !== waveGenerator) {
      this._waveGenerator.set(waveGenerator);
      this._rebuildEffectiveWaveGenerator();
    }
  }
  /** The generator supplying the ambient surface, without any interaction field. */
  get baseWaveGenerator() {
    return this._waveGenerator.get();
  }
  /**
   * Dynamic height field layered over the surface, or null for none. See
   * {@link WaterInteraction}.
   *
   * Ignored, with the base generator used on its own, on a device that cannot
   * host the field.
   */
  get interaction() {
    return this._interaction.get();
  }
  set interaction(val: Nullable<WaterInteraction>) {
    if (this._interaction.get() !== val) {
      this._interaction.set(val);
      this._rebuildEffectiveWaveGenerator();
    }
  }
  /**
   * The velocity of the water, which carries the waves' normals, the foam and its texture along;
   * null for still water. Set by a water whose surface flows, such as a river, which draws its
   * channels into it.
   * @internal
   */
  get flowMap() {
    return this._flowMap;
  }
  /** @internal */
  set flowMap(val: Nullable<WaterFlowMap>) {
    if (val !== this._flowMap) {
      this._flowMap = val;
      this._rebuildEffectiveWaveGenerator();
    }
  }
  /**
   * Seconds each of the two phases of the flowing waves slides along the flow before it is set
   * back, see {@link flowMap}: longer stretches the waves further where the flow speeds up or
   * turns, shorter shows the fade between the phases more often.
   */
  get flowPeriod() {
    return this._flowPeriod;
  }
  set flowPeriod(val: number) {
    this._flowPeriod = Math.max(0.1, val);
    if (this._flowGenerator) {
      this._flowGenerator.period = this._flowPeriod;
    }
  }
  /**
   * Scale of the foam where the flow runs rapid, from a Froude number of 1 (none) to 2 (all of it);
   * 0 for none. See {@link flowMap}.
   */
  get whitewaterFoam() {
    return this._flowFoam.x;
  }
  set whitewaterFoam(val: number) {
    this._flowFoam.x = Math.max(0, val);
  }
  /** Scale of the foam along the line where a tributary's flow mixes with its outlet's; 0 for none. */
  get confluenceFoam() {
    return this._flowFoam.y;
  }
  set confluenceFoam(val: number) {
    this._flowFoam.y = Math.max(0, val);
  }
  /**
   * Scale of the foam where the flow drives against obstacles standing in it, found in the scene's
   * signed distance field (WebGPU, with the scene field on); 0 for none.
   */
  get obstacleFoam() {
    return this._flowFoam.z;
  }
  set obstacleFoam(val: number) {
    this._flowFoam.z = Math.max(0, val);
  }
  /** @internal */
  private _rebuildEffectiveWaveGenerator() {
    const base = this._waveGenerator.get();
    const interaction = this._interaction.get();
    this._shoreWaveGenerator?.dispose();
    this._shoreWaveGenerator = null;
    this._foamFieldGenerator?.dispose();
    this._foamFieldGenerator = null;
    this._flowGenerator?.dispose();
    this._flowGenerator = null;
    this._flowFoamSource = null;
    this._foamSource = null;
    // A field left behind must not hold on to the generators disposed here
    this._interactiveWaveGenerator?.interaction.setAmbientSurface(null);
    this._interactiveWaveGenerator?.interaction.setFlow(null);
    this._interactiveWaveGenerator = null;
    let effective: Nullable<WaveGenerator> = null;
    if (base) {
      // Innermost the flow, which carries the waves' normals: the layers over it are evaluated
      // where they are
      let inner: WaveGenerator = base;
      if (this._flowMap) {
        this._flowGenerator = new FlowWaveGenerator(base, this._flowMap);
        this._flowGenerator.period = this._flowPeriod;
        inner = this._flowGenerator;
      }
      // Then the foam field, whose foam the shore waves and the
      // interaction field compose theirs over
      this._foamFieldGenerator = new FoamFieldWaveGenerator(inner, this._foamField);
      effective = this._foamFieldGenerator;
      this._foamSource = new WaveFoamSource(
        inner,
        this._foamField,
        this._flowGenerator ? this._flowMap : null
      );
      if (this._flowGenerator) {
        this._flowFoamSource = new FlowFoamSource(this._foamSource, this._flowMap!, this._flowFoam);
        this._foamSource = this._flowFoamSource;
      }
    }
    // The shore waves run up from one level: none on a sloped surface. Nor off
    // WebGPU, where the waterline fields they read are never built: their
    // textures would only push the shader past WebGL 2's 16 texture units
    if (effective && this._shoreWaves.height > 0 && !this.slopedRest && getDevice().type === 'webgpu') {
      this._shoreWaveGenerator = new ShoreWaveGenerator(effective, this._shoreWaves, this._foamSource!);
      this._foamFieldGenerator!.flowSource = this._shoreWaveGenerator;
      this._foamSource = this._shoreWaveGenerator;
      effective = this._shoreWaveGenerator;
    }
    // Outermost the interaction field: its ripples ride the shore waves rather
    // than being faded with the open water's chop near the shore, and a query
    // of the surface without the disturbers finds it on top to rebuild
    if (effective && interaction && interaction.isOk()) {
      // The field reads the surface beneath it under each disturber, so a hull
      // riding the waves is measured against the water it floats on
      interaction.setAmbientSurface(effective);
      // And is carried along by the flow the waves are
      interaction.setFlow(this._flowGenerator ? this._flowMap : null);
      effective = new InteractiveWaveGenerator(effective, interaction);
      this._interactiveWaveGenerator = effective as InteractiveWaveGenerator;
      interaction.ensureResources();
    }
    this._effectiveWaveGenerator = effective;
    // Bind groups are pooled; a stale version must not suppress the upload.
    this._waveVersionByBindGroup = new WeakMap();
    this.optionChanged(true);
  }
  /** How the refracted view sample is located. Defaults to `march`. Compile-time feature. */
  get refractionMode(): WaterRefractionMode {
    return this.featureUsed<WaterRefractionMode>(WaterMaterial.FEATURE_REFRACTION_MODE) ?? 'march';
  }
  set refractionMode(val: WaterRefractionMode) {
    if (val !== this.refractionMode) {
      this.useFeature(WaterMaterial.FEATURE_REFRACTION_MODE, val);
    }
  }
  /**
   * Which intermediate shading term to display instead of the final colour.
   * Defaults to `none`. See {@link WaterDebugOutput}.
   */
  get debugOutput(): WaterDebugOutput {
    return this.featureUsed<WaterDebugOutput>(WaterMaterial.FEATURE_DEBUG_OUTPUT) ?? 'none';
  }
  set debugOutput(val: WaterDebugOutput) {
    if (val !== this.debugOutput) {
      this.useFeature(WaterMaterial.FEATURE_DEBUG_OUTPUT, val);
    }
  }
  /**
   * Whether the surface reaches the horizon rather than ending at {@link region}.
   * Off by default. The clipmap's outermost ring becomes a horizon skirt.
   *
   * Only a clipmap surface can be infinite: reads false while the surface is a
   * mesh, which keeps the setting for when it is a clipmap again.
   */
  get infinite(): boolean {
    return (
      (this.featureUsed<boolean>(WaterMaterial.FEATURE_INFINITE) ?? false) && this.surfaceMode === 'clipmap'
    );
  }
  set infinite(val: boolean) {
    if (!!val !== (this.featureUsed<boolean>(WaterMaterial.FEATURE_INFINITE) ?? false)) {
      this.useFeature(WaterMaterial.FEATURE_INFINITE, !!val);
    }
  }
  /**
   * What the surface is drawn with: the clipmap of an open sea, or a mesh whose
   * local y = 0 plane is the water's outline. Set by the water node.
   * @internal
   */
  get surfaceMode(): 'clipmap' | 'mesh' {
    return this.featureUsed<'clipmap' | 'mesh'>(WaterMaterial.FEATURE_SURFACE) ?? 'clipmap';
  }
  set surfaceMode(val: 'clipmap' | 'mesh') {
    if (val !== this.surfaceMode) {
      const sloped = this.slopedRest;
      this.useFeature(WaterMaterial.FEATURE_SURFACE, val);
      if (this.slopedRest !== sloped) {
        this._rebuildEffectiveWaveGenerator();
      }
    }
  }
  /**
   * Where the still water lies on a mesh surface: `level` for the mesh's local
   * y = 0 plane at the node's height, `mesh` for the mesh's own heights, a
   * surface that may slope, as a river's does. Set by the water node; read only
   * while {@link surfaceMode} is `mesh`.
   * @internal
   */
  get restSurface(): WaterRestSurface {
    return this.featureUsed<WaterRestSurface>(WaterMaterial.FEATURE_REST_SURFACE) ?? 'level';
  }
  set restSurface(val: WaterRestSurface) {
    if (val !== this.restSurface) {
      const sloped = this.slopedRest;
      this.useFeature(WaterMaterial.FEATURE_REST_SURFACE, val);
      if (this.slopedRest !== sloped) {
        this._rebuildEffectiveWaveGenerator();
      }
    }
  }
  /**
   * Whether the still water is the surface mesh's own, which may slope: the
   * waves ride the mesh, and the shore waves, which need one level, are off.
   * @internal
   */
  get slopedRest() {
    return this.surfaceMode === 'mesh' && this.restSurface === 'mesh';
  }
  /**
   * The normal of the still water in a fragment shader: the mesh's own on a
   * sloped rest surface (see {@link slopedRest}), else straight up.
   * @internal
   */
  private restUp(scope: PBInsideFunctionScope): PBShaderExp {
    return this.slopedRest ? scope[REST_NORMAL_GLOBAL] : scope.$builder.vec3(0, 1, 0);
  }
  /**
   * How deep a scene point lies under the surface in a fragment shader: straight down from the
   * surface at its own XZ. On level water the difference of the two heights; on a sloped rest
   * surface the depth under the plane of the still water through the surface point, since the
   * scene point a view ray reaches behind the surface may lie far along the slope from where the
   * ray entered: looking up a stream at a grazing angle, the bed it reaches upstream stands above
   * the point it entered at, though under the water there.
   * @param surfacePos - World position of the surface point
   * @param scenePos - World position of the scene point behind it
   * @internal
   */
  private depthUnderSurface(scope: PBInsideFunctionScope, surfacePos: PBShaderExp, scenePos: PBShaderExp) {
    const pb = scope.$builder;
    if (!this.slopedRest) {
      return pb.sub(surfacePos.y, scenePos.y);
    }
    const up = this.restUp(scope);
    return pb.div(pb.dot(up, pb.sub(surfacePos, scenePos)), pb.max(up.y, 1e-3));
  }
  /** Whether fragments outside {@link region} are discarded: a bounded clipmap surface. */
  private get clippedToRegion() {
    return this.surfaceMode === 'clipmap' && !this.infinite;
  }
  /** Absorption coefficient sigma_a in 1/m, per RGB channel. */
  get absorption() {
    return this._absorption;
  }
  set absorption(val: Vector3) {
    if (!val.equalsTo(this._absorption)) {
      this._absorption.set(val);
      this._updateMediumCoefficients();
      this.uniformChanged();
    }
  }
  /** Scale for the absorption coefficient. */
  get absorptionScale() {
    return this._absorptionScale;
  }
  set absorptionScale(val: number) {
    if (val !== this._absorptionScale) {
      this._absorptionScale = val;
      this._updateMediumCoefficients();
      this.uniformChanged();
    }
  }
  /** Scattering coefficient sigma_s in 1/m, per RGB channel. */
  get scattering() {
    return this._scattering;
  }
  set scattering(val: Vector3) {
    if (!val.equalsTo(this._scattering)) {
      this._scattering.set(val);
      this._updateMediumCoefficients();
      this.uniformChanged();
    }
  }
  /** Scale for the scattering coefficient. */
  get scatteringScale() {
    return this._scatteringScale;
  }
  set scatteringScale(val: number) {
    if (val !== this._scatteringScale) {
      this._scatteringScale = val;
      this._updateMediumCoefficients();
      this.uniformChanged();
    }
  }
  /** sigma_t = sigma_a + sigma_s in 1/m. Shared with the caustics pass. Do not mutate. */
  get extinction() {
    return this._extinction;
  }
  /** Single-scattering albedo sigma_s / sigma_t. Do not mutate. */
  get scatterAlbedo() {
    return this._scatterAlbedo;
  }
  /**
   * Whether a camera inside this body of water sees the medium applied to the
   * whole scene. Uses the same coefficients as the surface shading.
   */
  get underwaterEnabled() {
    return this._underwaterEnabled;
  }
  set underwaterEnabled(val: boolean) {
    this._underwaterEnabled = !!val;
  }
  /** Scale on the downwelling sky radiance lighting the column from inside, 1 for physical. */
  get underwaterAmbientIntensity() {
    return this._underwaterAmbientIntensity;
  }
  set underwaterAmbientIntensity(val: number) {
    this._underwaterAmbientIntensity = Math.max(0, val);
  }
  /**
   * Whether sunlight shafts are marched through the water column. Reads the
   * caustic map, so it is off wherever that is unavailable.
   */
  get underwaterGodRays() {
    return this._underwaterGodRays;
  }
  set underwaterGodRays(val: boolean) {
    this._underwaterGodRays = !!val;
  }
  /** Strength of the light shafts, 1 for the value the medium implies. */
  get underwaterGodRayIntensity() {
    return this._underwaterGodRayIntensity;
  }
  set underwaterGodRayIntensity(val: number) {
    this._underwaterGodRayIntensity = Math.max(0, val);
  }
  /** Samples per view ray for the light shafts. Dithered; below about 8 reads as noise. */
  get underwaterGodRaySteps() {
    return this._underwaterGodRaySteps;
  }
  set underwaterGodRaySteps(val: number) {
    this._underwaterGodRaySteps = Math.max(1, Math.floor(val));
  }
  /**
   * Whether geometry in the water breaks the light shafts. Off by default; one
   * shadow map lookup per march step, roughly doubling the shafts' cost.
   */
  get underwaterGodRayShadow() {
    return this._underwaterGodRayShadow;
  }
  set underwaterGodRayShadow(val: boolean) {
    this._underwaterGodRayShadow = !!val;
  }
  /**
   * Half-width in meters of the dead band the submerged test uses around the
   * rest plane, so a camera at water level does not flip state every frame.
   */
  get underwaterHysteresis() {
    return this._underwaterHysteresis;
  }
  set underwaterHysteresis(val: number) {
    this._underwaterHysteresis = Math.max(0, val);
  }
  /**
   * Whether this water projects caustics onto the geometry below it. Requires a
   * shadow-casting directional light.
   */
  get causticsEnabled() {
    return this._causticsEnabled;
  }
  set causticsEnabled(val: boolean) {
    this._causticsEnabled = !!val;
  }
  /** Strength of the caustic contrast. 0 leaves the light unmodulated. */
  get causticsIntensity() {
    return this._causticsIntensity;
  }
  set causticsIntensity(val: number) {
    this._causticsIntensity = val;
  }
  /** Depth in meters below the surface where the caustics are in focus. */
  get causticsDepth() {
    return this._causticsDepth;
  }
  set causticsDepth(val: number) {
    this._causticsDepth = Math.max(0.01, val);
  }
  /** Furthest distance in meters from the camera the caustic map reaches. */
  get causticsRange() {
    return this._causticsRange;
  }
  set causticsRange(val: number) {
    this._causticsRange = Math.max(1, val);
  }
  /**
   * Width in meters of the fade band at the edge of the caustic map, or 0 to
   * derive it from {@link causticsRange}. Capped at 90% of the range.
   */
  get causticsFadeDistance() {
    return this._causticsFadeDistance;
  }
  set causticsFadeDistance(val: number) {
    this._causticsFadeDistance = Math.max(0, val);
  }
  /**
   * Whether photons land on the scene (via the sun's shadow cascade) instead of
   * on a plane at {@link causticsDepth}. On by default.
   */
  get causticsSceneDepth() {
    return this._causticsSceneDepth;
  }
  set causticsSceneDepth(val: boolean) {
    this._causticsSceneDepth = !!val;
  }
  /**
   * How strongly caustic map texels are concentrated near the camera, 0 for
   * uniform. Density is `1 + warp` times uniform at the centre and
   * `1 / (1 + warp)` at the border. Ignored while the map fits the water.
   */
  get causticsWarp() {
    return this._causticsWarp;
  }
  set causticsWarp(val: number) {
    this._causticsWarp = Math.max(0, Math.min(8, val));
  }
  /**
   * Water depth in metres below which no caustics show, faded in over half
   * of it either side; 0 shows them right up to the water's edge.
   */
  get causticsMinDepth() {
    return this._causticsMinDepth;
  }
  set causticsMinDepth(val: number) {
    this._causticsMinDepth = Math.max(0, val);
  }
  /** Caustic contrast falloff per meter away from {@link causticsDepth}. */
  get causticsDefocus() {
    return this._causticsDefocus;
  }
  set causticsDefocus(val: number) {
    this._causticsDefocus = Math.max(0, val);
  }
  /** Edge length of the square caustic map. */
  get causticsResolution() {
    return this._causticsResolution;
  }
  set causticsResolution(val: number) {
    this._causticsResolution = Math.max(16, Math.min(2048, val | 0));
  }
  /** Edge length of the photon grid, or 0 to size it from the map. Cost is quadratic. */
  get causticsPhotonResolution() {
    return this._causticsPhotonResolution;
  }
  set causticsPhotonResolution(val: number) {
    const n = val | 0;
    this._causticsPhotonResolution = n <= 0 ? 0 : Math.max(16, Math.min(4096, n));
  }
  /** Number of 2x2 blur iterations on the caustic map. Rounded up to even. */
  get causticsBlurPasses() {
    return this._causticsBlurPasses;
  }
  set causticsBlurPasses(val: number) {
    const clamped = Math.max(0, Math.min(4, val | 0));
    this._causticsBlurPasses = clamped + (clamped & 1);
  }
  /** Weight of the previous frame's caustic map in the current one, 0 to disable. */
  get causticsTemporalStrength() {
    return this._causticsTemporalStrength;
  }
  set causticsTemporalStrength(val: number) {
    this._causticsTemporalStrength = Math.max(0, Math.min(0.95, val));
  }
  /**
   * Strength of the glow of a backlit wave crest, 0 to disable. Authored, not
   * scaled by the light's intensity; {@link subsurfaceTint} supplies the hue.
   */
  get subsurfaceIntensity() {
    return this._subsurfaceIntensity;
  }
  set subsurfaceIntensity(val: number) {
    if (val !== this._subsurfaceIntensity) {
      this._subsurfaceIntensity = Math.max(0, val);
      this.uniformChanged();
    }
  }
  /**
   * Height above the still-water level, in meters, over which the lit wall of
   * a crest thins by a factor of `e`. Lower for a calm sea, higher so only the
   * tallest crests glow.
   */
  get subsurfaceCrestHeight() {
    return this._subsurfaceCrestHeight;
  }
  set subsurfaceCrestHeight(val: number) {
    // The gate softens over SSS_HEIGHT_SOFTNESS of this; too small a height
    // makes it a hard step at the still-water level.
    const clamped = Math.max(SSS_CREST_HEIGHT_MIN, val);
    if (clamped !== this._subsurfaceCrestHeight) {
      this._subsurfaceCrestHeight = clamped;
      this.uniformChanged();
    }
  }
  /** Colour of the crest glow, before the crest gate tints it with the medium's extinction. */
  get subsurfaceTint() {
    return this._subsurfaceTint;
  }
  set subsurfaceTint(val: Vector3) {
    if (!val.equalsTo(this._subsurfaceTint)) {
      this._subsurfaceTint.set(val);
      this.uniformChanged();
    }
  }
  /**
   * Strength of the sunlight scattered out of the water column towards the eye,
   * 1 for the physical value. 0 disables the term.
   */
  get sunScatteringIntensity() {
    return this._sunScatteringIntensity;
  }
  set sunScatteringIntensity(val: number) {
    const clamped = Math.max(0, val);
    if (clamped !== this._sunScatteringIntensity) {
      this._sunScatteringIntensity = clamped;
      this.uniformChanged();
    }
  }
  /**
   * Fixed depth in meters the `offset` refraction mode steps along the refracted
   * ray. Ignored by `march`. Deliberately not the scene distance, which would
   * double submerged objects across their silhouette.
   */
  get cheapRefractionDepth() {
    return this._cheapRefractionDepth;
  }
  set cheapRefractionDepth(val: number) {
    const clamped = Math.max(0, val);
    if (clamped !== this._cheapRefractionDepth) {
      this._cheapRefractionDepth = clamped;
      this.uniformChanged();
    }
  }
  /** Scale on the medium's refraction blur. 0 is sharp, 1 is what the medium implies. */
  get refractionBlur() {
    return this._refractionBlur;
  }
  set refractionBlur(val: number) {
    const clamped = Math.max(0, val);
    if (clamped !== this._refractionBlur) {
      this._refractionBlur = clamped;
      this.uniformChanged();
    }
  }
  /** Mean cosine of a single scattering event, in `[0, 0.95]`. 0 is isotropic. */
  get scatterAnisotropy() {
    return this._scatterAnisotropy;
  }
  set scatterAnisotropy(val: number) {
    const clamped = Math.max(0, Math.min(0.95, val));
    if (clamped !== this._scatterAnisotropy) {
      this._scatterAnisotropy = clamped;
      this.uniformChanged();
    }
  }
  /** Scale from the generator's fold measure to foam coverage, 0 to disable. */
  get foamAmount() {
    return this._foamAmount;
  }
  set foamAmount(val: number) {
    if (val !== this._foamAmount) {
      this._foamAmount = Math.max(0, val);
      this.uniformChanged();
    }
  }
  /** Power applied to foam coverage before scaling. Above 1 restricts foam to broken crests. */
  get foamFalloff() {
    return this._foamFalloff;
  }
  set foamFalloff(val: number) {
    if (val !== this._foamFalloff) {
      this._foamFalloff = Math.max(0.01, val);
      this.uniformChanged();
    }
  }
  /** Diffuse albedo of the foam. */
  get foamColor() {
    return this._foamColor;
  }
  set foamColor(val: Vector3) {
    if (!val.equalsTo(this._foamColor)) {
      this._foamColor.set(val);
      this.uniformChanged();
    }
  }
  /**
   * How gradually the white foam fades out at its edges, from a crisp cut
   * (near 0) to a soft blend into the bubbles beneath (1).
   */
  get foamFeather() {
    return this._foamFeather;
  }
  set foamFeather(val: number) {
    const clamped = Math.min(Math.max(val, 0.001), 1);
    if (clamped !== this._foamFeather) {
      this._foamFeather = clamped;
      this.uniformChanged();
    }
  }
  /** How much the white foam is lit as a lumpy relief rather than a flat sheet, 0 for flat. */
  get foamNormalStrength() {
    return this._foamNormalStrength;
  }
  set foamNormalStrength(val: number) {
    const clamped = Math.max(0, val);
    if (clamped !== this._foamNormalStrength) {
      this._foamNormalStrength = clamped;
      this.uniformChanged();
    }
  }
  /** Tint of the bubbles under the white foam, lit by the sky. */
  get foamBubbleColor() {
    return this._foamBubbleColor;
  }
  set foamBubbleColor(val: Vector3) {
    if (!val.equalsTo(this._foamBubbleColor)) {
      this._foamBubbleColor.set(val);
      this.uniformChanged();
    }
  }
  /** How far the bubbles spread around the white foam and how strongly they show, 0 for none. */
  get foamBubbleCoverage() {
    return this._foamBubbleCoverage;
  }
  set foamBubbleCoverage(val: number) {
    const clamped = Math.max(0, val);
    if (clamped !== this._foamBubbleCoverage) {
      this._foamBubbleCoverage = clamped;
      this.uniformChanged();
    }
  }
  /**
   * Texture the foam is cut from, its value in the red channel: the foam
   * density uncovers it from its brightest parts down, so bright clumps show
   * first and dark holes last. Null for the built-in bubble pattern (see
   * getDefaultFoamTexture), which reads as a texture of one's own would.
   * Tiles every {@link foamTextureSize} metres.
   */
  get foamTexture(): Nullable<Texture2D> {
    return this._foamTexture.get() ?? null;
  }
  set foamTexture(tex: Nullable<Texture2D>) {
    if (tex !== this.foamTexture) {
      this._foamTexture.set(tex);
      this.uniformChanged();
    }
  }
  /**
   * Metres of water one repeat of the {@link foamTexture} covers near the view.
   * Farther off, where a texel falls under a pixel, the foam repeats over
   * twice this, four times, and so on: a texture filtered smoother than its
   * own texels loses the grey levels a foam density uncovers.
   */
  get foamTextureSize() {
    return this._foamTextureSize;
  }
  set foamTextureSize(val: number) {
    const clamped = Math.max(0.01, val);
    if (clamped !== this._foamTextureSize) {
      this._foamTextureSize = clamped;
      this.uniformChanged();
    }
  }
  /** How deep under the surface the bubbles seem to float, in metres; they shift against the foam as the view moves. */
  get foamBubbleDepth() {
    return this._foamBubbleDepth;
  }
  set foamBubbleDepth(val: number) {
    const clamped = Math.max(0, val);
    if (clamped !== this._foamBubbleDepth) {
      this._foamBubbleDepth = clamped;
      this.uniformChanged();
    }
  }
  /** @internal */
  private _updateMediumCoefficients() {
    this._extinction.setXYZ(
      this._absorption.x * this._absorptionScale + this._scattering.x * this._scatteringScale,
      this._absorption.y * this._absorptionScale + this._scattering.y * this._scatteringScale,
      this._absorption.z * this._absorptionScale + this._scattering.z * this._scatteringScale
    );
    this._scatterAlbedo.setXYZ(
      this._extinction.x > 0 ? (this._scattering.x * this._scatteringScale) / this._extinction.x : 0,
      this._extinction.y > 0 ? (this._scattering.y * this._scatteringScale) / this._extinction.y : 0,
      this._extinction.z > 0 ? (this._scattering.z * this._scatteringScale) / this._extinction.z : 0
    );
  }
  /** Artistic scale on the refracted view offset. 1 is physical, 0 disables it. */
  get refractionScale() {
    return this._refractionScale;
  }
  set refractionScale(val) {
    const clamped = Math.max(0, val);
    if (clamped !== this._refractionScale) {
      this._refractionScale = clamped;
      this.uniformChanged();
    }
  }
  /** Scale on the Fresnel reflectance, 1 for physical. Scales F0 too, so 0 kills specular. */
  get reflectionStrength() {
    return this._reflectionStrength;
  }
  set reflectionStrength(val) {
    const clamped = Math.max(0, Math.min(1, val));
    if (clamped !== this._reflectionStrength) {
      this._reflectionStrength = clamped;
      this.uniformChanged();
    }
  }
  needSceneColor() {
    return true;
  }
  needSceneDepth() {
    return true;
  }
  protected _createHash() {
    return `${super._createHash()}:${this.waveGenerator?.getHash() ?? ''}`;
  }
  setClipmapInfo(rotation: number, scale: number, offsetX: number, offsetY: number) {
    this._clipmapInfo.setXYZW(rotation, scale, offsetX, offsetY);
    this.uniformChanged();
  }
  /**
   * @param tileResolution - Cells along a clipmap tile, for the spacing of the
   *   mesh vertices the wave generator band-limits to; 0 for no limit.
   */
  setClipmapGridInfo(gridScale: number, gridOffsetX: number, gridOffsetY: number, tileResolution = 0) {
    if (
      this._clipmapGridInfo.x !== gridScale ||
      this._clipmapGridInfo.y !== gridOffsetX ||
      this._clipmapGridInfo.z !== gridOffsetY ||
      this._clipmapGridInfo.w !== tileResolution
    ) {
      this._clipmapGridInfo.setXYZW(gridScale, gridOffsetX, gridOffsetY, tileResolution);
      this.uniformChanged();
    }
  }
  /** Distance from the camera to the horizon skirt's outer edge. Only read while {@link infinite}. */
  setSkirtDistance(distance: number) {
    if (this._skirtDistance !== distance) {
      this._skirtDistance = distance;
      this.uniformChanged();
    }
  }
  /**
   * @param vertexSpacing - Typical distance in metres between the vertices of a
   *   mesh surface, which the wave generators band-limit their displacement to;
   *   0 for no limit. Only read while {@link surfaceMode} is `mesh`.
   * @internal
   */
  setSurfaceParams(vertexSpacing: number) {
    if (this._surfaceParams.x !== vertexSpacing) {
      this._surfaceParams.x = vertexSpacing;
      this.uniformChanged();
    }
  }
  supportInstancing() {
    return false;
  }
  supportLighting() {
    return true;
  }
  /**
   * Whether a clipmap surface is drawn in two parts where its color is: the tiles near the shore
   * with the shore waves' discard and the depth they write, and in
   * {@link WaterMaterial.OPEN_WATER_PASS} those of the open water, which no shore wave cuts nor
   * thins to a sheet, without either. Writing the depth turns off early depth testing for the
   * whole draw: the sea a terrain hides from view would be shaded before failing the depth test,
   * where the hardware drops it first otherwise. The open water draws the same either way.
   * @internal
   */
  get splitsOpenWater() {
    return (
      !!(this._shoreWaveGenerator && this._foamFieldGenerator) &&
      this.surfaceMode === 'clipmap' &&
      this.debugOutput === 'none'
    );
  }
  /**
   * Whether {@link Material.apply} prepares the open water's pass in a context and the surface
   * is to be drawn in two parts, see {@link WaterMaterial.splitsOpenWater}.
   * @internal
   */
  drawsOpenWaterApart(ctx: DrawContext) {
    return this.splitsOpenWater && this.needFragmentColor(ctx);
  }
  /** {@inheritDoc Material.getNumPassesForRender} */
  protected getNumPassesForRender(ctx: DrawContext) {
    return this.drawsOpenWaterApart(ctx) ? 2 : 1;
  }
  /**
   * Draws a primitive in one of the passes {@link Material.apply} prepared.
   * @internal
   */
  drawPass(pass: number, primitive: Primitive, ctx: DrawContext, numInstances: number) {
    this.bind(ctx.device, pass);
    this.drawPrimitive(pass, primitive, ctx, numInstances);
  }
  /**
   * {@inheritDoc Material.draw}
   *
   * All of it as near the shore: only the water node tells the open water apart, see
   * {@link WaterMaterial.splitsOpenWater}.
   */
  draw(primitive: Primitive, ctx: DrawContext, numInstances = 0) {
    this.drawPass(0, primitive, ctx, numInstances);
  }
  /**
   * {@inheritDoc IMixinLight.receivesWaterCaustics}
   *
   * Always false: the submersion test would read a water fragment as submerged
   * wherever the surface up-sun of it rides a crest.
   */
  receivesWaterCaustics(): boolean {
    return false;
  }
  /**
   * {@inheritDoc IMixinLight.receivesCloudShadow}
   *
   * Only on WebGPU: under WebGL 2 the water's depth, scene colour, wave and foam
   * maps already take nearly all of the 16 texture units a fragment shader has.
   */
  receivesCloudShadow(): boolean {
    return getDevice().type === 'webgpu';
  }
  vertexShader(scope: PBFunctionScope) {
    super.vertexShader(scope);
    const pb = scope.$builder;
    this.waveGenerator?.setupUniforms(scope, 2);
    scope.$inputs.position = pb.vec3().attrib('position');
    if (this.surfaceMode === 'mesh') {
      // (mesh vertex spacing in metres, 0, 0, 0)
      scope.surfaceParams = pb.vec4().uniform(2);
      if (this.slopedRest) {
        // The rest surface is the mesh itself, sloping as it does; the waves are
        // added over it along world Y, as over a level surface, and their normal
        // is tilted by its slope in the fragment shader (see composeRestNormal).
        scope.$inputs.normal = pb.vec3().attrib('normal');
        scope.restWorldPos = pb.mul(
          ShaderHelper.getWorldMatrix(scope),
          pb.vec4(scope.$inputs.position, 1)
        ).xyz;
        scope.$outputs.restNormal = pb.normalize(
          pb.mul(ShaderHelper.getNormalMatrix(scope), pb.vec4(scope.$inputs.normal, 0)).xyz
        );
      } else {
        // The rest surface is the mesh's local y = 0 plane, at the node's world height: the
        // level everything else (the submersion test, the caustics, the interaction field)
        // takes the water to be at, whatever height the vertices were authored at.
        scope.restWorldPos = pb.mul(
          ShaderHelper.getWorldMatrix(scope),
          pb.vec4(scope.$inputs.position.x, 0, scope.$inputs.position.z, 1)
        ).xyz;
        scope.restWorldPos.y = ShaderHelper.getWorldMatrix(scope)[3].y;
      }
      scope.$l.vertexSpacing = scope.surfaceParams.x;
    } else {
      scope.$inputs.clipmapInfo = pb.vec4().attrib('texCoord0');
      scope.clipmapGridInfo = pb.vec4().uniform(2);
      if (this.infinite) {
        scope.skirtDistance = pb.float().uniform(2);
      }

      scope.$l.s = pb.sin(scope.$inputs.clipmapInfo.x);
      scope.$l.c = pb.cos(scope.$inputs.clipmapInfo.x);
      scope.$l.scale2 = pb.mul(scope.$inputs.clipmapInfo.y, scope.clipmapGridInfo.x);
      scope.$l.clipmapMatrix = pb.mat4(
        pb.mul(scope.c, scope.scale2),
        pb.mul(scope.s, scope.scale2),
        0,
        0,
        pb.neg(pb.mul(scope.s, scope.scale2)),
        pb.mul(scope.c, scope.scale2),
        0,
        0,
        0,
        0,
        1,
        0,
        pb.sub(pb.mul(scope.$inputs.clipmapInfo.z, scope.clipmapGridInfo.x), scope.clipmapGridInfo.y),
        pb.sub(pb.mul(scope.$inputs.clipmapInfo.w, scope.clipmapGridInfo.x), scope.clipmapGridInfo.z),
        0,
        1
      );

      scope.$l.clipmapPos = pb.mul(scope.clipmapMatrix, pb.vec4(scope.$inputs.position, 1)).xy;
      scope.restWorldPos = pb.mul(
        ShaderHelper.getWorldMatrix(scope),
        pb.vec4(scope.clipmapPos.x, 0, scope.clipmapPos.y, 1)
      ).xyz;
      // Mesh vertex spacing: clipmap level L spans Chebyshev distances T 2^L to
      // 2T 2^L cells with cells 2^L across, so distance / T bounds it. Taken from
      // the distance, not the level, so both sides of a seam agree.
      scope.$l.camOffset = pb.abs(pb.sub(scope.restWorldPos.xz, ShaderHelper.getCameraPosition(scope).xz));
      scope.$l.vertexSpacing = pb.mul(
        pb.max(
          scope.clipmapGridInfo.x,
          pb.div(pb.max(scope.camOffset.x, scope.camOffset.y), pb.max(scope.clipmapGridInfo.w, 1))
        ),
        pb.step(0.5, scope.clipmapGridInfo.w)
      );
    }
    scope.worldNormal = pb.vec3(0, 1, 0);
    scope.worldPos = scope.restWorldPos;
    if (this.infinite) {
      const that = this;
      // position.z is 1 on the skirt ring's outer edge, 0 everywhere else.
      scope.$l.skirt = pb.step(0.5, scope.$inputs.position.z);
      scope
        .$if(pb.greaterThan(scope.skirt, 0), function () {
          // Pushed radially out from the camera, undisplaced, at the still-water level.
          this.$l.camXZ = ShaderHelper.getCameraPosition(this).xz;
          this.$l.outDir = pb.normalize(pb.sub(this.restWorldPos.xz, this.camXZ));
          this.$l.outXZ = pb.add(this.camXZ, pb.mul(this.outDir, this.skirtDistance));
          this.worldPos = pb.vec3(this.outXZ.x, this.restWorldPos.y, this.outXZ.y);
        })
        .$else(function () {
          that.waveGenerator?.calcVertexPositionAndNormal(
            this,
            this.restWorldPos,
            this.worldPos,
            this.worldNormal,
            this.vertexSpacing
          );
        });
      scope.$outputs.skirt = scope.skirt;
    } else {
      this.waveGenerator?.calcVertexPositionAndNormal(
        scope,
        scope.restWorldPos,
        scope.worldPos,
        scope.worldNormal,
        scope.vertexSpacing
      );
    }
    scope.$outputs.worldPos = scope.worldPos;
    scope.$outputs.restPos = scope.restWorldPos;
    scope.$outputs.worldNormal = scope.worldNormal;
    if (this.infinite) {
      // Vertices past the far plane are pulled in along their own view ray:
      // screen position is unchanged, only the written depth moves. Shading
      // keeps the true world position.
      scope.$l.camPos = ShaderHelper.getCameraPosition(scope).xyz;
      scope.$l.viewVec = pb.sub(scope.$outputs.worldPos, scope.camPos);
      scope.$l.viewDist = pb.max(pb.length(scope.viewVec), 1e-6);
      scope.$l.maxDist = pb.mul(ShaderHelper.getCameraParams(scope).y, INFINITE_DEPTH_PULLIN);
      scope.$l.pullIn = pb.min(pb.div(scope.maxDist, scope.viewDist), 1);
      scope.$l.projPos = pb.add(scope.camPos, pb.mul(scope.viewVec, scope.pullIn));
      ShaderHelper.setClipSpacePosition(
        scope,
        pb.mul(ShaderHelper.getViewProjectionMatrix(scope), pb.vec4(scope.projPos, 1))
      );
    } else {
      ShaderHelper.setClipSpacePosition(
        scope,
        pb.mul(ShaderHelper.getViewProjectionMatrix(scope), pb.vec4(scope.$outputs.worldPos, 1))
      );
    }
    const gen = this.waveGenerator;
    if (gen?.calcPrevVertexPosition && ShaderHelper.getPrevUnjitteredViewProjectionMatrix(scope)) {
      scope.$l.prevWorldPos = pb.vec3();
      gen.calcPrevVertexPosition(scope, scope.restWorldPos, scope.prevWorldPos, scope.vertexSpacing);
      if (this.infinite) {
        // The skirt does not move
        scope.prevWorldPos = pb.mix(scope.prevWorldPos, scope.$outputs.worldPos, scope.skirt);
      }
      ShaderHelper.resolveMotionVector(scope, scope.$outputs.worldPos, scope.prevWorldPos);
    } else {
      ShaderHelper.resolveMotionVector(scope, scope.$outputs.worldPos, scope.$outputs.worldPos);
    }
  }
  fragmentShader(scope: PBFunctionScope) {
    super.fragmentShader(scope);
    const pb = scope.$builder;
    this.waveGenerator?.setupUniforms(scope, 2);
    if (this.clippedToRegion) {
      scope.region = pb.vec4().uniform(2);
    }
    if (this.needFragmentColor()) {
      scope.refractionScale = pb.float().uniform(2);
      if (this.refractionMode === 'offset') {
        scope.cheapRefractionDepth = pb.float().uniform(2);
      }
      scope.reflectionStrength = pb.float().uniform(2);
      // (wind direction x, z, upwind slope variance, crosswind slope variance)
      scope.unresolvedSlope = pb.vec4().uniform(2);
      // Sky bake to the live pre-exposed space, as the visible sky is drawn
      scope.skyReflectScale = pb.float().uniform(2);
      scope.ssrParams = pb.vec4().uniform(2);
      // Eye vs. rest plane from the CPU submersion test: 1 above, -1 below,
      // 0 unknown (compare in the shader).
      scope.eyeSide = pb.float().uniform(2);
      // (intensity, crest absorption height in m, 0, 0)
      scope.subsurfaceParams = pb.vec4().uniform(2);
      scope.subsurfaceTint = pb.vec3().uniform(2);
      // (coverage scale, coverage falloff, 0, 0)
      scope.foamShadingParams = pb.vec4().uniform(2);
      scope.foamColor = pb.vec3().uniform(2);
      // (white foam feather, foam normal strength, bubble coverage, bubble depth in m)
      scope.foamLookParams = pb.vec4().uniform(2);
      scope.foamBubbleColor = pb.vec3().uniform(2);
      // Velocity of the bubbles' pattern in m/s, see FOAM_BUBBLE_DRIFT
      scope.foamBubbleDrift = pb.vec2().uniform(2);
      // The water's clock in seconds, which the foam drifts on as the waves
      // travel on it, so the animation speed scales and pauses both
      scope.waterClock = pb.float().uniform(2);
      scope.foamTex = pb.tex2D().uniform(2);
      // uv of the foam texture per metre
      scope.foamUVScale = pb.float().uniform(2);
      // Thickness in metres a sheet of water fades in over, 0 for none
      scope.edgeFadeWidth = pb.float().uniform(2);
      // (intensity, anisotropy, 0, 0)
      scope.sunScatterParams = pb.vec4().uniform(2);
      // Mip widths per meter of path; one scalar LOD for all three channels.
      scope.refractBlurDensity = pb.float().uniform(2);
      scope.mediumAlbedo = pb.vec3().uniform(2);
      scope.mediumExtinction = pb.vec3().uniform(2);
      // Rect light specular (evaluateLTCRectLightTerms).
      scope.zLTCLut = pb.tex2DArray().uniform(2);
    }
    if (this.clippedToRegion) {
      scope.$l.discardable = pb.or(
        pb.any(pb.lessThan(scope.$inputs.worldPos.xz, scope.region.xy)),
        pb.any(pb.greaterThan(scope.$inputs.worldPos.xz, scope.region.zw))
      );
      scope.$if(scope.discardable, function () {
        pb.discard();
      });
    }
    if (this.debugOutput === 'shoreRegions' || this.debugOutput === 'shoreLevels') {
      // Show the actual displaced carrier in every pass. Wet-edge discard and
      // ground-depth projection would otherwise conceal its geometry or create
      // an apparent boundary unrelated to rasterized mesh coverage.
      if (this.needFragmentColor()) {
        if (this.debugOutput === 'shoreLevels') {
          scope.$l.outColor = pb.vec4(
            this._shoreWaveGenerator
              ? this._shoreWaveGenerator.calcDebugLevels(scope, scope.$inputs.restPos.xz)
              : pb.vec3(0.1),
            1
          );
        } else {
          scope.$l.shoreRegion = this._shoreWaveGenerator
            ? this._shoreWaveGenerator.calcDebugRegion(scope, scope.$inputs.restPos.xz)
            : pb.vec3(0, 0, 1);
          scope.$l.shoreColor = scope.$choice(
            pb.greaterThan(scope.shoreRegion.y, 0.5),
            scope.$choice(
              pb.greaterThan(scope.shoreRegion.z, 1e-3),
              pb.vec3(1, 0.3, 0.02),
              pb.vec3(0.85, 0.02, 0.8)
            ),
            pb.vec3(0, 0.85, 1)
          );
          scope.$l.outColor = pb.vec4(
            pb.mix(pb.vec3(0.02, 0.12, 0.9), scope.shoreColor, scope.shoreRegion.x),
            1
          );
        }
        if (
          this.drawContext.materialFlags &
          (MaterialVaryingFlags.SCENE_STORE_ROUGHNESS | MaterialVaryingFlags.SCENE_STORE_NORMAL)
        ) {
          this.outputFragmentColor(scope, scope.$inputs.worldPos, scope.outColor, pb.vec4(0), scope.outColor);
        } else {
          this.outputFragmentColor(scope, scope.$inputs.worldPos, scope.outColor);
        }
      } else {
        this.outputFragmentColor(scope, scope.$inputs.worldPos, null);
      }
      return;
    }
    if (this.needFragmentColor()) {
      // Screen derivatives of the undisplaced position, taken here in uniform
      // control flow; the foam textures are sampled with them under branches.
      scope.$l.restXZGrad = pb.vec4(pb.dpdx(scope.$inputs.restPos.xz), pb.dpdy(scope.$inputs.restPos.xz));
      const that = this;
      // Whether the shading found the roughness, see surfaceRoughness
      let roughnessFound = false;
      // A generator reporting the slopes it filters out is given the footprint to filter by
      const slopeFootprint = !!this.waveGenerator?.calcUnresolvedSlopeVariance;
      // The waves' normal and foam, the most of the work after the shading, are left to the
      // fragments not hidden (see waterHidden) where that is known. It is found in a branch,
      // so only when the footprint stands in for every screen derivative the waves would take.
      const deferWaves =
        !!(this._shoreWaveGenerator && this._foamFieldGenerator) &&
        slopeFootprint &&
        this.debugOutput !== 'swashFoamSources';
      if (this.slopedRest) {
        // The still water's normal, which the shading functions read in place of
        // straight up (see restUp)
        const global = pb.getGlobalScope();
        if (!global[REST_NORMAL_GLOBAL]) {
          // Global declarations precede every function in the generated source
          global[REST_NORMAL_GLOBAL] = pb.vec3(0, 1, 0);
        }
        scope[REST_NORMAL_GLOBAL] = pb.normalize(scope.$inputs.restNormal);
      }
      // Velocity the foam texture is carried at: the drift, which a generator
      // carrying foam of its own blends its water's into where its foam is
      scope.$l.foamFlow = pb.vec2(FOAM_DRIFT_VELOCITY.x, FOAM_DRIFT_VELOCITY.y);
      scope.$l.normal = pb.vec4(0, 1, 0, 0);
      // In a branch, its scope must be the one declaring and assigning
      const calcWaves = (s: PBInsideFunctionScope) => {
        s.normal = that.waveGenerator
          ? that.waveGenerator.calcFragmentNormalAndFoam(
              s,
              scope.$inputs.restPos.xz,
              scope.$inputs.worldNormal,
              scope.foamFlow,
              slopeFootprint ? scope.restXZGrad : undefined
            )
          : pb.vec4(scope.$inputs.worldNormal, 0);
        if (that.infinite) {
          // Flat and foamless on the skirt: waves evaluated at kilometres per
          // pixel alias into speckle.
          s.normal = pb.mix(scope.normal, pb.vec4(0, 1, 0, 0), scope.$inputs.skirt);
        }
        if (that._shoreWaveGenerator) {
          // Near the shore the foam is at least the near-shore density, joining
          // the breaking waves' foam to the beach's (see nearShore).
          s.normal.w = that._shoreWaveGenerator.calcNearShoreFoam(
            s,
            scope.$inputs.restPos.xz,
            scope.normal.w
          );
        }
        if (that.slopedRest) {
          s.normal = pb.vec4(composeRestNormal(s, scope.normal.xyz, that.restUp(s)), scope.normal.w);
        }
      };
      if (!deferWaves) {
        calcWaves(scope);
      }
      // Vertical wave displacement, interpolated from the vertices. Zero on the skirt.
      scope.$l.crestHeight = pb.sub(scope.$inputs.worldPos.y, scope.$inputs.restPos.y);
      const revealSwash =
        this.debugOutput === 'foamField' ||
        this.debugOutput === 'swashVisibility' ||
        this.debugOutput === 'swashGroundSupport';
      // The open water (see splitsOpenWater) lies farther from any waterline than the shore waves
      // reach: they cover the surface in full there, with no sheet over a bed (see
      // ShoreWaveGenerator.calcSurfaceCoverage and calcSheetThickness), and write no depth.
      const openWater = this.pass === WaterMaterial.OPEN_WATER_PASS;
      // The sheet's coverage and thickness each evaluate the shore waves in full, and on the
      // fragments the scene hides, such as the whole sea under an island, were most of the cost
      // of the water. Where the depth written can be told without them (see sheetHidden), they
      // are left to the fragments that may show. Not when debugging the swash, whose views draw
      // the dry carrier onto the ground.
      const deferSheet =
        !!(this._shoreWaveGenerator && this._foamFieldGenerator) && !revealSwash && !openWater;
      const surfaceCoverage = openWater ? undefined : this.waveGenerator?.calcSurfaceCoverage;
      scope.$l.surfaceCoverage =
        surfaceCoverage && !deferSheet
          ? surfaceCoverage.call(this.waveGenerator, scope, scope.$inputs.restPos.xz)
          : pb.float(1);
      const sheetThickness = openWater ? undefined : this.waveGenerator?.calcSheetThickness;
      scope.$l.sheetThickness =
        sheetThickness && !deferSheet
          ? sheetThickness.call(this.waveGenerator, scope, scope.$inputs.restPos.xz)
          : pb.float(-1);
      // Reconstruct the opaque surface before the swash's discard. Deposited
      // foam is projected onto this ground, independently of the raised mesh.
      scope.$l.scenePos = ShaderHelper.samplePositionFromDepth(
        scope,
        ShaderHelper.getLinearDepthTexture(scope),
        pb.div(scope.$builtins.fragCoord.xy, ShaderHelper.getRenderSize(scope)),
        ShaderHelper.getJitteredInvVPMatrix(scope),
        ShaderHelper.getCameraParams(scope).xy
      );
      scope.$l.groundFoamDensity = pb.float(0);
      scope.$l.groundGrad = pb.vec4(0);
      scope.$l.groundFoamWeight = pb.float(0);
      scope.$l.groundNormal = pb.vec3(0, 1, 0);
      if (this.debugOutput === 'swashVisibility') {
        scope.$l.visibilityDepthFail = pb.float(0);
      }
      if (this.debugOutput === 'swashGroundSupport') {
        scope.$l.groundFieldCoverage = pb.float(0);
        scope.$l.groundWetCoverage = pb.float(0);
      } else if (this.debugOutput === 'swashHandover') {
        scope.$l.groundWetCoverage = pb.float(0);
      } else if (this.debugOutput === 'swashFoamSources') {
        scope.$l.groundFieldDensity = pb.float(0);
        scope.$l.groundSurfDensity = pb.float(0);
      }
      if (this._shoreWaveGenerator && this._foamFieldGenerator) {
        // Derivatives precede all coverage branches; pattern coordinates stay
        // fixed to the sand even while the water and camera move.
        scope.groundGrad = pb.vec4(pb.dpdx(scope.scenePos.xz), pb.dpdy(scope.scenePos.xz));
        scope.$l.groundCross = pb.cross(pb.dpdx(scope.scenePos.xyz), pb.dpdy(scope.scenePos.xyz));
        scope.groundNormal = pb.normalize(
          pb.add(pb.mul(scope.groundCross, pb.sign(scope.groundCross.y)), pb.vec3(0, 1e-8, 0))
        );
        scope.$l.groundMask = this._shoreWaveGenerator.calcFoamGroundMask(scope, scope.scenePos.xyz);
        if (deferSheet) {
          // With no ground foam here the depth written is the fragment's own, unless the sheet
          // leaves it uncovered, and then the swash's discard drops it. Behind the depth prepass
          // the fragment is therefore hidden (see waterHidden) or dropped whatever the sheet is:
          // left at full coverage it comes out hidden, and draws nothing as before.
          scope.$l.sheetHidden = pb.and(
            pb.lessThanEqual(scope.groundMask, 0),
            pb.greaterThan(
              ShaderHelper.nonLinearDepthToLinearNormalized(scope, scope.$builtins.fragCoord.z),
              pb.add(
                scope.scenePos.w,
                pb.div(HIDDEN_WATER_DEPTH_MARGIN, ShaderHelper.getCameraParams(scope).y)
              )
            )
          );
          scope.$if(pb.not(scope.sheetHidden), function () {
            if (surfaceCoverage) {
              this.surfaceCoverage = surfaceCoverage.call(that.waveGenerator, this, scope.$inputs.restPos.xz);
            }
            if (sheetThickness) {
              this.sheetThickness = sheetThickness.call(that.waveGenerator, this, scope.$inputs.restPos.xz);
            }
          });
        }
        const field = this._foamField;
        const shore = this._shoreWaveGenerator;
        const debugOutput = this.debugOutput;
        scope.$if(
          pb.and(pb.lessThan(scope.scenePos.w, SCENE_SKY_DEPTH01), pb.greaterThan(scope.groundMask, 0)),
          function () {
            // The field's foam at the actual ground position: on a thin sheet and
            // on the sand it drained from alike, the field holding it there
            // (FOAM_SETTLE of the shore waves)
            this.$l.groundMobile = field.sample(this, this.scenePos.xz);
            this.$l.groundWet = shore.calcSurfaceCoverage(this, this.scenePos.xz);
            this.$l.groundThickness = shore.calcSheetThickness(this, this.scenePos.xz);
            // Coverage and handover describe the same carrier point. Using the
            // ground point's thickness here leaves a gap at grazing angles:
            // the carrier can be dry while its projected ground is still wet.
            this.$l.groundHandoverThickness = this.$choice(
              pb.greaterThanEqual(this.sheetThickness, 0),
              this.sheetThickness,
              this.groundThickness
            );
            if (debugOutput === 'swashGroundSupport') {
              this.groundWetCoverage = this.groundWet;
              this.groundFieldCoverage = this.groundMobile.y;
            } else if (debugOutput === 'swashHandover') {
              this.groundWetCoverage = this.groundWet;
            } else if (debugOutput === 'swashFoamSources') {
              this.groundFieldDensity = this.groundMobile.x;
              this.groundSurfDensity = pb.mul(
                shore.calcNearShoreFoam(this, this.scenePos.xz, pb.float(0)),
                this.groundWet
              );
            }
            this.groundFoamWeight = pb.mul(
              this.groundMask,
              this.groundMobile.y,
              // Unknown thickness must retain the water surface. In particular,
              // a valid sand bed outside the shore-wave zone is not a dry sheet.
              this.$choice(
                pb.greaterThanEqual(this.groundHandoverThickness, 0),
                pb.sub(1, pb.smoothStep(0.01, 0.06, this.groundHandoverThickness)),
                pb.float(0)
              )
            );
            // The surf's foam only where the sheet now is; the field's wherever it holds it
            this.groundFoamDensity = pb.clamp(
              pb.max(
                this.groundMobile.x,
                pb.mul(shore.calcNearShoreFoam(this, this.scenePos.xz, pb.float(0)), this.groundWet)
              ),
              0,
              1
            );
          }
        );
        if (!openWater) {
          // The thin-film foam and its depth use the same ground transition.
          // Otherwise a wet carrier can still clip the projected foam against
          // the terrain right where the two layers meet.
          scope.$builtins.fragDepth = pb.mix(
            scope.$builtins.fragCoord.z,
            ShaderHelper.linearNormalizedToNonLinearDepth(
              scope,
              pb.max(pb.sub(scope.scenePos.w, pb.div(0.001, ShaderHelper.getCameraParams(scope).y)), 0),
              ShaderHelper.getCameraParams(scope).xy
            ),
            scope.$choice(pb.lessThanEqual(scope.surfaceCoverage, 1e-3), pb.float(1), scope.groundFoamWeight)
          );
        }
        // Writing the depth turns off early depth testing for all of the water: the parts the
        // scene hides, such as the whole sea under an island, would be shaded in full before
        // the depth test drops them. Those are skipped below, judged by the depth prepass: the
        // depth buffer the test runs against can only be nearer.
        scope.$l.waterHidden = pb.greaterThan(
          ShaderHelper.nonLinearDepthToLinearNormalized(
            scope,
            (openWater ? scope.$builtins.fragCoord.z : scope.$builtins.fragDepth) as PBShaderExp
          ),
          pb.add(scope.scenePos.w, pb.div(HIDDEN_WATER_DEPTH_MARGIN, ShaderHelper.getCameraParams(scope).y))
        );
      }
      if (revealSwash && this._shoreWaveGenerator && this._foamFieldGenerator) {
        if (this.debugOutput === 'swashVisibility') {
          scope.visibilityDepthFail = scope.$choice(
            pb.greaterThan(
              pb.mul(
                pb.sub(
                  ShaderHelper.nonLinearDepthToLinearNormalized(
                    scope,
                    scope.$builtins.fragDepth as PBShaderExp
                  ),
                  scope.scenePos.w
                ),
                ShaderHelper.getCameraParams(scope).y
              ),
              0.0001
            ),
            pb.float(1),
            pb.float(0)
          );
        }
        scope.$if(
          pb.and(pb.lessThan(scope.scenePos.w, SCENE_SKY_DEPTH01), pb.greaterThan(scope.groundMask, 0)),
          function () {
            this.$builtins.fragDepth = ShaderHelper.linearNormalizedToNonLinearDepth(
              this,
              pb.max(pb.sub(this.scenePos.w, pb.div(0.001, ShaderHelper.getCameraParams(this).y)), 0),
              ShaderHelper.getCameraParams(this).xy
            );
          }
        );
      }
      scope.$l.swashDiscard = pb.and(
        pb.lessThanEqual(scope.surfaceCoverage, 1e-3),
        pb.lessThanEqual(pb.mul(scope.groundFoamDensity, scope.groundFoamWeight), 1e-3)
      );
      // Past the wet edge, only the foam actually left on the ground draws.
      if (surfaceCoverage && !revealSwash) {
        scope.$if(scope.swashDiscard, function () {
          pb.discard();
        });
      }
      if (this.debugOutput === 'swashGroundSupport') {
        scope.$l.outColor = pb.vec4(
          this._shoreWaveGenerator && this._foamFieldGenerator ? scope.groundMask : pb.float(0),
          scope.groundFieldCoverage,
          scope.groundWetCoverage,
          1
        );
      } else if (this.debugOutput === 'swashVisibility') {
        scope.$l.outColor = pb.vec4(
          scope.$choice(scope.swashDiscard, pb.float(1), pb.float(0)),
          scope.visibilityDepthFail,
          scope.groundFoamDensity,
          1
        );
      } else if (this.debugOutput === 'swashHandover') {
        scope.$l.outColor = pb.vec4(
          scope.surfaceCoverage,
          scope.groundWetCoverage,
          scope.groundFoamWeight,
          1
        );
      } else if (this.debugOutput === 'swashFoamSources') {
        scope.$l.outColor = pb.vec4(scope.normal.w, scope.groundFieldDensity, scope.groundSurfDensity, 1);
      } else if (this.debugOutput === 'interaction') {
        // The field on its own, grey at rest, scaled so its amplitude clamp
        // reaches black and white; dimmed outside the window so its reach shows.
        if (this._interactiveWaveGenerator) {
          const interaction = this._interactiveWaveGenerator.interaction;
          scope.$l.wiDebugHeight = pb.div(
            interaction.sampleHeight(scope, scope.$inputs.restPos.xz),
            scope.wiParams2.y
          );
          scope.$l.wiDebugMask = pb.mix(
            pb.float(0.55),
            pb.float(1),
            interaction.windowMask(scope, scope.$inputs.restPos.xz)
          );
        } else {
          scope.$l.wiDebugHeight = pb.float(0);
          scope.$l.wiDebugMask = pb.float(1);
        }
        scope.$l.outColor = pb.vec4(
          pb.vec3(pb.mul(pb.add(0.5, pb.mul(scope.wiDebugHeight, 0.5)), scope.wiDebugMask)),
          1
        );
      } else if (this.debugOutput === 'flow') {
        // The water's velocity: its direction as the hue, its speed as the brightness, half
        // bright at 0.5 m/s; mid grey away from the flow
        scope.$l.flDebug = this._flowGenerator
          ? this._flowMap!.sample(scope, scope.$inputs.restPos.xz)
          : pb.vec4(0);
        scope.$l.flDebugSpeed = pb.length(scope.flDebug.xy);
        scope.$l.flDebugHue = pb.add(pb.div(pb.atan2(scope.flDebug.y, scope.flDebug.x), 2 * Math.PI), 0.5);
        scope.$l.flDebugRGB = pb.clamp(
          pb.sub(
            pb.abs(
              pb.sub(pb.mul(pb.fract(pb.add(pb.vec3(scope.flDebugHue), pb.vec3(0, 2 / 3, 1 / 3))), 6), 3)
            ),
            1
          ),
          pb.vec3(0),
          pb.vec3(1)
        );
        scope.$l.outColor = pb.vec4(
          pb.mix(
            pb.vec3(0.5),
            pb.mul(scope.flDebugRGB, pb.div(scope.flDebugSpeed, pb.add(scope.flDebugSpeed, 0.5))),
            pb.clamp(scope.flDebug.w, 0, 1)
          ),
          1
        );
      } else if (this.debugOutput === 'foamField') {
        // The field's density; mid grey off the field, where coverage is 0
        if (this._foamFieldGenerator) {
          scope.$l.ffDebug = this._foamField.sample(scope, scope.$inputs.restPos.xz);
        } else {
          scope.$l.ffDebug = pb.vec3(0);
        }
        scope.$l.outColor = pb.vec4(
          pb.vec3(pb.mix(pb.float(0.5), pb.max(scope.ffDebug.x, scope.ffDebug.z), scope.ffDebug.y)),
          1
        );
      } else {
        // The surface's roughness, found with the shading, which takes it, for the scene
        // roughness buffer too; left as is where the shading is skipped, which draws nothing
        scope.$l.surfaceRoughness = pb.float(WATER_BASE_ROUGHNESS);
        roughnessFound = true;
        const shade = (s: PBInsideFunctionScope) => {
          // The foam field's wall foam layer, see FOAM_WALL, which only the shore waves lay
          s.$l.wallFoam = that.hasWallFoam()
            ? pb.mul(
                that._foamField.sample(s, scope.$inputs.restPos.xz).z,
                that.infinite ? pb.sub(1, scope.$inputs.skirt) : pb.float(1)
              )
            : pb.float(0);
          const slopeVar = that.unresolvedSlopeVariance(s, scope.restXZGrad);
          if (slopeVar) {
            s.$l.slopeVar = slopeVar;
          }
          s.surfaceRoughness = that.waterRoughness(
            s,
            scope.$inputs.worldPos,
            scope.restXZGrad,
            slopeVar ? s.slopeVar : null
          );
          return pb.vec4(
            pb.min(
              that.waterShading(
                s,
                scope.$inputs.worldPos,
                scope.normal.xyz,
                scope.normal.w,
                scope.crestHeight,
                scope.$inputs.restPos.xz,
                scope.restXZGrad,
                scope.foamFlow,
                scope.surfaceCoverage,
                scope.sheetThickness,
                s.wallFoam,
                scope.scenePos,
                scope.groundFoamDensity,
                scope.groundGrad,
                scope.groundNormal,
                scope.groundFoamWeight,
                scope.surfaceRoughness,
                slopeVar ? s.slopeVar : null
              ),
              pb.vec3(WATER_MAX_RADIANCE)
            ),
            1
          );
        };
        if (this._shoreWaveGenerator && this._foamFieldGenerator) {
          // See waterHidden: what the depth test drops anyway is not shaded,
          // nor are its waves found when they can be left to here (deferWaves)
          scope.$l.outColor = pb.vec4(0, 0, 0, 1);
          scope.$if(pb.not(scope.waterHidden), function () {
            if (deferWaves) {
              calcWaves(this);
            }
            this.outColor = shade(this);
          });
        } else {
          scope.$l.outColor = shade(scope);
        }
      }
      if (
        this.drawContext.materialFlags &
        (MaterialVaryingFlags.SCENE_STORE_ROUGHNESS | MaterialVaryingFlags.SCENE_STORE_NORMAL)
      ) {
        scope.$l.outRoughness = pb.vec4(
          pb.vec3(
            roughnessFound
              ? scope.surfaceRoughness
              : this.waterRoughness(scope, scope.$inputs.worldPos, scope.restXZGrad)
          ),
          0
        );
        this.outputFragmentColor(
          scope,
          scope.$inputs.worldPos,
          scope.outColor,
          scope.outRoughness,
          scope.outColor
        );
      } else {
        this.outputFragmentColor(scope, scope.$inputs.worldPos, scope.outColor);
      }
    } else {
      // The support mesh over dry sand is only a carrier for the colour pass.
      // It must not replace terrain depth or its motion vectors in other passes.
      const coverage = this.waveGenerator?.calcSurfaceCoverage;
      if (coverage) {
        scope.$l.surfaceCoverage = coverage.call(this.waveGenerator, scope, scope.$inputs.restPos.xz);
        scope.$if(pb.lessThanEqual(scope.surfaceCoverage, 1e-3), function () {
          pb.discard();
        });
      }
      this.outputFragmentColor(scope, scope.$inputs.worldPos, null);
    }
  }
  /**
   * Covariance (x, z, xz) of the wave slopes the shading normal no longer shows
   * at this pixel, or null when the wave generator cannot tell.
   */
  unresolvedSlopeVariance(scope: PBInsideFunctionScope, restXZGrad: PBShaderExp): Nullable<PBShaderExp> {
    const gen = this.waveGenerator;
    return gen?.calcUnresolvedSlopeVariance ? gen.calcUnresolvedSlopeVariance(scope, restXZGrad) : null;
  }
  /**
   * Specular roughness at a world position. The slopes too fine for the pixel
   * leave the normal and are handed to the lobe, GGX alpha^2 taking their
   * variance (Beckmann m^2 = 2 sigma^2 per axis). Without the generator's
   * account of them, distance flattens the normals and the lobe widens with it.
   * Also written to the scene roughness buffer.
   * @param slopeVar - The slopes too fine for the pixel, if found already, see
   *   unresolvedSlopeVariance
   */
  waterRoughness(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    restXZGrad: PBShaderExp,
    slopeVar?: Nullable<PBShaderExp>
  ) {
    const pb = scope.$builder;
    const slopes = slopeVar ?? this.unresolvedSlopeVariance(scope, restXZGrad);
    if (slopes) {
      pb.func('waterRoughnessOfSlopes', [pb.vec3('slopeVar')], function () {
        this.$l.alpha2 = pb.add(
          WATER_BASE_ROUGHNESS ** 4,
          pb.max(pb.add(this.slopeVar.x, this.slopeVar.y), 0)
        );
        this.$return(pb.sqrt(pb.sqrt(this.alpha2)));
      });
      return scope.waterRoughnessOfSlopes(slopes) as PBShaderExp;
    }
    pb.func('waterRoughness', [pb.vec3('worldPos')], function () {
      this.$l.dist = pb.length(pb.sub(this.worldPos, ShaderHelper.getCameraPosition(this)));
      this.$l.normalScale = pb.clamp(pb.div(100, this.dist), 0, 1);
      this.$return(pb.mix(WATER_DISTANT_ROUGHNESS, WATER_BASE_ROUGHNESS, this.normalScale));
    });
    return scope.waterRoughness(worldPos) as PBShaderExp;
  }
  /**
   * Where to sample the scene behind the water, and the medium path length to it.
   *
   * Refracts the view ray by Snell's law and marches it against the scene depth.
   * Depth-convention independent: projection only reads `clip.xy / clip.w` and
   * all depth comparisons are in view space.
   *
   * @param scope - Current shader scope
   * @param worldPos - Surface point being shaded
   * @param normal - Wave normal at that point, pointing up out of the water
   * @param eyeVecNorm - Normalized direction from the camera to the surface
   * @param screenUV - Screen UV of the surface point
   * @param surfaceViewZ - View-space z of the surface point
   * @param straightDepth01 - Normalized linear depth of the scene behind it
   * @param straightWorldPos - Unrefracted scene world position behind the surface
   * @param straightDist - Straight-line distance from the surface to that scene
   * @param underwater - Whether the eye is below the surface
   * @returns `vec3(uv, pathLength)` - where to sample, and the medium path in meters,
   * {@link BOTTOMLESS_PATH} with only sky behind the surface
   */
  waterRefraction(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    normal: PBShaderExp,
    eyeVecNorm: PBShaderExp,
    screenUV: PBShaderExp,
    surfaceViewZ: PBShaderExp,
    straightDepth01: PBShaderExp,
    straightWorldPos: PBShaderExp,
    straightDist: PBShaderExp,
    underwater: PBShaderExp
  ) {
    const pb = scope.$builder;
    const that = this;
    const march = this.refractionMode === 'march';
    // Only ever used as a difference of two UVs, so TAA jitter and clip-space Y
    // orientation cancel. Inverse of ShaderHelper.samplePositionFromDepth's mapping.
    pb.func('waterRefractProjectUV', [pb.vec3('worldPos')], function () {
      this.$l.h = pb.mul(ShaderHelper.getViewProjectionMatrix(this), pb.vec4(this.worldPos, 1));
      this.$return(pb.add(pb.mul(pb.div(this.h.xy, pb.max(this.h.w, 1e-6)), 0.5), pb.vec2(0.5)));
    });
    // Sample UV for a refracted ray ending at `hitPos`, faded to the straight
    // sample at the screen border.
    pb.func(
      'waterRefractUV',
      [pb.vec2('screenUV'), pb.vec2('uvBase'), pb.vec3('hitPos'), pb.float('scale')],
      function () {
        this.$l.uv = pb.add(
          this.screenUV,
          pb.mul(pb.sub(this.waterRefractProjectUV(this.hitPos), this.uvBase), this.scale)
        );
        this.$l.edge = pb.min(
          pb.min(this.uv.x, pb.sub(1, this.uv.x)),
          pb.min(this.uv.y, pb.sub(1, this.uv.y))
        );
        this.$return(pb.mix(this.screenUV, this.uv, pb.clamp(pb.div(this.edge, REFRACT_EDGE_FADE), 0, 1)));
      }
    );
    // Declared only in `march` mode: a dead function still forces the depth
    // texture and projection matrices into the bind group.
    if (march) {
      // Returns (uv, rayViewZ - sceneViewZ) at `t` meters along the ray.
      // Positive: ray still in front of the scene. Negative: passed through it.
      pb.func(
        'waterRefractStep',
        [
          pb.vec3('worldPos'),
          pb.vec3('refractDir'),
          pb.vec2('screenUV'),
          pb.vec2('uvBase'),
          pb.float('rayViewZ'),
          pb.float('cameraFar'),
          pb.float('t')
        ],
        function () {
          this.$l.uv = this.waterRefractUV(
            this.screenUV,
            this.uvBase,
            pb.add(this.worldPos, pb.mul(this.refractDir, this.t)),
            this.refractionScale
          );
          this.$l.linearDepth = ShaderHelper.sampleLinearDepth(
            this,
            ShaderHelper.getLinearDepthTexture(this),
            this.uv,
            0
          );
          this.$l.sceneViewZ = pb.mul(pb.neg(this.linearDepth), this.cameraFar);
          this.$return(pb.vec3(this.uv, pb.sub(this.rayViewZ, this.sceneViewZ)));
        }
      );
      // First crossing of the refracted ray with the depth buffer. A hit is a
      // step inside the thickness band or a sign change of the gap; an object
      // poking out of the water is negative from the first step and never hits.
      pb.func(
        'waterRefractMarch',
        [
          pb.vec3('worldPos'),
          pb.vec3('refractDir'),
          pb.vec2('screenUV'),
          pb.vec2('uvBase'),
          pb.float('surfaceViewZ'),
          pb.float('refractStepZ'),
          pb.float('cameraFar'),
          pb.float('maxPath'),
          pb.float('basePath')
        ],
        function () {
          this.$l.step = pb.div(pb.sub(this.maxPath, 0.05), pb.float(REFRACT_MARCH_STEPS));
          this.$l.tPrev = pb.float(0.05);
          this.$l.gapPrev = pb.float(1);
          this.$l.hitUV = this.screenUV;
          this.$l.hitPath = this.basePath;
          this.$for(pb.float('i'), 0, REFRACT_MARCH_STEPS, function () {
            this.$l.t = pb.add(this.tPrev, this.step);
            this.$l.rayViewZ = pb.add(this.surfaceViewZ, pb.mul(this.refractStepZ, this.t));
            this.$l.s = this.waterRefractStep(
              this.worldPos,
              this.refractDir,
              this.screenUV,
              this.uvBase,
              this.rayViewZ,
              this.cameraFar,
              this.t
            );
            this.$l.gap = this.s.z;
            this.$if(
              pb.or(
                pb.lessThan(pb.abs(this.gap), REFRACT_MARCH_THICKNESS),
                pb.lessThan(pb.mul(this.gapPrev, this.gap), 0)
              ),
              function () {
                // Interpolate to the exact crossing.
                this.$l.k = pb.div(this.gapPrev, pb.sub(this.gapPrev, this.gap));
                this.hitUV = this.s.xy;
                this.hitPath = pb.mix(this.tPrev, this.t, this.k);
                this.$break();
              }
            ).$else(function () {
              this.tPrev = this.t;
              this.gapPrev = this.gap;
            });
          });
          this.$return(pb.vec3(this.hitUV, this.hitPath));
        }
      );
    }
    pb.func(
      'waterRefraction',
      [
        pb.vec3('worldPos'),
        pb.vec3('normal'),
        pb.vec3('eyeVecNorm'),
        pb.vec2('screenUV'),
        pb.float('surfaceViewZ'),
        pb.float('straightDepth01'),
        pb.vec3('straightWorldPos'),
        pb.float('straightDist'),
        pb.bool('underwater')
      ],
      function () {
        this.$l.faceNormal = this.$choice(this.underwater, pb.neg(this.normal), this.normal);
        this.$l.eta = this.$choice(this.underwater, pb.float(WATER_TO_AIR_ETA), pb.float(AIR_TO_WATER_ETA));
        this.$l.uvBase = this.waterRefractProjectUV(this.worldPos);
        // Sky behind the water has no bottom. Its point lies on the far plane,
        // so the straight distance falls to 0 where the surface crosses that
        // plane and the water there would show the sky unabsorbed.
        this.$if(pb.greaterThanEqual(this.straightDepth01, SCENE_SKY_DEPTH01), function () {
          this.$return(pb.vec3(this.screenUV, SKY_MEDIUM_PATH));
        });
        this.$l.waterCrossDir = pb.normalize(pb.sub(this.straightWorldPos, this.worldPos));
        // refractDir = view line + (refract by wave normal - refract by flat
        // normal), so calm water samples exactly the straight hit. The flat
        // normal carries the same facing flip so the two cancel from either side.
        this.$l.refractWave = pb.refract(this.eyeVecNorm, this.faceNormal, this.eta);
        this.$l.refractFlatNormal = that.slopedRest
          ? pb.mul(that.restUp(this), pb.sign(pb.dot(this.faceNormal, that.restUp(this))))
          : pb.vec3(0, pb.sign(this.faceNormal.y), 0);
        this.$l.refractFlat = pb.refract(this.eyeVecNorm, this.refractFlatNormal, this.eta);
        // Total internal reflection makes refract return zero.
        this.$l.refractDir = pb.add(this.waterCrossDir, pb.sub(this.refractWave, this.refractFlat));
        this.$if(pb.lessThan(pb.length(pb.sub(this.refractWave, this.refractFlat)), 1e-4), function () {
          this.refractDir = this.waterCrossDir;
        });
        this.$if(pb.lessThan(pb.dot(this.refractDir, this.refractDir), 1e-6), function () {
          this.refractDir = this.waterCrossDir;
        });
        this.refractDir = pb.normalize(this.refractDir);
        this.$l.refractUV = this.screenUV;
        this.$l.refractPath = this.straightDist;
        if (!march) {
          // Fixed step, not the scene distance: that jumps across silhouettes
          // and paints a second copy of the object.
          this.refractUV = this.waterRefractUV(
            this.screenUV,
            this.uvBase,
            pb.add(this.worldPos, pb.mul(this.refractDir, this.cheapRefractionDepth)),
            this.refractionScale
          );
          this.$return(pb.vec3(this.refractUV, this.refractPath));
        } else {
          this.$l.refractDirView = pb.mul(ShaderHelper.getViewMatrix(this), pb.vec4(this.refractDir, 0)).xyz;
          this.$l.refractStepZ = pb.min(this.refractDirView.z, -1e-4);
          this.$l.maxPath = pb.mul(this.straightDist, REFRACT_MAX_PATH_RATIO);
          this.$l.marchResult = this.waterRefractMarch(
            this.worldPos,
            this.refractDir,
            this.screenUV,
            this.uvBase,
            this.surfaceViewZ,
            this.refractStepZ,
            ShaderHelper.getCameraParams(this).y,
            this.maxPath,
            this.straightDist
          );
          this.refractUV = this.marchResult.xy;
          this.refractPath = pb.clamp(this.marchResult.z, 0, this.maxPath);
          // A finite scene point above the surface at the refracted UV is an
          // object poking through: fall back to the straight sample.
          this.$l.sceneHit = ShaderHelper.samplePositionFromDepth(
            this,
            ShaderHelper.getLinearDepthTexture(this),
            this.refractUV,
            ShaderHelper.getJitteredInvVPMatrix(this),
            ShaderHelper.getCameraParams(this).xy
          );
          this.$if(
            pb.and(pb.lessThan(this.sceneHit.w, 0.999), pb.greaterThan(this.sceneHit.y, this.worldPos.y)),
            function () {
              this.refractUV = this.screenUV;
              this.refractPath = this.straightDist;
            }
          );
          this.$return(pb.vec3(this.refractUV, this.refractPath));
        }
      }
    );
    return scope.waterRefraction(
      worldPos,
      normal,
      eyeVecNorm,
      screenUV,
      surfaceViewZ,
      straightDepth01,
      straightWorldPos,
      straightDist,
      underwater
    ) as PBShaderExp;
  }
  /**
   * Sunlight scattered out of the water column towards the eye. Closed-form
   * single scattering in a homogeneous medium.
   *
   * With `t` the distance along the refracted view ray, `d` its length in the
   * water, `vy`/`sy` the descent rates of the view and sun rays, and
   * `r = vy / sy`:
   *
   * ```
   * S = integral(0..d) sigma_s * p * E * exp(-sigma_t * t * (1 + r)) dt
   *   = albedo * p * E * (1 - exp(-sigma_t * (1 + r) * d)) / (1 + r)
   * ```
   *
   * No `NoL` factor: that geometry is already in `r`. Only the entry Fresnel is
   * applied; the exit transmission is applied once by the caller. Assumes the
   * eye is above the surface.
   *
   * @param scope - Current shader scope.
   * @param lightEnergy - Sun irradiance perpendicular to the beam, after shadowing.
   * @param lightDir - Unit vector from the surface towards the light.
   * @param eyeVecNorm - Unit vector from the camera towards the surface.
   * @param NoL - Cosine of the sun's incidence on the wave normal.
   * @param depth - Refracted path length through the medium, in meters.
   * @returns Radiance scattered towards the eye, before the exit Fresnel.
   */
  waterSunScattering(
    scope: PBInsideFunctionScope,
    lightEnergy: PBShaderExp,
    lightDir: PBShaderExp,
    eyeVecNorm: PBShaderExp,
    NoL: PBShaderExp,
    depth: PBShaderExp,
    foam: PBShaderExp
  ) {
    const pb = scope.$builder;
    const that = this;
    pb.func(
      'waterSunScattering',
      [
        pb.vec3('lightEnergy'),
        pb.vec3('lightDir'),
        pb.vec3('eyeVecNorm'),
        pb.float('NoL'),
        pb.float('depth'),
        pb.float('foam')
      ],
      function () {
        this.$l.up = that.restUp(this);
        // Directions inside the water. The sun travels opposite to `lightDir`.
        this.$l.Lw = pb.refract(pb.neg(this.lightDir), this.up, AIR_TO_WATER_ETA);
        this.$l.Vw = pb.refract(this.eyeVecNorm, this.up, AIR_TO_WATER_ETA);
        // How fast each descends into the water, along the still water's normal
        this.$l.sy = pb.max(pb.neg(that.slopedRest ? pb.dot(this.Lw, this.up) : this.Lw.y), MIN_SUN_SLOPE);
        this.$l.vy = pb.max(pb.neg(that.slopedRest ? pb.dot(this.Vw, this.up) : this.Vw.y), 1e-3);
        this.$l.r = pb.div(this.vy, this.sy);
        this.$l.rr = pb.add(1, this.r);
        this.$l.cosTheta = pb.neg(pb.dot(this.Lw, this.Vw));
        this.$l.hg = waterScatterPhase(this, this.cosTheta, this.sunScatterParams.y);
        // Blend towards isotropic with optical thickness (multiple scattering).
        // Luminance-weighted: the phase is wavelength independent.
        this.$l.lumWeights = pb.vec3(0.2126, 0.7152, 0.0722);
        this.$l.extLum = pb.dot(this.mediumExtinction, this.lumWeights);
        this.$l.albedoLum = pb.dot(this.mediumAlbedo, this.lumWeights);
        this.$l.thickness = pb.mul(
          this.albedoLum,
          pb.sub(1, pb.exp(pb.neg(pb.mul(this.extLum, this.depth))))
        );
        this.$l.phase = pb.mix(
          this.hg,
          1 / (4 * Math.PI),
          pb.smoothStep(0, 0.5, pb.clamp(this.thickness, 0, 1))
        );
        this.$l.k = pb.mul(this.mediumExtinction, this.rr);
        this.$l.integral = pb.div(pb.sub(pb.vec3(1), pb.exp(pb.neg(pb.mul(this.k, this.depth)))), this.rr);
        // Entry Fresnel. Zero at NoL <= 0, where the subsurface term takes over.
        // Foam is a mass of bubbles, not a mirror, so it blends towards full
        // transmission.
        this.$l.entry = pb.sub(1, pb.add(WATER_F0, pb.mul(1 - WATER_F0, pb.pow(pb.sub(1, this.NoL), 5))));
        this.$l.entry = pb.mix(this.entry, pb.float(1), this.foam);
        this.$return(
          pb.mul(
            this.mediumAlbedo,
            this.lightEnergy,
            this.integral,
            pb.mul(this.phase, this.entry, this.sunScatterParams.x)
          )
        );
      }
    );
    return scope.waterSunScattering(lightEnergy, lightDir, eyeVecNorm, NoL, depth, foam) as PBShaderExp;
  }
  waterShading(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    worldNormal: PBShaderExp,
    foamFactor: PBShaderExp,
    crestHeight: PBShaderExp,
    restXZ: PBShaderExp,
    restXZGrad: PBShaderExp,
    foamFlow: PBShaderExp,
    coverage: PBShaderExp,
    sheetThickness: PBShaderExp,
    wallFoam: PBShaderExp,
    scenePos: PBShaderExp,
    groundFoamDensity: PBShaderExp,
    groundGrad: PBShaderExp,
    groundNormal: PBShaderExp,
    groundFoamWeight: PBShaderExp,
    roughness: PBShaderExp,
    slopeVar: Nullable<PBShaderExp>
  ) {
    const pb = scope.$builder;
    const that = this;
    const debugOutput = this.debugOutput;
    const hasGroundFoam = !!(this._shoreWaveGenerator && this._foamFieldGenerator);
    const hasWallFoam = this.hasWallFoam();
    // The environment's prefiltered radiance, for the distant sky reflection
    const envLight = this.needCalculateEnvLight() ? (this.drawContext.env?.light.envLight ?? null) : null;
    // An additive light pass (a light after the first, see LightPass) adds its lights alone: the
    // scene behind the water and its reflection are in from the base pass, and would add again
    const baseLightPass = !this.drawContext.lightBlending;
    // Transmittance over `depth` meters of path.
    pb.func('getAbsorption', [pb.float('depth')], function () {
      this.$return(pb.exp(pb.neg(pb.mul(this.mediumExtinction, this.depth))));
    });
    // Fraction of incident irradiance scattered back over `depth` meters of path.
    pb.func('getScattering', [pb.float('depth')], function () {
      this.$return(
        pb.mul(
          this.mediumAlbedo,
          pb.sub(pb.vec3(1), pb.exp(pb.neg(pb.mul(this.mediumExtinction, this.depth))))
        )
      );
    });
    // Mean Fresnel over a Gaussian distribution of unresolved slopes of standard
    // deviation `sigmaV` along the view direction, Bruneton, Neyret & Holzschuch,
    // "Real-time Realistic Ocean Lighting using Seamless Transitions from Geometry
    // to BRDF" (Eurographics 2010), as their ocean demo fits it:
    // (1 - cos)^(5 exp(-2.69 sigma)) / (1 + 22.7 sigma^1.5), Schlick at sigma = 0.
    pb.func('meanFresnel', [pb.float('cosThetaV'), pb.float('sigmaV')], function () {
      this.$return(
        pb.div(
          pb.pow(pb.sub(1, this.cosThetaV), pb.mul(5, pb.exp(pb.mul(-2.69, this.sigmaV)))),
          pb.add(1, pb.mul(22.7, pb.pow(this.sigmaV, 1.5)))
        )
      );
    });
    pb.func(
      'fresnel',
      [pb.vec3('normal'), pb.vec3('eyeVec'), pb.bool('underwater'), pb.float('sigmaV')],
      function () {
        // abs, not clamp: a folded crest flips the sign inside one wave, and a
        // clamp would drop to F0 exactly at the most grazing geometry.
        this.$l.NoV = pb.clamp(pb.abs(pb.dot(this.normal, this.eyeVec)), 0, 1);
        this.$if(this.underwater, function () {
          this.$l.sinT2 = pb.mul(WATER_TO_AIR_ETA * WATER_TO_AIR_ETA, pb.sub(1, pb.mul(this.NoV, this.NoV)));
          // Total internal reflection outside the Snell window. Not scaled by
          // reflectionStrength: there is no transmitted ray to reveal.
          this.$l.f = pb.float(1);
          this.$if(pb.lessThan(this.sinT2, 1), function () {
            // Schlick takes the cosine on the less dense side. F0 is symmetric.
            this.$l.cosT = pb.sqrt(pb.max(pb.sub(1, this.sinT2), 0));
            this.f = pb.clamp(
              pb.mul(
                pb.add(WATER_F0, pb.mul(1 - WATER_F0, pb.pow(pb.sub(1, this.cosT), 5))),
                this.reflectionStrength
              ),
              0,
              1
            );
          });
          this.$return(this.f);
        });
        this.$l.f = pb.add(WATER_F0, pb.mul(1 - WATER_F0, this.meanFresnel(this.NoV, this.sigmaV)));
        this.$return(pb.clamp(pb.mul(this.f, this.reflectionStrength), 0, 1));
      }
    );
    pb.func(
      'lightSpecular',
      [
        pb.vec3('lightDir'),
        pb.vec3('eyeVecNorm'),
        pb.vec3('normal'),
        pb.vec3('lightColor'),
        pb.float('roughness')
      ],
      function () {
        this.$l.f0 = pb.vec3(WATER_F0);
        this.$l.f90 = pb.vec3(1);
        this.$l.L = this.lightDir;
        this.$l.V = pb.neg(this.eyeVecNorm);
        this.$l.halfVec = pb.normalize(pb.add(this.L, this.V));
        this.$l.NoH = pb.clamp(pb.dot(this.normal, this.halfVec), 0, 1);
        this.$l.NoL = pb.clamp(pb.dot(this.normal, this.L), 0, 1);
        this.$l.specular = pb.vec3(0);
        this.$if(pb.greaterThan(this.NoL, 0), function () {
          this.$l.VoH = pb.clamp(pb.dot(this.V, this.halfVec), 0, 1);
          this.$l.NoV = pb.clamp(pb.dot(this.normal, this.V), 0, 1);
          this.$l.F = fresnelSchlick(this, this.VoH, this.f0, this.f90);
          this.$l.alphaRoughness = pb.mul(this.roughness, this.roughness);
          this.$l.D = distributionGGX(this, this.NoH, this.alphaRoughness);
          this.$l.VIS = visGGX(this, this.NoV, this.NoL, this.alphaRoughness);
          this.specular = pb.mul(this.D, this.VIS, this.F, this.lightColor);
        });
        this.$return(this.specular);
      }
    );
    // White foam revealed from a foam texture pattern (up to four samples, each
    // its value and slopes along x and z per metre, blended by their weights)
    // by a density with a feathered black point, as (white foam, its slope
    // along world x, along z).
    pb.func(
      'waterWhiteFoam',
      [
        pb.float('density'),
        pb.vec4('value'),
        pb.vec4('slopeX'),
        pb.vec4('slopeZ'),
        pb.vec4('weight'),
        pb.float('feather')
      ],
      function () {
        this.$l.d = pb.sub(1, pb.clamp(this.density, 0, 1));
        // Cut every sample, then blend; never blend the samples before the cut
        this.$l.t = pb.clamp(
          pb.div(pb.sub(this.value, pb.vec4(this.d)), this.feather),
          pb.vec4(0),
          pb.vec4(1)
        );
        this.$l.foam = pb.dot(pb.mul(this.t, this.t, pb.sub(pb.vec4(3), pb.mul(this.t, 2))), this.weight);
        // Slope of the cut: the sample's slope times d(cut)/d(sample)
        this.$l.g = pb.div(pb.mul(pb.vec4(6), this.t, pb.sub(pb.vec4(1), this.t)), this.feather);
        this.$return(
          pb.vec3(
            this.foam,
            pb.dot(pb.mul(this.slopeX, this.g), this.weight),
            pb.dot(pb.mul(this.slopeZ, this.g), this.weight)
          )
        );
      }
    );
    pb.func(
      'waterShading',
      [
        pb.vec3('worldPos'),
        pb.vec3('worldNormal'),
        pb.float('foamFactor'),
        pb.float('crestHeight'),
        pb.vec2('restXZ'),
        pb.vec4('restXZGrad'),
        pb.vec2('foamFlow'),
        pb.float('coverage'),
        pb.float('sheetThickness'),
        pb.float('wallFoam'),
        pb.vec4('scenePos'),
        pb.float('groundFoamDensity'),
        pb.vec4('groundGrad'),
        pb.vec3('groundNormal'),
        pb.float('groundFoamWeight'),
        pb.float('roughness'),
        ...(slopeVar ? [pb.vec3('slopeVar')] : [])
      ],
      function () {
        this.$l.screenUV = pb.div(pb.vec2(this.$builtins.fragCoord.xy), ShaderHelper.getRenderSize(this));
        this.$l.dist = pb.length(pb.sub(this.worldPos, ShaderHelper.getCameraPosition(this)));
        if (slopeVar) {
          // The generator has already faded the slopes too fine for the pixel
          this.$l.normal = pb.normalize(this.worldNormal);
        } else {
          this.$l.normalScale = pb.clamp(pb.div(100, this.dist), 0, 1);
          // Flattened towards the still water with distance
          this.$l.normal = that.slopedRest
            ? pb.normalize(pb.mix(that.restUp(this), this.worldNormal, this.normalScale))
            : pb.normalize(pb.mul(this.worldNormal, pb.vec3(this.normalScale, 1, this.normalScale)));
        }
        this.$l.wPos = this.scenePos;
        this.$l.eyeVec = pb.sub(this.worldPos.xyz, ShaderHelper.getCameraPosition(this));
        this.$l.eyeVecNorm = pb.normalize(this.eyeVec);
        // Mirror-term normal, turned towards the eye on a folded underside.
        // Flipped on the cosine, not on `frontFacing`, which is discontinuous
        // along the fold's triangle edge. `eyeVecNorm` points camera -> surface,
        // so the flip case is the positive dot.
        this.$l.shadingNormal = this.$choice(
          pb.greaterThan(pb.dot(this.normal, this.eyeVecNorm), 0),
          pb.neg(this.normal),
          this.normal
        );
        // Diffuse-term normal, from the unflipped wave normal (the eye-facing
        // flip would point it into the lower hemisphere on any steep back
        // slope), mixed towards up as normal.y falls.
        this.$l.diffuseWeight = pb.smoothStep(
          0,
          0.5,
          that.slopedRest ? pb.dot(this.normal, that.restUp(this)) : this.normal.y
        );
        this.$l.diffuseNormal = pb.normalize(pb.mix(that.restUp(this), this.normal, this.diffuseWeight));
        // Eye below the rest plane, not `!frontFacing`: a choppy fold (J < 0)
        // flips the winding and would read as seen from below.
        this.$l.restLevel = pb.sub(this.worldPos.y, this.crestHeight);
        this.$l.underwaterEye = pb.or(
          pb.lessThan(this.eyeSide, 0),
          pb.and(
            pb.equal(this.eyeSide, 0),
            pb.lessThan(ShaderHelper.getCameraPosition(this).y, this.restLevel)
          )
        );
        this.$l.depth = pb.length(pb.sub(this.wPos.xyz, this.worldPos));
        this.$l.viewPos = pb.mul(ShaderHelper.getViewMatrix(this), pb.vec4(this.worldPos, 1)).xyz;
        this.incidentVec = pb.normalize(pb.sub(this.worldPos, ShaderHelper.getCameraPosition(this)));
        this.reflectVecW = pb.reflect(this.incidentVec, this.shadingNormal);
        this.$l.reflectance = pb.vec3();
        if (baseLightPass) {
          this.$l.hitInfo = pb.vec4(0);
          // Trace only rays leaving the surface: up from above, down from below.
          this.$if(
            this.$choice(
              this.underwaterEye,
              pb.lessThan(
                that.slopedRest ? pb.dot(this.reflectVecW, that.restUp(this)) : this.reflectVecW.y,
                0
              ),
              pb.greaterThan(
                that.slopedRest ? pb.dot(this.reflectVecW, that.restUp(this)) : this.reflectVecW.y,
                0
              )
            ),
            function () {
              this.reflectVec = pb.mul(ShaderHelper.getViewMatrix(this), pb.vec4(this.reflectVecW, 0)).xyz;
              // Projected as the scene was drawn, jittered under TAA, as the depth the ray is
              // traced through and the colour it reads were: unjittered, the ray landed off them
              // by up to half a pixel, by a different amount every frame, and grass blades and
              // other thin objects it hit one frame it missed the next
              this.$l.ssrProj = ShaderHelper.getProjectionMatrix(this);
              this.ssrProj = pb.mat4(
                this.ssrProj[0],
                this.ssrProj[1],
                pb.add(this.ssrProj[2], pb.vec4(ShaderHelper.getProjectionMatrixJitterValue(this), 0, 0)),
                this.ssrProj[3]
              );
              this.hitInfo = ShaderHelper.getHiZDepthTexture(this)
                ? screenSpaceRayTracing_HiZ(
                    this,
                    this.viewPos,
                    this.reflectVec,
                    ShaderHelper.getViewMatrix(this),
                    this.ssrProj,
                    ShaderHelper.getInvProjectionMatrix(this),
                    ShaderHelper.getCameraParams(this).xy,
                    pb.int(ShaderHelper.getHiZDepthTextureMipLevelCount(this)),
                    SSR_MARCH_STEPS,
                    this.ssrParams.x,
                    pb.vec4(ShaderHelper.getRenderSize(this), ShaderHelper.getHiZDepthTextureSize(this)),
                    ShaderHelper.getHiZDepthTexture(this),
                    undefined,
                    undefined,
                    undefined,
                    // Where along its first step the march starts, per pixel and frame: the
                    // banding of steps shared by every pixel turns into noise TAA averages out
                    pb.sub(
                      SSR_interleavedGradientNoise(
                        this,
                        pb.floor(this.$builtins.fragCoord.xy),
                        pb.mod(pb.float(ShaderHelper.getFramestamp(this)), SSR_STEP_OFFSET_FRAMES)
                      ),
                      0.5
                    ),
                    // The water is not in the depth it traces: a hit next to the start is the
                    // bank it meets, not the surface itself
                    true
                  )
                : screenSpaceRayTracing_Linear2D(
                    this,
                    this.viewPos,
                    this.reflectVec,
                    ShaderHelper.getViewMatrix(this),
                    this.ssrProj,
                    ShaderHelper.getInvProjectionMatrix(this),
                    ShaderHelper.getCameraParams(this).xy,
                    this.ssrParams.x,
                    this.ssrParams.y,
                    this.ssrParams.z,
                    this.ssrParams.w,
                    pb.vec4(ShaderHelper.getRenderSize(this), ShaderHelper.getLinearDepthTextureSize(this)),
                    ShaderHelper.getLinearDepthTexture(this),
                    undefined,
                    undefined,
                    undefined,
                    true
                  );
            }
          );
          this.$l.refl = this.reflectVecW;
          // Fallback where the trace misses. From above: the sky, with the
          // reflection y floored so grazing rays do not read the bake's black
          // lower hemisphere. From below: the medium's asymptotic colour
          // albedo * ambient, the d -> inf limit of the underwater pass.
          this.$l.reflMiss = pb.vec3();
          this.$if(this.underwaterEye, function () {
            this.$l.downwelling = ShaderHelper.sampleBakedSkyPreExposed(this, pb.vec3(0, 1, 0));
            this.reflMiss = pb.mul(this.mediumAlbedo, this.downwelling);
          }).$else(function () {
            this.refl.y = pb.max(this.refl.y, HORIZON_REFLECT_BIAS);
            this.refl = pb.normalize(this.refl);
            // The mirror image of the visible sky, at its on-screen scale: the bake
            // brought to the live exposure without the environment light's
            // strength, which dims the IBL and not the sky itself.
            this.reflMiss = pb.mul(
              pb.textureSampleLevel(ShaderHelper.getBakedSkyTexture(this), this.refl, 0).rgb,
              this.skyReflectScale
            );
            if (envLight?.hasRadiance()) {
              // Blurred as the distant normals are: the prefiltered radiance at
              // the surface's roughness, in the same pre-exposed space
              this.$l.skyBlur = pb.smoothStep(SKY_PREFILTER_START, SKY_PREFILTER_FULL, this.roughness);
              this.$if(pb.greaterThan(this.skyBlur, 0), function () {
                this.reflMiss = pb.mix(
                  this.reflMiss,
                  pb.mul(envLight.getRadiance(this, this.refl, this.roughness)!.rgb, this.skyReflectScale),
                  this.skyBlur
                );
              });
            }
          });
          // The traced reflection blurred by roughness as Uludag's cone-traced
          // reflections blur it ("Hi-Z Screen-Space Cone-Traced Reflections",
          // GPU Pro 5, 2014): the lobe as a cone of half angle
          // acos(0.244^(1 / (n + 1))) for a Phong power n, here
          // n = 2 / alpha^2 - 2 for the GGX alpha (Walter et al., "Microfacet
          // Models for Refraction through Rough Surfaces", EGSR 2007); its
          // footprint where the ray hits the radius of the circle inscribed in
          // the isosceles triangle of the cone over the screen-space ray, in
          // pixels; and the scene colour read at the level of that radius
          this.$l.alpha = pb.mul(this.roughness, this.roughness);
          this.$l.phongPower = pb.max(pb.sub(pb.div(2, pb.max(pb.mul(this.alpha, this.alpha), 1e-6)), 2), 0);
          this.$l.coneCos = pb.pow(0.244, pb.div(1, pb.add(this.phongPower, 1)));
          this.$l.coneTan = pb.div(
            pb.sqrt(pb.max(pb.sub(1, pb.mul(this.coneCos, this.coneCos)), 0)),
            pb.max(this.coneCos, 1e-4)
          );
          this.$l.coneBase = pb.mul(2, this.coneTan, this.hitInfo.z);
          this.$l.coneRadius = pb.div(
            pb.mul(
              this.coneBase,
              pb.sub(
                pb.sqrt(
                  pb.add(pb.mul(this.coneBase, this.coneBase), pb.mul(4, this.hitInfo.z, this.hitInfo.z))
                ),
                this.coneBase
              )
            ),
            pb.max(pb.mul(4, this.hitInfo.z), 1e-4)
          );
          this.$l.reflectLod = pb.clamp(pb.log2(pb.max(this.coneRadius, 1)), 0, REFRACT_BLUR_MAX_LOD);
          this.$l.hitColor = pb.textureSampleLevel(
            ShaderHelper.getSceneColorTexture(this),
            this.hitInfo.xy,
            this.reflectLod
          ).rgb;
          const prevSceneColor = ShaderHelper.getPrevSceneColorTexture(this);
          if (prevSceneColor) {
            // Where the reflection is sharp, the last frame's anti-aliased scene where the hit
            // lay in it, in place of this frame's: thin geometry, grass blades and twigs, aliases
            // differently at every jitter of the projection, which the water's own low temporal
            // weight leaves for the reflection to show. Reprojected by the camera's motion. The
            // history has no mips, so the reflection reads this frame's scene where it blurs
            // over more than a pixel
            this.$l.historyWeight = pb.clamp(pb.sub(1, this.reflectLod), 0, 1);
            this.$if(
              pb.and(pb.greaterThan(this.hitInfo.w, 0), pb.greaterThan(this.historyWeight, 0)),
              function () {
                this.$l.hitPos = ShaderHelper.samplePositionFromDepth(
                  this,
                  ShaderHelper.getLinearDepthTexture(this),
                  this.hitInfo.xy,
                  ShaderHelper.getJitteredInvVPMatrix(this),
                  ShaderHelper.getCameraParams(this).xy
                ).xyz;
                this.$l.prevClip = pb.mul(
                  ShaderHelper.getPrevUnjitteredViewProjectionMatrix(this),
                  pb.vec4(this.hitPos, 1)
                );
                this.$if(pb.greaterThan(this.prevClip.w, 0), function () {
                  this.$l.prevUV = pb.add(
                    pb.mul(pb.div(this.prevClip.xy, this.prevClip.w), 0.5),
                    pb.vec2(0.5)
                  );
                  // Faded out towards the border of the last frame's screen as the hit is
                  // towards this one's, beyond which the history holds nothing of it
                  this.$l.prevBorderWidth = pb.mul(
                    pb.vec2(
                      pb.div(ShaderHelper.getRenderSize(this).y, ShaderHelper.getRenderSize(this).x),
                      1
                    ),
                    0.05
                  );
                  this.$l.prevBorder = pb.mul(
                    pb.smoothStep(pb.vec2(0), this.prevBorderWidth, this.prevUV),
                    pb.sub(
                      pb.vec2(1),
                      pb.smoothStep(pb.sub(pb.vec2(1), this.prevBorderWidth), pb.vec2(1), this.prevUV)
                    )
                  );
                  this.hitColor = pb.mix(
                    this.hitColor,
                    pb.mul(
                      pb.textureSampleLevel(prevSceneColor, this.prevUV, 0).rgb,
                      ShaderHelper.getPrevSceneColorScale(this)
                    ),
                    pb.mul(this.historyWeight, this.prevBorder.x, this.prevBorder.y)
                  );
                });
              }
            );
          }
          this.reflectance = pb.mix(this.reflMiss, this.hitColor, this.hitInfo.w);
        }
        this.$l.refractInfo = that.waterRefraction(
          this,
          this.worldPos,
          this.normal,
          this.eyeVecNorm,
          this.screenUV,
          this.viewPos.z,
          this.wPos.w,
          this.wPos.xyz,
          this.depth,
          this.underwaterEye
        );
        this.$l.refractUV = this.refractInfo.xy;
        // Medium path is the refracted length, not the straight line.
        this.depth = this.refractInfo.z;
        // Zero from below: the column the eye is inside belongs to the
        // Underwater pass, and charging it twice smears the Snell window.
        this.$l.mediumPath = this.$choice(this.underwaterEye, pb.float(0), this.depth);
        // Blur LOD: log2 in path length (each mip doubles the width), driven by
        // scattering rather than extinction (absorption darkens without blurring).
        this.$l.refractBlur = pb.log2(
          pb.add(1, pb.mul(this.mediumPath, pb.add(REFRACT_BLUR_GEOMETRIC, this.refractBlurDensity)))
        );
        this.$l.refraction = baseLightPass
          ? pb.textureSampleLevel(
              ShaderHelper.getSceneColorTexture(this),
              this.refractUV,
              pb.clamp(this.refractBlur, 0, REFRACT_BLUR_MAX_LOD)
            ).rgb
          : pb.vec3(0);
        this.$l.refractionRaw = this.refraction;
        this.$l.absorption = this.getAbsorption(this.mediumPath);
        this.refraction = pb.mul(this.refraction, this.absorption);
        this.$l.viewXZ = pb.neg(this.eyeVecNorm.xz);
        if (slopeVar) {
          // Variance of the slopes the normal no longer shows along the view
          // direction, as Bruneton's MeanFresnel takes it
          this.$l.sigmaV = pb.sqrt(
            pb.max(
              pb.div(
                pb.add(
                  pb.mul(this.viewXZ.x, this.viewXZ.x, this.slopeVar.x),
                  pb.mul(this.viewXZ.y, this.viewXZ.y, this.slopeVar.y),
                  pb.mul(this.viewXZ.x, this.viewXZ.y, this.slopeVar.z, 2)
                ),
                pb.max(pb.dot(this.viewXZ, this.viewXZ), 1e-6)
              ),
              0
            )
          );
        } else {
          // Variance of the slopes the flattened normal no longer shows, (1 - k^2)
          // of the sea's for a slope scaled by k, along the view direction in wind
          // space as Bruneton's MeanFresnel takes it
          this.$l.viewWind = pb.vec2(
            pb.dot(this.viewXZ, this.unresolvedSlope.xy),
            pb.dot(this.viewXZ, pb.vec2(pb.neg(this.unresolvedSlope.y), this.unresolvedSlope.x))
          );
          this.$l.viewWindT = pb.div(
            pb.mul(this.viewWind, this.viewWind),
            pb.max(pb.dot(this.viewXZ, this.viewXZ), 1e-6)
          );
          this.$l.sigmaV = pb.sqrt(
            pb.mul(
              pb.dot(this.viewWindT, this.unresolvedSlope.zw),
              pb.sub(1, pb.mul(this.normalScale, this.normalScale))
            )
          );
        }
        this.$l.fresnelTerm = this.fresnel(
          this.shadingNormal,
          pb.neg(this.eyeVecNorm),
          this.underwaterEye,
          this.sigmaV
        );
        // Foam density from the wave generator: crests, wakes, breaking shore waves
        this.$l.crestDensity = pb.clamp(
          pb.mul(pb.pow(pb.clamp(this.foamFactor, 0, 1), this.foamShadingParams.y), this.foamShadingParams.x),
          0,
          1
        );
        if (hasWallFoam) {
          this.$l.wallDensity = pb.clamp(this.wallFoam, 0, 1);
        }
        // The foam texture, carried at the flow the generators report; only
        // where there is foam to cut from it
        const pattern = declareFoamPattern(this, 'foamPattern');
        this.$if(
          pb.greaterThan(hasWallFoam ? pb.max(this.crestDensity, this.wallDensity) : this.crestDensity, 0),
          function () {
            sampleFoamPattern(
              this,
              this.foamTex,
              this.restXZ,
              this.restXZGrad,
              this.foamUVScale,
              this.foamFlow,
              pb.vec2(FOAM_DRIFT_VELOCITY.x, FOAM_DRIFT_VELOCITY.y),
              this.waterClock,
              pattern
            );
          }
        );
        const whiteFoam = (s: PBInsideFunctionScope, density: PBShaderExp, p: FoamPattern) =>
          s.waterWhiteFoam(density, p.value, p.slopeX, p.slopeZ, p.weight, s.foamLookParams.x) as PBShaderExp;
        this.$l.crestWhite = whiteFoam(this, this.crestDensity, pattern);
        if (hasWallFoam) {
          // Wall foam, cut from the same texture by its own density: whole against
          // the wall, fraying as it thins. Its strength scales opacity after the cut.
          this.$l.wallCut = whiteFoam(this, this.wallDensity, pattern);
          this.$l.wallWhite = pb.mul(this.wallCut.x, this.foamShadingParams.z);
          // The two layers combine as independent covers.
          this.$l.foam = pb.sub(1, pb.mul(pb.sub(1, this.crestWhite.x), pb.sub(1, this.wallWhite)));
          this.$l.foamGrad = pb.add(
            pb.mul(this.crestWhite.yz, pb.sub(1, this.wallWhite)),
            pb.mul(this.wallCut.yz, this.foamShadingParams.z, pb.sub(1, this.crestWhite.x))
          );
          this.$l.bubbleDensity = pb.sub(
            1,
            pb.mul(
              pb.sub(1, this.crestDensity),
              pb.sub(1, pb.mul(this.wallDensity, this.foamShadingParams.z))
            )
          );
        } else {
          this.$l.foam = this.crestWhite.x;
          this.$l.foamGrad = this.crestWhite.yz;
          this.$l.bubbleDensity = this.crestDensity;
        }
        // Normal of the white foam's relief: the cut's slope times a step of a
        // quarter texel of octave 0 per metre of view depth. The relief grows
        // with distance up to where the pattern takes larger octaves, whose
        // slopes fall as the step grows, and holds from there on.
        this.$l.foamStep = pb.mul(this.dist, 0.25, foamTexelSize(this, this.foamTex, this.foamUVScale));
        this.$l.foamNormal = pb.normalize(
          pb.add(
            this.diffuseNormal,
            pb.mul(
              pb.vec3(pb.neg(this.foamGrad.x), 0, pb.neg(this.foamGrad.y)),
              this.foamLookParams.y,
              this.foamStep
            )
          )
        );
        // The white foam covers the water, its mirror and what is seen through
        // it alike, laid over the finished water colour
        // (lerp(col, whiteFoam, a)): both only on the share without foam.
        // `bodyWeight`, the exit transmission on that share, weighs the
        // refraction and every body term below.
        this.$l.waterShare = pb.sub(1, this.foam);
        this.$l.bodyWeight = pb.mul(pb.sub(1, this.fresnelTerm), this.waterShare);
        this.fresnelTerm = pb.mul(this.fresnelTerm, this.waterShare);
        this.$l.finalColor = pb.add(
          pb.mul(this.refraction, this.bodyWeight),
          pb.mul(this.reflectance, this.fresnelTerm)
        );
        // Prefer the wave generator's own ground for the thickness of thin swash.
        this.$l.edgeThickness = this.$choice(
          pb.greaterThanEqual(this.sheetThickness, 0),
          this.sheetThickness,
          // Sky reconstructs to the far plane, which can lie above an infinite
          // surface. With no bottom there, keep the water and foam fully visible.
          this.$choice(
            pb.greaterThanEqual(this.wPos.w, SCENE_SKY_DEPTH01),
            pb.max(this.edgeFadeWidth, 1e-4),
            that.depthUnderSurface(this, this.worldPos, this.wPos.xyz)
          )
        );
        this.$l.foamFade = pb.mul(
          this.$choice(
            pb.greaterThanEqual(this.sheetThickness, 0),
            pb.float(1),
            this.$choice(
              pb.greaterThan(this.edgeFadeWidth, 0),
              pb.smoothStep(
                0,
                pb.max(pb.mul(this.edgeFadeWidth, FOAM_EDGE_FADE_SHARE), 1e-4),
                this.edgeThickness
              ),
              pb.float(1)
            )
          ),
          this.coverage
        );
        // Light the foam sends back, kept apart so the edge fade below can keep
        // the foam on a sheet too thin to show the water
        this.$l.foamRadiance = pb.vec3(0);
        this.$l.groundFoamOpacity = pb.float(0);
        this.$l.groundFoamRadiance = pb.vec3(0);
        if (hasGroundFoam) {
          const shore = that._shoreWaveGenerator!;
          this.$if(pb.greaterThan(this.groundFoamDensity, 1e-3), function () {
            // The water's foam pattern at the ground, carried as the water's is
            // there: it stands still near the shore (see nearShore), so the
            // beach's foam and the water's are one pattern through the handover.
            const groundPattern = declareFoamPattern(this, 'groundPattern');
            sampleFoamPattern(
              this,
              this.foamTex,
              this.scenePos.xz,
              this.groundGrad,
              this.foamUVScale,
              shore.calcFoamFlow(this, this.scenePos.xz, this.ffDrift),
              pb.vec2(FOAM_DRIFT_VELOCITY.x, FOAM_DRIFT_VELOCITY.y),
              this.waterClock,
              groundPattern
            );
            this.$l.groundFoamWhite = whiteFoam(
              this,
              pb.clamp(
                pb.mul(pb.pow(this.groundFoamDensity, this.foamShadingParams.y), this.foamShadingParams.x),
                0,
                1
              ),
              groundPattern
            );
            this.groundFoamOpacity = this.groundFoamWhite.x;
          });
          // The carrier P can still foam while its projected ground Q is dry.
          // Keep that visible cover through the handoff; once P drains, only
          // the ground foam remains. Set opacity before lighting both covers.
          this.groundFoamOpacity = pb.max(this.groundFoamOpacity, pb.mul(this.foam, this.foamFade));
        }
        // Debug accumulators. Dead in the `none` variant.
        this.$l.dbgSubsurface = pb.vec3(0);
        this.$l.dbgSunScatter = pb.vec3(0);
        this.$l.dbgShadow = pb.vec3(1);
        this.$l.dbgSpecular = pb.vec3(0);
        // Subsurface crest gate: the lit wall thins with height,
        // path = max(floor, exp(-softplus(h / H))), gate = exp(-sigma_t *
        // scale * path). On the vertex displacement, not the normal tilt,
        // which is zero at the crest and carries every ripple.
        this.$l.sssT = pb.div(this.crestHeight, this.subsurfaceParams.y);
        // softplus in the overflow-safe form max(t,0) + w*log(1+exp(-|t|/w)).
        this.$l.sssRise = pb.add(
          pb.max(this.sssT, 0),
          pb.mul(
            SSS_HEIGHT_SOFTNESS,
            pb.log(pb.add(1, pb.exp(pb.div(pb.neg(pb.abs(this.sssT)), SSS_HEIGHT_SOFTNESS))))
          )
        );
        this.$l.sssPath = pb.max(pb.exp(pb.neg(this.sssRise)), SSS_CREST_PATH_FLOOR);
        this.$l.sssThickness = pb.exp(
          pb.neg(pb.mul(this.mediumExtinction, pb.mul(this.sssPath, SSS_ABSORPTION_SCALE)))
        );
        // For the debug views that rebuild the sun terms outside the loop.
        this.dbgLightDir = pb.vec3(0, 1, 0);
        that.forEachLight(this, function (type, posRange, dirCutoff, colorIntensity, extra, shadow) {
          this.$l.lightAtten = that.calculateLightAttenuation(
            this,
            type,
            this.worldPos,
            posRange,
            dirCutoff,
            extra
          );
          this.$l.lightDir = that.calculateLightDirection(
            this,
            type,
            this.worldPos,
            posRange,
            dirCutoff,
            extra
          );
          this.dbgLightDir = this.lightDir;
          this.$l.NoL = pb.clamp(pb.dot(this.normal, this.lightDir), 0, 1);
          this.$l.NoLdiffuse = pb.clamp(pb.dot(this.diffuseNormal, this.lightDir), 0, 1);
          // From the raw cosine, so a lee slope below zero still wraps up.
          this.$l.NoLfoam = pb.clamp(
            pb.div(pb.add(pb.dot(this.foamNormal, this.lightDir), FOAM_LIGHT_WRAP), 1 + FOAM_LIGHT_WRAP),
            0,
            1
          );
          this.$l.lightEnergy = pb.mul(colorIntensity.rgb, colorIntensity.a, this.lightAtten);
          this.$l.specularTerm = pb.vec3(0);
          // A rect light's mirror image is the rect itself: integrate the GGX
          // lobe over it with LTC, as the PBR materials do. One direction would
          // shrink it to a point highlight on a surface this smooth.
          const rectLight = function (this: PBInsideFunctionScope) {
            this.$l.rectTerms = evaluateLTCRectLightTerms(
              this,
              this.worldPos,
              this.shadingNormal,
              pb.neg(this.eyeVecNorm),
              this.roughness,
              posRange,
              dirCutoff.xyz,
              extra.xyz
            );
            this.specularTerm = pb.mul(
              colorIntensity.rgb,
              colorIntensity.a,
              this.rectTerms.x,
              pb.add(pb.mul(this.rectTerms.y, WATER_F0), pb.mul(this.rectTerms.z, 1 - WATER_F0))
            );
          };
          const punctualLight = function (this: PBInsideFunctionScope) {
            this.specularTerm = this.lightSpecular(
              this.lightDir,
              this.eyeVecNorm,
              this.shadingNormal,
              this.lightEnergy,
              this.roughness
            );
          };
          that.branchOnRectLight(this, type, rectLight, punctualLight);
          this.$l.lightContrib = this.specularTerm;
          // Backlit-crest subsurface: grazing^2 * (view ray mirrored
          // in the rest plane, against the sun)^4 * sun-above-horizon fade.
          // Both cosines are floored.
          this.$l.sssToEye = pb.neg(this.eyeVecNorm);
          this.$l.sssGrazing = pb.sub(
            1,
            pb.clamp(that.slopedRest ? pb.dot(this.sssToEye, that.restUp(this)) : this.sssToEye.y, 0, 1)
          );
          this.sssGrazing = pb.mix(SSS_GRAZING_FLOOR, 1, pb.mul(this.sssGrazing, this.sssGrazing));
          this.$l.sssMirror = pb.reflect(this.sssToEye, that.restUp(this));
          this.$l.sssAlign = pb.clamp(pb.dot(pb.neg(this.sssMirror), this.lightDir), 0, 1);
          this.sssAlign = pb.mul(this.sssAlign, this.sssAlign);
          this.sssAlign = pb.mix(SSS_SUN_ALIGN_FLOOR, 1, pb.mul(this.sssAlign, this.sssAlign));
          this.$l.sssSunUp = pb.smoothStep(0, 0.1, this.lightDir.y);
          this.$l.sssFacing = pb.mul(this.sssGrazing, this.sssAlign, this.sssSunUp);
          // Scaled by the light colour, and by 1 / pi like the other
          // diffuse terms. Directional lights only; carries `bodyWeight`.
          this.$l.subsurfaceTerm = pb.vec3(0);
          this.$if(pb.equal(type, LIGHT_TYPE_DIRECTIONAL), function () {
            this.subsurfaceTerm = pb.mul(
              this.subsurfaceTint,
              this.lightEnergy,
              pb.mul(this.sssFacing, this.sssThickness, this.subsurfaceParams.x, 1 / Math.PI),
              this.bodyWeight
            );
            this.lightContrib = pb.add(this.lightContrib, this.subsurfaceTerm);
          });
          // Directional only (the integral assumes a parallel beam) and from
          // above only.
          this.$l.sunScatterTerm = pb.vec3(0);
          this.$if(pb.and(pb.equal(type, LIGHT_TYPE_DIRECTIONAL), pb.not(this.underwaterEye)), function () {
            this.sunScatterTerm = pb.mul(
              that.waterSunScattering(
                this,
                this.lightEnergy,
                this.lightDir,
                this.eyeVecNorm,
                this.NoLdiffuse,
                this.depth,
                this.foam
              ),
              this.bodyWeight
            );
            this.lightContrib = pb.add(this.lightContrib, this.sunScatterTerm);
          });
          // Foam as a matte layer, with a narrow glint off its relief.
          this.$l.foamGlint = pb.mul(
            pb.pow(
              pb.max(pb.dot(pb.reflect(this.eyeVecNorm, this.foamNormal), this.lightDir), 0),
              FOAM_SPECULAR_POWER
            ),
            FOAM_SPECULAR_BOOST
          );
          this.$l.foamLight = pb.mul(
            this.lightEnergy,
            this.foam,
            pb.add(pb.mul(this.foamColor, this.NoLfoam, 1 / Math.PI), pb.vec3(this.foamGlint))
          );
          this.lightContrib = pb.add(this.lightContrib, this.foamLight);
          this.$l.shadow = pb.vec3(1);
          if (shadow) {
            // The still water's normal, not the wave normal, which would jitter the lookup per pixel.
            this.shadow = pb.vec3(that.calculateShadow(this, this.worldPos, that.restUp(this), this.NoL));
            this.lightContrib = pb.mul(this.lightContrib, this.shadow);
          }
          this.foamRadiance = pb.add(this.foamRadiance, pb.mul(this.foamLight, this.shadow));
          if (hasGroundFoam) {
            this.$if(pb.greaterThan(this.groundFoamOpacity, 0), function () {
              this.$l.groundNoL = pb.clamp(
                pb.div(
                  pb.add(pb.dot(this.groundNormal, this.lightDir), FOAM_LIGHT_WRAP),
                  1 + FOAM_LIGHT_WRAP
                ),
                0,
                1
              );
              this.$l.groundShadow = pb.vec3(1);
              if (shadow) {
                this.groundShadow = pb.vec3(
                  that.calculateShadow(this, this.wPos.xyz, this.groundNormal, this.groundNoL)
                );
              }
              this.groundFoamRadiance = pb.add(
                this.groundFoamRadiance,
                pb.mul(
                  this.lightEnergy,
                  this.foamColor,
                  this.groundNoL,
                  this.groundShadow,
                  this.groundFoamOpacity,
                  1 / Math.PI
                )
              );
            });
          }
          this.finalColor = pb.add(this.finalColor, this.lightContrib);
          this.dbgSubsurface = pb.add(this.dbgSubsurface, pb.mul(this.subsurfaceTerm, this.shadow));
          this.dbgSunScatter = pb.add(this.dbgSunScatter, pb.mul(this.sunScatterTerm, this.shadow));
          this.dbgShadow = pb.min(this.dbgShadow, this.shadow);
          this.dbgSpecular = pb.add(this.dbgSpecular, pb.mul(this.specularTerm, this.shadow));
        });
        if (that.needCalculateEnvLight()) {
          // With foam on the ground both from one walk over the probes
          const envLight = that.drawContext.env!.light.envLight;
          const probes =
            hasGroundFoam && envLight.hasIrradiance()
              ? envLight.sampleProbesAlong(
                  this,
                  this.diffuseNormal,
                  [this.diffuseNormal, this.groundNormal],
                  that.drawContext
                )
              : null;
          this.$l.irradiance = that.getEnvLightIrradiance(this, this.diffuseNormal, probes?.[0]);
          // On `mediumPath`, so zero from below. The foam term is unconditional.
          this.$l.sss = pb.mul(
            this.getScattering(this.mediumPath),
            this.irradiance,
            this.bodyWeight,
            1 / Math.PI
          );
          this.finalColor = pb.add(this.finalColor, this.sss);
          this.$l.foamAmbient = pb.mul(this.irradiance, this.foamColor, this.foam, 1 / Math.PI);
          this.finalColor = pb.add(this.finalColor, this.foamAmbient);
          this.foamRadiance = pb.add(this.foamRadiance, this.foamAmbient);
          if (hasGroundFoam) {
            this.groundFoamRadiance = pb.add(
              this.groundFoamRadiance,
              pb.mul(
                that.getEnvLightIrradiance(this, this.groundNormal, probes?.[1]),
                this.foamColor,
                this.groundFoamOpacity,
                1 / Math.PI
              )
            );
          }
          // Bubbles under the white foam, part of the water body,
          // so under the white foam and the mirror: the foam texture blurred,
          // where the ray from the eye meets a layer at a depth under the
          // surface. From above the ray refracts through the wave normal, which
          // bends the bubbles against the foam as the waves pass, and never
          // runs flatter than the critical angle; from below it comes straight.
          this.$if(pb.greaterThan(this.bubbleDensity, 0), function () {
            this.$l.bubbleRay = this.$choice(
              this.underwaterEye,
              pb.neg(this.eyeVecNorm),
              pb.refract(this.eyeVecNorm, this.shadingNormal, 1 / WATER_TO_AIR_ETA)
            );
            this.$l.bubbleShift = pb.div(
              pb.mul(this.bubbleRay.xz, this.foamLookParams.w),
              pb.max(pb.neg(this.bubbleRay.y), 0.1)
            );
            this.$l.bubbleTex = sampleFoamTexture(
              this,
              this.foamTex,
              pb.mul(
                pb.sub(pb.add(this.restXZ, this.bubbleShift), pb.mul(this.foamBubbleDrift, this.waterClock)),
                this.foamUVScale
              ),
              this.restXZGrad,
              this.foamUVScale,
              FOAM_BUBBLE_MIP_SCALE,
              false
            ).x;
            this.finalColor = pb.add(
              this.finalColor,
              pb.mul(
                this.irradiance,
                this.foamBubbleColor,
                this.bubbleTex,
                pb.clamp(pb.mul(this.bubbleDensity, this.foamLookParams.z), 0, 1),
                this.bodyWeight,
                1 / Math.PI
              )
            );
          });
        }
        // A thin sheet fades into the scene behind it. Where the generator
        // knows the wet edge, its coverage keeps foam visible on even a
        // millimetre-thick sheet; elsewhere foam fades by the measured depth.
        this.$if(pb.not(this.underwaterEye), function () {
          this.$l.edgeFade = pb.mul(
            this.$choice(
              pb.greaterThan(this.edgeFadeWidth, 0),
              pb.smoothStep(0, pb.max(this.edgeFadeWidth, 1e-4), this.edgeThickness),
              pb.float(1)
            ),
            this.coverage
          );
          this.$if(pb.lessThan(this.edgeFade, 1), function () {
            this.$l.behind = baseLightPass
              ? pb.textureSampleLevel(ShaderHelper.getSceneColorTexture(this), this.screenUV, 0).rgb
              : pb.vec3(0);
            // finalColor = water (on the share without foam) + foam light: the
            // water fades into what is behind, under the foam
            this.finalColor = pb.add(
              pb.mix(
                pb.mul(this.behind, pb.sub(1, pb.mul(this.foam, this.foamFade))),
                pb.sub(this.finalColor, this.foamRadiance),
                this.edgeFade
              ),
              pb.mul(this.foamRadiance, this.foamFade)
            );
          });
          if (hasGroundFoam) {
            this.$if(pb.greaterThan(this.groundFoamWeight, 0), function () {
              this.$l.groundBehind = baseLightPass
                ? pb.textureSampleLevel(ShaderHelper.getSceneColorTexture(this), this.screenUV, 0).rgb
                : pb.vec3(0);
              // One crossfade between complete covers. Attenuating the mobile
              // foam before overlaying ground foam applies this weight twice
              // and exposes sand in the middle even if both covers are white.
              this.$l.groundColor = pb.add(
                pb.mul(this.groundBehind, pb.sub(1, this.groundFoamOpacity)),
                this.groundFoamRadiance
              );
              this.finalColor = pb.mix(this.finalColor, this.groundColor, this.groundFoamWeight);
            });
          }
        });
        switch (debugOutput) {
          case 'normal':
            this.$if(pb.lessThan(this.diffuseNormal.y, 0.01), function () {
              this.$return(pb.vec3(1, 0, 0));
            }).$else(function () {
              this.$return(pb.add(pb.mul(this.diffuseNormal, 0.5), pb.vec3(0.5)));
            });
            break;
          case 'foam':
            this.$return(pb.vec3(pb.mix(this.foam, this.groundFoamOpacity, this.groundFoamWeight)));
            break;
          case 'swashFoamCuts':
            this.$return(pb.vec3(this.foam, this.groundFoamOpacity, this.groundFoamWeight));
            break;
          case 'waterDepth':
            this.$return(
              pb.vec3(pb.mul(pb.max(that.depthUnderSurface(this, this.worldPos, this.wPos.xyz), 0), 0.1))
            );
            break;
          case 'fresnel':
            this.$return(pb.vec3(this.fresnelTerm));
            break;
          case 'reflection':
            this.$return(this.reflectance);
            break;
          case 'refraction':
            this.$return(this.refractionRaw);
            break;
          case 'absorption':
            this.$return(this.absorption);
            break;
          case 'scattering':
            this.$return(this.sss);
            break;
          case 'sunScattering':
            this.$return(this.dbgSunScatter);
            break;
          case 'subsurface':
            this.$return(this.dbgSubsurface);
            break;
          case 'subsurfaceThickness':
            this.$return(pb.vec3(this.sssThickness));
            break;
          case 'shadow':
            this.$return(this.dbgShadow);
            break;
          case 'specular':
            this.$return(this.dbgSpecular);
            break;
          case 'depth':
            this.$return(pb.vec3(pb.mul(this.depth, 0.1)));
            break;
          default:
            this.$return(this.finalColor);
        }
      }
    );
    return scope.waterShading(
      worldPos,
      worldNormal,
      foamFactor,
      crestHeight,
      restXZ,
      restXZGrad,
      foamFlow,
      coverage,
      sheetThickness,
      wallFoam,
      scenePos,
      groundFoamDensity,
      groundGrad,
      groundNormal,
      groundFoamWeight,
      roughness,
      ...(slopeVar ? [slopeVar] : [])
    );
  }
  /**
   * Whether the water shows the foam field's wall foam: only the shore waves lay it (see
   * ShoreWaveGenerator), so without them the layer is empty and is neither read nor shaded
   */
  private hasWallFoam() {
    return !!(this._shoreWaveGenerator && this._foamFieldGenerator);
  }
  applyUniforms(bindGroup: BindGroup, ctx: DrawContext, needUpdate: boolean, pass: number) {
    super.applyUniforms(bindGroup, ctx, needUpdate, pass);
    const waveGenerator = this._effectiveWaveGenerator;
    // Per bind group: the material owns one per pass/variant hash.
    const lastWritten = this._waveVersionByBindGroup.get(bindGroup) ?? -1;
    if (waveGenerator && lastWritten !== waveGenerator.version) {
      waveGenerator.applyWaterBindGroup(bindGroup);
      this._waveVersionByBindGroup.set(bindGroup, waveGenerator.version);
    }
    if (this.needFragmentColor(ctx)) {
      // Here, not with the material's values: the wind is the generator's,
      // and changes without the material knowing
      const wind = this._waveGenerator.get()?.wind;
      const windSpeed = wind ? Math.hypot(wind.x, wind.y) : 0;
      if (wind && windSpeed > 1e-6) {
        this._foamBubbleDrift.setXY(wind.x / windSpeed, wind.y / windSpeed);
      } else {
        this._foamBubbleDrift.set(FOAM_BUBBLE_DIRECTION);
      }
      this._foamBubbleDrift.scaleBy(FOAM_BUBBLE_DRIFT);
      bindGroup.setValue('foamBubbleDrift', this._foamBubbleDrift);
      bindGroup.setValue('waterClock', this._waveClock);
      // Here too: both follow the frame, not the material. The exposure adapts every frame under
      // auto exposure, and the eye crosses the surface as the camera moves; held from the last
      // material change, the mirrored sky kept the exposure of whatever frame that was
      bindGroup.setValue(
        'skyReflectScale',
        ctx.scene.lightingMode === 'physical' ? ShaderHelper.getPreExposure(ctx) / PHYSICAL_BAKE_EXPOSURE : 1
      );
      const eyeUnder = ctx.underwater;
      bindGroup.setValue('eyeSide', eyeUnder ? (eyeUnder.material === this ? -1 : 0) : 1);
    }
  }
  applyUniformValues(bindGroup: BindGroup, ctx: DrawContext, pass: number) {
    super.applyUniformValues(bindGroup, ctx, pass);
    if (this.surfaceMode === 'mesh') {
      bindGroup.setValue('surfaceParams', this._surfaceParams);
    } else {
      bindGroup.setValue('clipmapGridInfo', this._clipmapGridInfo);
      if (this.infinite) {
        bindGroup.setValue('skirtDistance', this._skirtDistance);
      }
    }
    if (this.clippedToRegion) {
      bindGroup.setValue('region', this._region);
    }
    if (this.needFragmentColor(ctx)) {
      bindGroup.setValue('refractionScale', this._refractionScale);
      if (this.refractionMode === 'offset') {
        bindGroup.setValue('cheapRefractionDepth', this._cheapRefractionDepth);
      }
      bindGroup.setValue('reflectionStrength', this._reflectionStrength);
      const wind = this._waveGenerator.get()?.wind;
      const windSpeed = wind ? Math.hypot(wind.x, wind.y) : 0;
      this._unresolvedSlope.setXYZW(
        windSpeed > 0 ? wind!.x / windSpeed : 1,
        windSpeed > 0 ? wind!.y / windSpeed : 0,
        COX_MUNK_UPWIND * windSpeed,
        COX_MUNK_CROSSWIND_BASE + COX_MUNK_CROSSWIND * windSpeed
      );
      bindGroup.setValue('unresolvedSlope', this._unresolvedSlope);
      bindGroup.setValue('ssrParams', this._ssrParams);
      this._subsurfaceParams.setXYZW(this._subsurfaceIntensity, this._subsurfaceCrestHeight, 0, 0);
      bindGroup.setValue('subsurfaceParams', this._subsurfaceParams);
      bindGroup.setValue('subsurfaceTint', this._subsurfaceTint);
      this._foamParams.setXYZW(
        this._foamAmount,
        this._foamFalloff,
        this._shoreWaves.height > 0 ? this._shoreWaves.wallFoamStrength! : 0,
        0
      );
      bindGroup.setValue('foamShadingParams', this._foamParams);
      bindGroup.setValue('foamColor', this._foamColor);
      this._foamLookParams.setXYZW(
        this._foamFeather,
        this._foamNormalStrength,
        this._foamBubbleCoverage,
        this._foamBubbleDepth
      );
      bindGroup.setValue('foamLookParams', this._foamLookParams);
      bindGroup.setValue('foamBubbleColor', this._foamBubbleColor);
      bindGroup.setTexture(
        'foamTex',
        this.foamTexture ?? getDefaultFoamTexture(),
        fetchSampler('repeat_linear')
      );
      bindGroup.setValue('foamUVScale', 1 / this._foamTextureSize);
      bindGroup.setValue('edgeFadeWidth', this._edgeFadeWidth);
      bindGroup.setValue('mediumAlbedo', this._scatterAlbedo);
      bindGroup.setValue('mediumExtinction', this._extinction);
      bindGroup.setTexture('zLTCLut', getLTCLUT());
      this._sunScatterParams.setXYZW(this._sunScatteringIntensity, this._scatterAnisotropy, 0, 0);
      bindGroup.setValue('sunScatterParams', this._sunScatterParams);
      // Luminance-weighted scalar: one blur LOD serves all three channels.
      bindGroup.setValue(
        'refractBlurDensity',
        (0.2126 * this._scattering.x + 0.7152 * this._scattering.y + 0.0722 * this._scattering.z) *
          this._scatteringScale *
          REFRACT_BLUR_DENSITY *
          this._refractionBlur
      );
    }
    if (this.waveGenerator) {
      this.waveGenerator.applyWaterBindGroup(bindGroup);
    }
  }
  needUpdate() {
    return (
      !!this._waveGenerator.get()?.needUpdate() ||
      !!this._interaction.get() ||
      !!this._shoreWaveGenerator ||
      !!this._flowGenerator
    );
  }
  /**
   * Crest to trough height in metres of the waves rolling in to the shore and
   * running up the beach, 0 for none. See {@link ShoreWaveGenerator}. Needs
   * the scene signed distance field (WebGPU); without it the waves are off.
   */
  get shoreWaveHeight() {
    return this._shoreWaves.height;
  }
  set shoreWaveHeight(val: number) {
    val = Math.max(0, val);
    const wasOn = this._shoreWaves.height > 0;
    this._shoreWaves.height = val;
    if (wasOn !== val > 0) {
      this._rebuildEffectiveWaveGenerator();
    }
  }
  /** Distance in metres between shore wave crests at the outer edge of their zone; they bunch up towards the shore. */
  get shoreWaveLength() {
    return this._shoreWaves.wavelength;
  }
  set shoreWaveLength(val: number) {
    this._shoreWaves.wavelength = Math.max(0.5, val);
  }
  /** Seconds between successive shore waves. */
  get shoreWavePeriod() {
    return this._shoreWaves.period;
  }
  set shoreWavePeriod(val: number) {
    this._shoreWaves.period = Math.max(0.5, val);
  }
  /** How far out from the waterline the shore waves rise, in metres. */
  get shoreWaveZone() {
    return this._shoreWaves.zone;
  }
  set shoreWaveZone(val: number) {
    this._shoreWaves.zone = Math.max(1, val);
  }
  /** How sharp the shore wave crests become at the shore, 0 for a sine and towards 1 for a cusp. */
  get shoreWaveSharpness() {
    return this._shoreWaves.sharpness;
  }
  set shoreWaveSharpness(val: number) {
    this._shoreWaves.sharpness = Math.min(Math.max(val, 0), 0.95);
  }
  /** How far the shore wave crests lean towards the shore there, 0 for upright, 1 for a steep front face. */
  get shoreWaveLean() {
    return this._shoreWaves.lean;
  }
  set shoreWaveLean(val: number) {
    this._shoreWaves.lean = Math.min(Math.max(val, 0), 1);
  }
  /** How irregular the shore waves are, 0..1: 0 for parallel crests a fixed wavelength apart, higher for each wave with a period and a bend of its own. */
  get shoreWaveIrregularity() {
    return this._shoreWaves.irregularity!;
  }
  set shoreWaveIrregularity(val: number) {
    this._shoreWaves.irregularity = Math.min(Math.max(val, 0), 1);
  }
  /** How fast the foam fades, per second: lower leaves longer trails behind breaking waves. */
  get foamFadeRate() {
    return this._foamField.fadeRate;
  }
  set foamFadeRate(val: number) {
    this._foamField.fadeRate = val;
  }
  /** How much foam the open water's breaking crests leave behind to drift and fade; 0 keeps foam only while a crest breaks. */
  get foamTrailStrength() {
    return this._foamField.baseStrength;
  }
  set foamTrailStrength(val: number) {
    this._foamField.baseStrength = val;
  }
  /** Share of the wind speed the foam drifts at, about 0.03 in nature. */
  get foamDrift() {
    return this._foamField.drift;
  }
  set foamDrift(val: number) {
    this._foamField.drift = val;
  }
  /** Side in metres of the finest square of water around the view whose foam lingers, in the most detail; coarser squares reach eight times as far, beyond which foam shows only while crests break. */
  get foamFieldSize() {
    return this._foamField.size;
  }
  set foamFieldSize(val: number) {
    this._foamField.size = val;
  }
  /** How much foam the breaking shore waves make. */
  get shoreWaveFoamStrength() {
    return this._shoreWaves.waveFoamStrength!;
  }
  set shoreWaveFoamStrength(val: number) {
    this._shoreWaves.waveFoamStrength = Math.max(0, val);
  }
  /** How much of the shore waves makes foam, 0..1, higher for more. */
  get shoreWaveFoamCoverage() {
    return this._shoreWaves.waveFoamCoverage!;
  }
  set shoreWaveFoamCoverage(val: number) {
    this._shoreWaves.waveFoamCoverage = Math.min(Math.max(val, 0), 1);
  }
  /** Water shallower than this many metres makes foam. */
  get shoreWaveShallowFoamDepth() {
    return this._shoreWaves.shorelineFoamMaxDepth!;
  }
  set shoreWaveShallowFoamDepth(val: number) {
    this._shoreWaves.shorelineFoamMaxDepth = Math.max(0.01, val);
  }
  /** How much foam shallow water makes. */
  get shoreWaveShallowFoamStrength() {
    return this._shoreWaves.shorelineFoamStrength!;
  }
  set shoreWaveShallowFoamStrength(val: number) {
    this._shoreWaves.shorelineFoamStrength = Math.max(0, val);
  }
  /** How opaque the foam is that the water makes against walls, rocks and piers standing in it, 0..1; it always rings them whole. */
  get wallFoamStrength() {
    return this._shoreWaves.wallFoamStrength!;
  }
  set wallFoamStrength(val: number) {
    this._shoreWaves.wallFoamStrength = Math.min(Math.max(val, 0), 1);
    this.uniformChanged();
  }
  /** Speed in metres per second the water has to hit a wall at before it makes any foam there. */
  get wallFoamMinSpeed() {
    return this._shoreWaves.wallFoamMinSpeed!;
  }
  set wallFoamMinSpeed(val: number) {
    this._shoreWaves.wallFoamMinSpeed = Math.max(0, val);
  }
  /** Speed in metres per second at which water hitting a wall makes the most foam. */
  get wallFoamMaxSpeed() {
    return this._shoreWaves.wallFoamMaxSpeed!;
  }
  set wallFoamMaxSpeed(val: number) {
    this._shoreWaves.wallFoamMaxSpeed = Math.max(0.01, val);
  }
  /** Speed in metres per second the foam drifts out from walls, rocks and piers at: higher for a wider ring of foam around them. */
  get wallFoamDrift() {
    return this._shoreWaves.wallFoamDrift!;
  }
  set wallFoamDrift(val: number) {
    this._shoreWaves.wallFoamDrift = Math.max(0, val);
  }
  /**
   * Seconds the foam each breaking wave brings in lasts: higher for longer
   * white trails behind the crests and foam that stays on the swash all the
   * way up the beach, lower for brief flashes of white at the crests.
   */
  get surfFoamDuration() {
    return this._shoreWaves.surfFoamDuration!;
  }
  set surfFoamDuration(val: number) {
    this._shoreWaves.surfFoamDuration = Math.max(0.05, val);
  }
  /**
   * Water depth in metres at and below which foam stops drifting and stays
   * where it is: higher to leave foam lying over a wider band of the shallows
   * and the beach, lower to let it drift until the water is almost gone.
   */
  get foamSettleDepth() {
    return this._shoreWaves.foamSettleDepth!;
  }
  set foamSettleDepth(val: number) {
    this._shoreWaves.foamSettleDepth = Math.max(0, val);
  }
  /**
   * Water depth in metres at and beyond which foam drifts freely: higher to
   * slow the foam over a wider band of shallow water, lower to keep it moving
   * until close in.
   */
  get foamDriftDepth() {
    return this._shoreWaves.foamDriftDepth!;
  }
  set foamDriftDepth(val: number) {
    this._shoreWaves.foamDriftDepth = Math.max(0, val);
  }
  /**
   * How fast foam that has settled in shallow water and on the sand fades, as
   * a share of the foam's fade: lower to leave it lying on the beach longer
   * after the wave has drained, 1 to fade it as fast as foam on open water.
   */
  get settledFoamFade() {
    return this._shoreWaves.settledFoamFade!;
  }
  set settledFoamFade(val: number) {
    this._shoreWaves.settledFoamFade = Math.min(Math.max(val, 0.01), 1);
  }
  /**
   * Hands the shore waves this frame's waterline fields: the shore field in
   * levels, null when there is none, which turns them off; and the wall field,
   * null for no foam against walls. Called by the water every frame.
   * @internal
   */
  setShoreWaveFrame(
    shore: Nullable<Texture2DArray>,
    shoreRegions: readonly Vector4[],
    wall: Nullable<Texture2DArray>,
    wallRegion: Vector4,
    level: number
  ) {
    this._shoreWaveGenerator?.setFrame(shore, shoreRegions, wall, wallRegion, level, this._waveClock);
  }
  /**
   * Steps the foam field around the water the view looks at, once a frame
   * however many views there are. Called by the water after
   * {@link setShoreWaveFrame}, which its sources read.
   * @param focusX - World x the field is centred on.
   * @param focusZ - World z the field is centred on.
   * @param obstacles - The scene's signed distance field the flow finds obstacles in, null for none.
   * @internal
   */
  updateFoamField(focusX: number, focusZ: number, obstacles: Nullable<GlobalSDF> = null) {
    if (this._foamFrameId === this._frameId) {
      return;
    }
    this._foamFrameId = this._frameId;
    // The flow on the foam field's grid, which its step reads
    if (this._flowGenerator) {
      RenderGraphExecutor.profileScope('WaterFlowMap', () =>
        this._flowMap!.update(focusX, focusZ, this._foamField.size)
      );
    }
    if (!this._foamSource) {
      return;
    }
    if (this._flowFoamSource) {
      this._flowFoamSource.obstacleField = obstacles;
    }
    this._foamField.stepAround(
      focusX,
      focusZ,
      this._waveClock,
      this._waveGenerator.get()?.wind ?? null,
      this._foamSource
    );
  }
  update(frameId: number, elapsed: number) {
    this._frameId = frameId;
    this._waveClock = elapsed;
    this._flowGenerator?.setClock(elapsed);
    this._flowFoamSource?.setClock(elapsed);
    // The base generator and the field are stepped separately, each guarded by
    // its own per-frame mark, so a generator shared between two bodies of water
    // is still stepped once even when each body wraps it with its own field.
    const waveGenerator = this._waveGenerator.get();
    if (waveGenerator) {
      const updateFrameId = WaterMaterial._waveUpdateState.get(waveGenerator);
      if (updateFrameId !== frameId) {
        RenderGraphExecutor.profileScope('WaterWaves', () => waveGenerator.update(elapsed));
        WaterMaterial._waveUpdateState.set(waveGenerator, frameId);
      }
    }
    const interaction = this._interaction.get();
    if (interaction && this._interactiveWaveGenerator) {
      const updateFrameId = WaterMaterial._interactionUpdateState.get(interaction);
      if (updateFrameId !== frameId) {
        RenderGraphExecutor.profileScope('WaterInteraction', () => interaction.update(elapsed));
        WaterMaterial._interactionUpdateState.set(interaction, frameId);
      }
    }
  }
}
