import type { BindGroup, PBFunctionScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import type { Immutable, Nullable } from '@zephyr3d/base';
import { Vector3, Vector4 } from '@zephyr3d/base';
import type { MeshMaterial } from '../../meshmaterial';
import { applyMaterialMixins } from '../../meshmaterial';
import type { DrawContext, ShadowMapPass } from '../../../render';
import type { IMixinLight } from '../lit';
import { mixinLight } from '../lit';
import type { TextureMixinInstanceTypes } from '../texture';
import { mixinTextureProps } from '../texture';
import type { IMixinPBRSurface } from '../pbr/surface';
import { mixinPBRSurface } from '../pbr/surface';
import { lightPassageChanged } from '../../light_passage';
import { ShaderHelper } from '../../shader/helper';
import {
  LIGHT_TYPE_DIRECTIONAL,
  LIGHT_TYPE_POINT,
  MaterialVaryingFlags,
  RENDER_PASS_TYPE_LIGHT,
  RENDER_PASS_TYPE_SHADOWMAP
} from '../../../values';
import { defineLTCRectLightFunctions } from '../../../shaders/ltc_rect';
import {
  openPBRCoatConstants,
  openPBRCoatDarkening,
  openPBRCoatTransmittance,
  openPBRDielectricF90,
  openPBREnergyCompensation,
  openPBRFresnelDielectric,
  openPBRFresnelMetal,
  openPBRFuzzLobe,
  openPBRFuzzMatrix,
  openPBRFuzzMeanAlbedo,
  openPBRFuzzShape,
  openPBRMeanVoH,
  openPBRMetalEdge,
  openPBRMetalIor,
  openPBRModulateIor,
  openPBRRoughDiffuse,
  openPBRRoughDiffuseSetup,
  openPBRThinFilm
} from '../../../shaders/openpbr_bsdf';
import {
  openPBRDispersedIor,
  openPBRRefractedPath,
  openPBRScatteredLight,
  openPBRScattering,
  openPBRSceneBehind,
  openPBRSheetReflection,
  openPBRSheetTransmission,
  openPBRTransmissionAlpha
} from '../../../shaders/openpbr_transmission';

/** Smallest roughness the highlight of a light is drawn with: a sharper one would not be seen */
const MIN_LIGHT_ROUGHNESS = 0.045;
/** Largest share of the light a coat is taken to send back to the base, so that a white base stays white */
const MAX_INTERNAL_REFLECTION = 0.999;
/** Smallest roughness fuzz is drawn with: a smoother one would not be seen but at the very outline */
const MIN_FUZZ_ROUGHNESS = 0.01;
/** Largest roughness whose blur the levels every scene colour has are enough for */
const MAX_SHALLOW_ROUGHNESS = 0.2;
/** Share of the light that has to pass a surface for it to be out of the way of that light */
const MIN_LIGHT_PASSAGE = 0.5;

/**
 * Interface for OpenPBR lighting model mixin
 *
 * @public
 */
export type IMixinOpenPBR = {
  /** Scale of the base colour, from 0 to 1 */
  baseWeight: number;
  /** 0 for a dielectric such as plastic, wood or stone, 1 for a metal */
  baseMetalness: number;
  /** Roughness of the diffuse reflection: 0 for paper, 1 for clay, plaster or dust */
  baseDiffuseRoughness: number;
  /** Strength of the highlight, 0 for none */
  specularWeight: number;
  /** Colour of the edge of a metal, tint of the highlight of a dielectric */
  specularColor: Vector3;
  /** Roughness of the highlight, 0 for a mirror */
  specularRoughness: number;
  /** Index of refraction, which sets how much a dielectric reflects. Not used by metals. */
  specularIor: number;
  /** How much of the surface a coat of clear varnish covers, 0 for no coat */
  coatWeight: number;
  /** Colour the coat gives to what lies below it, which deepens towards the edges */
  coatColor: Vector3;
  /** Roughness of the coat, which blurs the highlight of the surface below it too */
  coatRoughness: number;
  /** Index of refraction of the coat, from 1 to 3 */
  coatIor: number;
  /** How much the coat darkens and saturates the surface below it: 1 as in reality, 0 not at all */
  coatDarkening: number;
  /** Strength of the normal map of the coat */
  coatNormalScale: number;
  /** How far highlights are drawn out along one direction, as on brushed metal, 0 for not at all */
  specularRoughnessAnisotropy: number;
  /** Direction highlights are drawn out along, in degrees from the tangent of the surface */
  anisotropyDirection: number;
  /** How much of the surface has a film so thin that it shines in the colours of a soap bubble */
  thinFilmWeight: number;
  /** Thickness of the film in micrometers, which its colours depend on */
  thinFilmThickness: number;
  /** Index of refraction of the film, from 1 to 3. The further from that below it the stronger the colours. */
  thinFilmIor: number;
  /** How much of the surface is covered with fuzz, such as velvet or dust, 0 for none */
  fuzzWeight: number;
  /** Colour of the fuzz. What lies below it keeps its own. */
  fuzzColor: Vector3;
  /** 0 for fine fibres that only light up the outline, 1 for dust that covers everything evenly */
  fuzzRoughness: number;
  /** How much of the light passes into the surface like into glass or a liquid, 0 for an opaque one */
  transmissionWeight: number;
  /** Colour of the light that has passed the distance {@link IMixinOpenPBR.transmissionDepth} */
  transmissionColor: Vector3;
  /**
   * Distance in world units after which light has the colour {@link IMixinOpenPBR.transmissionColor}.
   * 0 for the same colour at any thickness.
   */
  transmissionDepth: number;
  /**
   * How cloudy the inside is and the colour it scatters the light in, black for clear: what is behind
   * fades, and the body takes on a colour of its own from the light that falls on it from all sides,
   * like milk, honey or opal glass. In units of one over {@link IMixinOpenPBR.transmissionDepth}, which
   * has to be set, as has {@link IMixinOpenPBR.geometryThickness}.
   */
  transmissionScatter: Vector3;
  /**
   * Where the light goes that is scattered, from -1 to 1: above 0 mostly on, so that the body is brighter
   * with a light behind it, below 0 mostly back to where it came from
   */
  transmissionScatterAnisotropy: number;
  /** How far light is split into its colours, as by a prism: 0 for not at all, 1 for the Abbe number */
  transmissionDispersionScale: number;
  /** Abbe number of the body: 20 for heavy flint glass, 55 for water and diamond, 64 for window glass */
  transmissionDispersionAbbeNumber: number;
  /**
   * How thick the body behind the surface is, in units of the mesh: the diameter of a ball. Sets how
   * far the scene behind is displaced and how much of the light is absorbed.
   */
  geometryThickness: number;
  /**
   * Whether the surface is a sheet with nothing behind it, like a window pane, a light bulb or a soap
   * bubble, instead of the outside of a solid body. It is seen from both sides, and light that passes it
   * goes straight on and takes on {@link IMixinOpenPBR.transmissionColor}:
   * {@link IMixinOpenPBR.geometryThickness}, {@link IMixinOpenPBR.transmissionDepth}, the scattering and
   * the dispersion are not used.
   */
  geometryThinWalled: boolean;
  PBRLight(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    normal: PBShaderExp,
    viewVec: PBShaderExp,
    albedo: PBShaderExp,
    TBN: PBShaderExp,
    outRoughness?: PBShaderExp,
    outNormal?: PBShaderExp
  ): PBShaderExp;
  calculateCaptureColor(scope: PBInsideFunctionScope, albedo: PBShaderExp): PBShaderExp;
  captureSurface(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    normal: PBShaderExp,
    albedo: PBShaderExp,
    TBN: PBShaderExp
  ): void;
} & TextureMixinInstanceTypes<
  [
    'metalnessRoughness',
    'specularColor',
    'anisotropy',
    'thinFilm',
    'coat',
    'coatNormal',
    'fuzz',
    'transmission',
    'transmissionColor'
  ]
> &
  IMixinPBRSurface &
  IMixinLight;

/**
 * Lighting model of the OpenPBR Surface specification: a metal and a dielectric base mixed by the
 * metalness, the dielectric one a glossy coating over a diffuse body, an iridescent film on both, a
 * clear or coloured coat over them, and fuzz on top of everything.
 *
 * Whatever part of the light a lobe reflects is taken from the one below it. Both come from the
 * same albedo, calculated once for each pixel, so a white surface in a white environment can not
 * be told from it at any roughness.
 *
 * @param BaseCls - Class to mix in
 * @returns Mixed class
 *
 * @public
 */
export function mixinOpenPBR<T extends typeof MeshMaterial>(BaseCls: T) {
  if ((BaseCls as any).openPBRMixed) {
    return BaseCls as T & { new (...args: any[]): IMixinOpenPBR };
  }
  const S = applyMaterialMixins(
    BaseCls,
    mixinPBRSurface,
    mixinLight,
    mixinTextureProps('metalnessRoughness'),
    mixinTextureProps('specularColor'),
    mixinTextureProps('anisotropy'),
    mixinTextureProps('thinFilm'),
    mixinTextureProps('coat'),
    mixinTextureProps('coatNormal'),
    mixinTextureProps('fuzz'),
    mixinTextureProps('transmission'),
    mixinTextureProps('transmissionColor')
  );
  let FEATURE_DIFFUSE_ROUGHNESS = 0;
  let FEATURE_ANISOTROPY = 0;
  let FEATURE_THIN_FILM = 0;
  let FEATURE_COAT = 0;
  let FEATURE_COAT_COLOR = 0;
  let FEATURE_FUZZ = 0;
  let FEATURE_TRANSMISSION = 0;
  let FEATURE_THIN_WALLED = 0;
  let FEATURE_SCATTER = 0;
  let FEATURE_DISPERSION = 0;

  const BASE_METALNESS_UNIFORM = S.defineInstanceUniform('baseMetalness', 'float', 'BaseMetalness');
  const SPECULAR_ROUGHNESS_UNIFORM = S.defineInstanceUniform(
    'specularRoughness',
    'float',
    'SpecularRoughness'
  );

  const cls = class extends S {
    static readonly openPBRMixed = true;
    private _baseMetalness: number;
    private _specularRoughness: number;
    private readonly _specularColor: Vector3;
    /** Base weight, diffuse roughness, specular weight and index of refraction */
    private readonly _baseParams: Vector4;
    private _coatWeight: number;
    private readonly _coatColor: Vector3;
    private _coatRoughness: number;
    private _coatIor: number;
    private _coatDarkening: number;
    private _coatNormalScale: number;
    /** Weight, roughness, index of refraction and darkening of the coat */
    private readonly _coatParams: Vector4;
    /** See openPBRCoatConstants */
    private readonly _coatConstants: Vector4;
    /** Binary logarithm of the transmittance of the coat at normal incidence */
    private readonly _coatLogTransmittance: Vector3;
    private _specularRoughnessAnisotropy: number;
    private _anisotropyDirection: number;
    /** Strength of the anisotropy, cosine and sine of its direction */
    private readonly _anisotropyParams: Vector3;
    /** Weight, thickness and index of refraction of the film */
    private readonly _thinFilmParams: Vector3;
    private _fuzzWeight: number;
    private readonly _fuzzColor: Vector3;
    private _fuzzRoughness: number;
    /** Colour and roughness of the fuzz */
    private readonly _fuzzParams: Vector4;
    private _transmissionWeight: number;
    private readonly _transmissionColor: Vector3;
    private _transmissionDepth: number;
    private readonly _transmissionScatter: Vector3;
    private _transmissionScatterAnisotropy: number;
    private _transmissionDispersionScale: number;
    private _transmissionDispersionAbbeNumber: number;
    private _geometryThickness: number;
    /** See calculateTransmission */
    private readonly _transmissionParams: Vector4;
    /** Colour and anisotropy of the scattering */
    private readonly _scatterParams: Vector4;
    /** What letsLightThrough returned last */
    private _passesLight: boolean;
    constructor() {
      super();
      this.albedoColor = new Vector4(0.8, 0.8, 0.8, 1);
      this._baseMetalness = 0;
      this._specularRoughness = 0.3;
      this._specularColor = new Vector3(1, 1, 1);
      this._baseParams = new Vector4(1, 0, 1, 1.5);
      this._coatWeight = 0;
      this._coatColor = new Vector3(1, 1, 1);
      this._coatRoughness = 0;
      this._coatIor = 1.6;
      this._coatDarkening = 1;
      this._coatNormalScale = 1;
      this._coatParams = new Vector4();
      this._coatConstants = new Vector4();
      this._coatLogTransmittance = new Vector3();
      this._specularRoughnessAnisotropy = 0;
      this._anisotropyDirection = 0;
      this._anisotropyParams = new Vector3();
      this._thinFilmParams = new Vector3(0, 0.5, 1.4);
      this._fuzzWeight = 0;
      this._fuzzColor = new Vector3(1, 1, 1);
      this._fuzzRoughness = 0.5;
      this._fuzzParams = new Vector4();
      this._transmissionWeight = 0;
      this._transmissionColor = new Vector3(1, 1, 1);
      this._transmissionDepth = 0;
      this._transmissionScatter = new Vector3(0, 0, 0);
      this._transmissionScatterAnisotropy = 0;
      this._transmissionDispersionScale = 0;
      this._transmissionDispersionAbbeNumber = 20;
      this._geometryThickness = 0;
      this._transmissionParams = new Vector4();
      this._scatterParams = new Vector4();
      this._passesLight = false;
      this.useFeature(FEATURE_DIFFUSE_ROUGHNESS, false);
      this.useFeature(FEATURE_ANISOTROPY, false);
      this.useFeature(FEATURE_THIN_FILM, false);
      this.useFeature(FEATURE_COAT, false);
      this.useFeature(FEATURE_COAT_COLOR, false);
      this.useFeature(FEATURE_FUZZ, false);
      this.useFeature(FEATURE_TRANSMISSION, false);
      this.useFeature(FEATURE_THIN_WALLED, false);
      this.useFeature(FEATURE_SCATTER, false);
      this.useFeature(FEATURE_DISPERSION, false);
    }
    copyFrom(other: this) {
      super.copyFrom(other);
      this.baseWeight = other.baseWeight;
      this.baseMetalness = other.baseMetalness;
      this.baseDiffuseRoughness = other.baseDiffuseRoughness;
      this.specularWeight = other.specularWeight;
      this.specularColor = other.specularColor;
      this.specularRoughness = other.specularRoughness;
      this.specularIor = other.specularIor;
      this.coatWeight = other.coatWeight;
      this.coatColor = other.coatColor;
      this.coatRoughness = other.coatRoughness;
      this.coatIor = other.coatIor;
      this.coatDarkening = other.coatDarkening;
      this.coatNormalScale = other.coatNormalScale;
      this.specularRoughnessAnisotropy = other.specularRoughnessAnisotropy;
      this.anisotropyDirection = other.anisotropyDirection;
      this.thinFilmWeight = other.thinFilmWeight;
      this.thinFilmThickness = other.thinFilmThickness;
      this.thinFilmIor = other.thinFilmIor;
      this.fuzzWeight = other.fuzzWeight;
      this.fuzzColor = other.fuzzColor;
      this.fuzzRoughness = other.fuzzRoughness;
      this.transmissionWeight = other.transmissionWeight;
      this.transmissionColor = other.transmissionColor;
      this.transmissionDepth = other.transmissionDepth;
      this.transmissionScatter = other.transmissionScatter;
      this.transmissionScatterAnisotropy = other.transmissionScatterAnisotropy;
      this.transmissionDispersionScale = other.transmissionDispersionScale;
      this.transmissionDispersionAbbeNumber = other.transmissionDispersionAbbeNumber;
      this.geometryThickness = other.geometryThickness;
      this.geometryThinWalled = other.geometryThinWalled;
    }
    get baseWeight() {
      return this._baseParams.x;
    }
    set baseWeight(val: number) {
      if (val !== this._baseParams.x) {
        this._baseParams.x = val;
        this.uniformChanged();
      }
    }
    get baseMetalness() {
      return this._baseMetalness;
    }
    set baseMetalness(val: number) {
      if (val !== this._baseMetalness) {
        this._baseMetalness = val;
        this.uniformChanged();
      }
    }
    get baseDiffuseRoughness() {
      return this._baseParams.y;
    }
    set baseDiffuseRoughness(val: number) {
      if (val !== this._baseParams.y) {
        this._baseParams.y = val;
        this.useFeature(FEATURE_DIFFUSE_ROUGHNESS, val > 0);
        this.uniformChanged();
      }
    }
    get specularWeight() {
      return this._baseParams.z;
    }
    set specularWeight(val: number) {
      if (val !== this._baseParams.z) {
        this._baseParams.z = val;
        this.uniformChanged();
      }
    }
    get specularColor(): Immutable<Vector3> {
      return this._specularColor;
    }
    set specularColor(val: Immutable<Vector3>) {
      if (!val.equalsTo(this._specularColor)) {
        this._specularColor.set(val);
        this.uniformChanged();
      }
    }
    get specularRoughness() {
      return this._specularRoughness;
    }
    set specularRoughness(val: number) {
      if (val !== this._specularRoughness) {
        this._specularRoughness = val;
        this.uniformChanged();
      }
    }
    get specularIor() {
      return this._baseParams.w;
    }
    set specularIor(val: number) {
      if (val !== this._baseParams.w) {
        this._baseParams.w = val;
        this.uniformChanged();
      }
    }
    get coatWeight() {
      return this._coatWeight;
    }
    set coatWeight(val: number) {
      if (val !== this._coatWeight) {
        this._coatWeight = val;
        this.useFeature(FEATURE_COAT, val > 0);
        this.uniformChanged();
      }
    }
    get coatColor(): Immutable<Vector3> {
      return this._coatColor;
    }
    set coatColor(val: Immutable<Vector3>) {
      if (!val.equalsTo(this._coatColor)) {
        this._coatColor.set(val);
        this.useFeature(FEATURE_COAT_COLOR, val.x !== 1 || val.y !== 1 || val.z !== 1);
        this.uniformChanged();
      }
    }
    get coatRoughness() {
      return this._coatRoughness;
    }
    set coatRoughness(val: number) {
      if (val !== this._coatRoughness) {
        this._coatRoughness = val;
        this.uniformChanged();
      }
    }
    get coatIor() {
      return this._coatIor;
    }
    set coatIor(val: number) {
      if (val !== this._coatIor) {
        this._coatIor = val;
        this.uniformChanged();
      }
    }
    get coatDarkening() {
      return this._coatDarkening;
    }
    set coatDarkening(val: number) {
      if (val !== this._coatDarkening) {
        this._coatDarkening = val;
        this.uniformChanged();
      }
    }
    get coatNormalScale() {
      return this._coatNormalScale;
    }
    set coatNormalScale(val: number) {
      if (val !== this._coatNormalScale) {
        this._coatNormalScale = val;
        this.uniformChanged();
      }
    }
    get specularRoughnessAnisotropy() {
      return this._specularRoughnessAnisotropy;
    }
    set specularRoughnessAnisotropy(val: number) {
      if (val !== this._specularRoughnessAnisotropy) {
        this._specularRoughnessAnisotropy = val;
        this.useFeature(FEATURE_ANISOTROPY, val > 0);
        this.uniformChanged();
      }
    }
    get anisotropyDirection() {
      return this._anisotropyDirection;
    }
    set anisotropyDirection(val: number) {
      if (val !== this._anisotropyDirection) {
        this._anisotropyDirection = val;
        this.uniformChanged();
      }
    }
    get thinFilmWeight() {
      return this._thinFilmParams.x;
    }
    set thinFilmWeight(val: number) {
      if (val !== this._thinFilmParams.x) {
        this._thinFilmParams.x = val;
        this.useFeature(FEATURE_THIN_FILM, val > 0);
        this.uniformChanged();
      }
    }
    get thinFilmThickness() {
      return this._thinFilmParams.y;
    }
    set thinFilmThickness(val: number) {
      if (val !== this._thinFilmParams.y) {
        this._thinFilmParams.y = val;
        this.uniformChanged();
      }
    }
    get thinFilmIor() {
      return this._thinFilmParams.z;
    }
    set thinFilmIor(val: number) {
      if (val !== this._thinFilmParams.z) {
        this._thinFilmParams.z = val;
        this.uniformChanged();
      }
    }
    get fuzzWeight() {
      return this._fuzzWeight;
    }
    set fuzzWeight(val: number) {
      if (val !== this._fuzzWeight) {
        this._fuzzWeight = val;
        this.useFeature(FEATURE_FUZZ, val > 0);
        this.uniformChanged();
      }
    }
    get fuzzColor(): Immutable<Vector3> {
      return this._fuzzColor;
    }
    set fuzzColor(val: Immutable<Vector3>) {
      if (!val.equalsTo(this._fuzzColor)) {
        this._fuzzColor.set(val);
        this.uniformChanged();
      }
    }
    get fuzzRoughness() {
      return this._fuzzRoughness;
    }
    set fuzzRoughness(val: number) {
      if (val !== this._fuzzRoughness) {
        this._fuzzRoughness = val;
        this.uniformChanged();
      }
    }
    get transmissionWeight() {
      return this._transmissionWeight;
    }
    set transmissionWeight(val: number) {
      if (val !== this._transmissionWeight) {
        this._transmissionWeight = val;
        this.useFeature(FEATURE_TRANSMISSION, val > 0);
        this.uniformChanged();
      }
    }
    get transmissionColor(): Immutable<Vector3> {
      return this._transmissionColor;
    }
    set transmissionColor(val: Immutable<Vector3>) {
      if (!val.equalsTo(this._transmissionColor)) {
        this._transmissionColor.set(val);
        this.uniformChanged();
      }
    }
    get transmissionDepth() {
      return this._transmissionDepth;
    }
    set transmissionDepth(val: number) {
      if (val !== this._transmissionDepth) {
        this._transmissionDepth = val;
        this.updateScatterFeature();
        this.uniformChanged();
      }
    }
    get transmissionScatter(): Immutable<Vector3> {
      return this._transmissionScatter;
    }
    set transmissionScatter(val: Immutable<Vector3>) {
      if (!val.equalsTo(this._transmissionScatter)) {
        this._transmissionScatter.set(val);
        this.updateScatterFeature();
        this.uniformChanged();
      }
    }
    get transmissionScatterAnisotropy() {
      return this._transmissionScatterAnisotropy;
    }
    set transmissionScatterAnisotropy(val: number) {
      if (val !== this._transmissionScatterAnisotropy) {
        this._transmissionScatterAnisotropy = val;
        this.uniformChanged();
      }
    }
    get transmissionDispersionScale() {
      return this._transmissionDispersionScale;
    }
    set transmissionDispersionScale(val: number) {
      if (val !== this._transmissionDispersionScale) {
        this._transmissionDispersionScale = val;
        this.useFeature(FEATURE_DISPERSION, val > 0);
        this.uniformChanged();
      }
    }
    get transmissionDispersionAbbeNumber() {
      return this._transmissionDispersionAbbeNumber;
    }
    set transmissionDispersionAbbeNumber(val: number) {
      if (val !== this._transmissionDispersionAbbeNumber) {
        this._transmissionDispersionAbbeNumber = val;
        this.uniformChanged();
      }
    }
    /** The scattering is given for the distance the colour is, so there is none without it */
    private updateScatterFeature() {
      const { x, y, z } = this._transmissionScatter;
      this.useFeature(FEATURE_SCATTER, this._transmissionDepth > 0 && Math.max(x, y, z) > 0);
    }
    /** Whether the inside of the body is cloudy */
    private scattersInside() {
      return (
        this.featureUsed<boolean>(FEATURE_TRANSMISSION) &&
        this.featureUsed<boolean>(FEATURE_SCATTER) &&
        !this.geometryThinWalled
      );
    }
    /** Whether the body bends light of each colour differently */
    private disperses() {
      return (
        this.featureUsed<boolean>(FEATURE_TRANSMISSION) &&
        this.featureUsed<boolean>(FEATURE_DISPERSION) &&
        !this.geometryThinWalled
      );
    }
    get geometryThickness() {
      return this._geometryThickness;
    }
    set geometryThickness(val: number) {
      if (val !== this._geometryThickness) {
        this._geometryThickness = val;
        this.uniformChanged();
      }
    }
    get geometryThinWalled() {
      return !!this.featureUsed<boolean>(FEATURE_THIN_WALLED);
    }
    set geometryThinWalled(val: boolean) {
      this.useFeature(FEATURE_THIN_WALLED, !!val);
    }
    /** A sheet has no inside that could hide the other side of it */
    getDrawnCullMode() {
      return this.geometryThinWalled ? 'none' : super.getDrawnCullMode();
    }
    /** Where a texture sets how much passes, such as on a wall with its windows, it is taken for a wall */
    letsLightThrough() {
      return (
        this._transmissionWeight * (1 - this._baseMetalness) >= MIN_LIGHT_PASSAGE &&
        !this.hasTransmissionTexture()
      );
    }
    optionChanged(changeHash: boolean, appearance = true) {
      super.optionChanged(changeHash, appearance);
      const passesLight = this.letsLightThrough();
      if (passesLight !== !!this._passesLight) {
        this._passesLight = passesLight;
        lightPassageChanged();
      }
    }
    castsPartialShadow(ctx?: DrawContext) {
      const drawContext = ctx ?? this.drawContext;
      const renderPass = drawContext?.renderPass;
      return (
        (renderPass?.type === RENDER_PASS_TYPE_SHADOWMAP &&
          this.featureUsed<boolean>(FEATURE_TRANSMISSION) &&
          !!drawContext
            .shadowMapInfo!.get((renderPass as ShadowMapPass).light!)!
            .impl!.supportsPartialCasters()) ||
        super.castsPartialShadow(ctx)
      );
    }
    castsShadowAsBody() {
      return !this.geometryThinWalled;
    }
    /** The scene behind is drawn by the surface itself, out of a copy of what was drawn before it */
    needSceneColor() {
      return this.featureUsed<boolean>(FEATURE_TRANSMISSION) || super.needSceneColor();
    }
    distortsSceneColor() {
      return this.featureUsed<boolean>(FEATURE_TRANSMISSION) || super.distortsSceneColor();
    }
    /** No further than the thickness of the body, and straight behind a sheet */
    getSceneColorReach() {
      return super.distortsSceneColor()
        ? super.getSceneColorReach()
        : this.geometryThinWalled
          ? 0
          : Math.max(this._geometryThickness, 0);
    }
    /** How far away the scene behind is sets how much it is blurred */
    needSceneDepth() {
      return this.featureUsed<boolean>(FEATURE_TRANSMISSION) || super.needSceneDepth();
    }
    needSceneColorMips() {
      return (
        (this.featureUsed<boolean>(FEATURE_TRANSMISSION) &&
          (this.specularRoughness > MAX_SHALLOW_ROUGHNESS ||
            (this._coatWeight > 0 && this._coatRoughness > MAX_SHALLOW_ROUGHNESS))) ||
        super.needSceneColorMips()
      );
    }
    getTangentTexCoord(scope: PBInsideFunctionScope) {
      return (super.getTangentTexCoord(scope) ??
        (this.hasCoatNormalTexture() ? this.getCoatNormalTexCoord(scope) : null) ??
        (this.hasAnisotropyTexture() ? this.getAnisotropyTexCoord(scope) : null)) as Nullable<PBShaderExp>;
    }
    /** The textures of what is not there take no texture unit */
    isMaterialTextureEnabled(name: string) {
      return (
        ((name !== 'coat' && name !== 'coatNormal') || this.featureUsed<boolean>(FEATURE_COAT)) &&
        (name !== 'fuzz' || this.featureUsed<boolean>(FEATURE_FUZZ)) &&
        (name !== 'anisotropy' || this.featureUsed<boolean>(FEATURE_ANISOTROPY)) &&
        (name !== 'thinFilm' || this.featureUsed<boolean>(FEATURE_THIN_FILM)) &&
        ((name !== 'transmission' && name !== 'transmissionColor') ||
          this.featureUsed<boolean>(FEATURE_TRANSMISSION)) &&
        super.isMaterialTextureEnabled(name)
      );
    }
    /** The albedo of the highlight weights the light of every light and what lies below it */
    usesGGXLUT(ctx: DrawContext) {
      return ctx.renderPass?.type === RENDER_PASS_TYPE_LIGHT;
    }
    vertexShader(scope: PBFunctionScope) {
      super.vertexShader(scope);
      if (this.needFragmentColorInput() && this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING) {
        scope.$outputs.zBaseMetalness = this.getInstancedUniform(scope, BASE_METALNESS_UNIFORM);
        scope.$outputs.zSpecularRoughness = this.getInstancedUniform(scope, SPECULAR_ROUGHNESS_UNIFORM);
      }
      if (
        this.featureUsed<boolean>(FEATURE_TRANSMISSION) &&
        !this.geometryThinWalled &&
        (this.drawContext.renderPass!.type === RENDER_PASS_TYPE_LIGHT || this.castsPartialShadow())
      ) {
        const pb = scope.$builder;
        scope.$l.thicknessSpace = ShaderHelper.getWorldMatrix(scope);
        scope.$outputs.zThicknessScale = pb.pow(
          pb.abs(
            pb.dot(
              scope.thicknessSpace[0].xyz,
              pb.cross(scope.thicknessSpace[1].xyz, scope.thicknessSpace[2].xyz)
            )
          ),
          1 / 3
        );
      }
    }
    fragmentShader(scope: PBFunctionScope) {
      super.fragmentShader(scope);
      if (this.needFragmentColorInput()) {
        const pb = scope.$builder;
        if (!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING)) {
          scope.zBaseMetalness = pb.float().uniform(2);
          scope.zSpecularRoughness = pb.float().uniform(2);
        }
        scope.zBaseParams = pb.vec4().uniform(2);
        scope.zSpecularColor = pb.vec3().uniform(2);
        if (this.featureUsed<boolean>(FEATURE_ANISOTROPY)) {
          scope.zAnisotropy = pb.vec3().uniform(2);
        }
        if (this.featureUsed<boolean>(FEATURE_THIN_FILM)) {
          scope.zThinFilm = pb.vec3().uniform(2);
        }
        if (this.featureUsed<boolean>(FEATURE_COAT)) {
          scope.zCoatParams = pb.vec4().uniform(2);
          scope.zCoatConstants = pb.vec4().uniform(2);
          if (this.featureUsed<boolean>(FEATURE_COAT_COLOR)) {
            scope.zCoatLogTransmittance = pb.vec3().uniform(2);
          }
          if (this.hasCoatNormalTexture()) {
            scope.zCoatNormalScale = pb.float().uniform(2);
          }
        }
        if (this.featureUsed<boolean>(FEATURE_FUZZ)) {
          scope.zFuzzParams = pb.vec4().uniform(2);
          scope.zFuzzWeight = pb.float().uniform(2);
        }
        if (this.featureUsed<boolean>(FEATURE_TRANSMISSION)) {
          scope.zTransmissionParams = pb.vec4().uniform(2);
          scope.zTransmissionColor = pb.vec3().uniform(2);
          if (this.scattersInside()) {
            scope.zTransmissionScatter = pb.vec4().uniform(2);
          }
          if (this.disperses()) {
            scope.zDispersion = pb.float().uniform(2);
          }
        }
      }
    }
    applyUniformValues(bindGroup: BindGroup, ctx: DrawContext, pass: number) {
      super.applyUniformValues(bindGroup, ctx, pass);
      if (this.needFragmentColorInput(ctx)) {
        if (!(ctx.materialFlags & MaterialVaryingFlags.INSTANCING)) {
          bindGroup.setValue('zBaseMetalness', this._baseMetalness);
          bindGroup.setValue('zSpecularRoughness', this._specularRoughness);
        }
        bindGroup.setValue('zBaseParams', this._baseParams);
        bindGroup.setValue('zSpecularColor', this._specularColor);
        if (this.featureUsed<boolean>(FEATURE_ANISOTROPY)) {
          const angle = (this._anisotropyDirection * Math.PI) / 180;
          this._anisotropyParams.setXYZ(
            Math.min(this._specularRoughnessAnisotropy, 1),
            Math.cos(angle),
            Math.sin(angle)
          );
          bindGroup.setValue('zAnisotropy', this._anisotropyParams);
        }
        if (this.featureUsed<boolean>(FEATURE_THIN_FILM)) {
          bindGroup.setValue('zThinFilm', this._thinFilmParams);
        }
        if (this.featureUsed<boolean>(FEATURE_COAT)) {
          const ior = Math.min(Math.max(this._coatIor, 1), 3);
          this._coatParams.setXYZW(this._coatWeight, this._coatRoughness, ior, this._coatDarkening);
          bindGroup.setValue('zCoatParams', this._coatParams);
          this._coatConstants.setXYZW(...openPBRCoatConstants(ior));
          bindGroup.setValue('zCoatConstants', this._coatConstants);
          if (this.featureUsed<boolean>(FEATURE_COAT_COLOR)) {
            // The colour is what passes on the way in and out again
            const log = (c: number) => 0.5 * Math.log2(Math.min(Math.max(c, 1e-4), 1));
            this._coatLogTransmittance.setXYZ(
              log(this._coatColor.x),
              log(this._coatColor.y),
              log(this._coatColor.z)
            );
            bindGroup.setValue('zCoatLogTransmittance', this._coatLogTransmittance);
          }
          if (this.hasCoatNormalTexture()) {
            bindGroup.setValue('zCoatNormalScale', this._coatNormalScale);
          }
        }
        if (this.featureUsed<boolean>(FEATURE_FUZZ)) {
          this._fuzzParams.setXYZW(
            this._fuzzColor.x,
            this._fuzzColor.y,
            this._fuzzColor.z,
            this._fuzzRoughness
          );
          bindGroup.setValue('zFuzzParams', this._fuzzParams);
          bindGroup.setValue('zFuzzWeight', Math.min(this._fuzzWeight, 1));
        }
        if (this.featureUsed<boolean>(FEATURE_TRANSMISSION)) {
          const absorbs = this._transmissionDepth > 0;
          this._transmissionParams.setXYZW(
            this._transmissionWeight,
            Math.max(this._geometryThickness, 0),
            absorbs ? 1 / this._transmissionDepth : 0,
            absorbs ? 0 : 1
          );
          bindGroup.setValue('zTransmissionParams', this._transmissionParams);
          bindGroup.setValue('zTransmissionColor', this._transmissionColor);
          if (this.scattersInside()) {
            const { x, y, z } = this._transmissionScatter;
            this._scatterParams.setXYZW(
              Math.max(x, 0),
              Math.max(y, 0),
              Math.max(z, 0),
              this._transmissionScatterAnisotropy
            );
            bindGroup.setValue('zTransmissionScatter', this._scatterParams);
          }
          if (this.disperses()) {
            bindGroup.setValue(
              'zDispersion',
              this._transmissionDispersionScale / Math.max(this._transmissionDispersionAbbeNumber, 1)
            );
          }
        }
      }
    }
    /**
     * How much of the surface the coat covers and its roughness, each times its channel of the
     * texture. Leaves them in scope.coat.
     *
     * @returns vec2, or null without a coat
     */
    calculateCoat(scope: PBInsideFunctionScope): Nullable<PBShaderExp> {
      if (!this.featureUsed<boolean>(FEATURE_COAT)) {
        return null;
      }
      const pb = scope.$builder;
      scope.$l.coat = scope.zCoatParams.xy;
      if (this.hasCoatTexture()) {
        scope.coat = pb.mul(scope.coat, this.sampleCoatTexture(scope).xy);
      }
      scope.coat = pb.clamp(scope.coat, pb.vec2(0), pb.vec2(1));
      return scope.coat as PBShaderExp;
    }
    /**
     * Metalness and roughness of the surface, each times its channel of the texture. Leaves the
     * roughness without the blur of the coat in scope.roughnessBelow.
     *
     * @param coat - What calculateCoat returned
     * @returns vec2
     */
    calculateMetalnessRoughness(scope: PBInsideFunctionScope, coat: Nullable<PBShaderExp>) {
      const pb = scope.$builder;
      const instancing = !!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING);
      scope.$l.metalnessRoughness = instancing
        ? pb.vec2(scope.$inputs.zBaseMetalness, scope.$inputs.zSpecularRoughness)
        : pb.vec2(scope.zBaseMetalness, scope.zSpecularRoughness);
      if (this.hasMetalnessRoughnessTexture()) {
        scope.metalnessRoughness = pb.mul(
          scope.metalnessRoughness,
          this.sampleMetalnessRoughnessTexture(scope).zy
        );
      }
      scope.metalnessRoughness = pb.clamp(scope.metalnessRoughness, pb.vec2(0), pb.vec2(1));
      scope.$l.roughnessBelow = scope.metalnessRoughness.y;
      if (coat) {
        // Light crosses the coat on its way in and out, and is spread by it both times
        scope.$l.spread = pb.mul(scope.roughnessBelow, scope.roughnessBelow);
        scope.$l.coatSpread = pb.mul(coat.y, coat.y);
        scope.$l.blurred = pb.sqrt(
          pb.sqrt(
            pb.min(
              pb.add(pb.mul(scope.spread, scope.spread), pb.mul(scope.coatSpread, scope.coatSpread, 2)),
              1
            )
          )
        );
        scope.metalnessRoughness.y = pb.mix(scope.roughnessBelow, scope.blurred, coat.x);
      }
      return scope.metalnessRoughness as PBShaderExp;
    }
    /**
     * How much the coat darkens the surface below it
     *
     * @param coat - What calculateCoat returned
     * @param metalness - Metalness of the surface
     * @param roughness - Roughness of the surface, as if it had no coat
     * @param metalAlbedo - vec3: what the surface reflects at normal incidence if it is metal
     * @param dielectricAlbedo - vec3: the same if it is not
     * @param dielectricF0 - Share of the latter that is its highlight
     * @param coatFresnel - Fresnel term of the coat at the view
     * @returns vec3
     */
    calculateCoatDarkening(
      scope: PBInsideFunctionScope,
      coat: PBShaderExp,
      metalness: PBShaderExp,
      roughness: PBShaderExp,
      metalAlbedo: PBShaderExp,
      dielectricAlbedo: PBShaderExp,
      dielectricF0: PBShaderExp,
      coatFresnel: PBShaderExp
    ) {
      const pb = scope.$builder;
      // A smooth base sends the light back out the way it came in, which the coat mostly lets
      // through. From a rough one it leaves at all angles, many of which the coat reflects.
      scope.$l.spreading = pb.mix(pb.mix(pb.float(1), roughness, dielectricF0), roughness, metalness);
      scope.$l.internalReflection = pb.min(
        pb.mix(coatFresnel, scope.zCoatConstants.y, scope.spreading),
        MAX_INTERNAL_REFLECTION
      );
      return pb.mix(
        pb.vec3(1),
        openPBRCoatDarkening(
          scope,
          pb.mix(dielectricAlbedo, metalAlbedo, metalness),
          scope.internalReflection
        ),
        pb.mul(coat.x, scope.zCoatParams.w)
      ) as PBShaderExp;
    }
    /** Whether the light the surface emits has to pass anything */
    hasLayersOnTop() {
      return this.featureUsed<boolean>(FEATURE_COAT) || this.featureUsed<boolean>(FEATURE_FUZZ);
    }
    /** Whether the coat absorbs light */
    coatHasColor() {
      return this.featureUsed<boolean>(FEATURE_COAT) && this.featureUsed<boolean>(FEATURE_COAT_COLOR);
    }
    /**
     * Colour and roughness of the fuzz, each times its channels of the texture. Leaves them in
     * scope.fuzz.
     *
     * @returns vec4, or null without fuzz
     */
    calculateFuzz(scope: PBInsideFunctionScope): Nullable<PBShaderExp> {
      if (!this.featureUsed<boolean>(FEATURE_FUZZ)) {
        return null;
      }
      const pb = scope.$builder;
      scope.$l.fuzz = scope.zFuzzParams;
      if (this.hasFuzzTexture()) {
        scope.fuzz = pb.mul(scope.fuzz, this.sampleFuzzTexture(scope));
      }
      scope.fuzz.w = pb.clamp(scope.fuzz.w, MIN_FUZZ_ROUGHNESS, 1);
      return scope.fuzz as PBShaderExp;
    }
    /**
     * How much of the light passes into the surface and the thickness of the body behind it, each
     * times its channel of the texture. Leaves them in scope.transmission.
     *
     * @returns vec2, or null for an opaque surface
     */
    calculateTransmission(scope: PBInsideFunctionScope): Nullable<PBShaderExp> {
      if (!this.featureUsed<boolean>(FEATURE_TRANSMISSION)) {
        return null;
      }
      const pb = scope.$builder;
      scope.$l.transmission = scope.zTransmissionParams.xy;
      if (this.hasTransmissionTexture()) {
        scope.transmission = pb.mul(scope.transmission, this.sampleTransmissionTexture(scope).xy);
      }
      scope.transmission.x = pb.clamp(scope.transmission.x, 0, 1);
      return scope.transmission as PBShaderExp;
    }
    /** Colour of the light that has passed the surface: see transmissionColor */
    calculateTransmissionColor(scope: PBInsideFunctionScope) {
      const pb = scope.$builder;
      return (
        this.hasTransmissionColorTexture()
          ? pb.mul(scope.zTransmissionColor, this.sampleTransmissionColorTexture(scope).rgb)
          : scope.zTransmissionColor
      ) as PBShaderExp;
    }
    /**
     * What is left of the light after the distance transmissionDepth, or any distance without one.
     * Leaves it in scope.passedColor, and where the inside scatters light the attenuation over that
     * distance in scope.extinction: see "Translucent base" in the specification of OpenPBR Surface.
     */
    calculatePassedColor(scope: PBInsideFunctionScope) {
      const pb = scope.$builder;
      scope.$l.passedColor = pb.clamp(this.calculateTransmissionColor(scope), pb.vec3(1e-4), pb.vec3(1));
      if (this.scattersInside()) {
        // What the colour does not leave room for is added in grey
        scope.$l.absorption = pb.sub(pb.neg(pb.log(scope.passedColor)), scope.zTransmissionScatter.rgb);
        scope.absorption = pb.sub(
          scope.absorption,
          pb.vec3(pb.min(pb.min(scope.absorption.x, pb.min(scope.absorption.y, scope.absorption.z)), 0))
        );
        scope.$l.extinction = pb.max(pb.add(scope.absorption, scope.zTransmissionScatter.rgb), pb.vec3(1e-5));
        scope.passedColor = pb.exp(pb.neg(scope.extinction));
      }
    }
    /**
     * From the specification of OpenPBR Surface, "Opacity and transparency", "Transparent shadows":
     * what passes the surface straight on, coloured by what it passes, here reduced to a shade of grey.
     */
    getShadowOpacity(scope: PBInsideFunctionScope, worldPos: PBShaderExp) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'Z_openPBRShadowOpacity';
      pb.func(funcName, [pb.vec3('worldPos')], function () {
        const transmission = that.calculateTransmission(this)!;
        const coat = that.calculateCoat(this);
        this.$l.mr = that.calculateMetalnessRoughness(this, null);
        // Cosine to the light, whichever side of the surface it is on
        this.$l.NoL = pb.float(1);
        if (this.$inputs.wNorm) {
          this.NoL = pb.clamp(
            pb.abs(
              pb.dot(
                pb.normalize(this.$inputs.wNorm),
                ShaderHelper.getLightDirectionForShadow(this, this.worldPos)
              )
            ),
            0.0001,
            1
          );
        }
        this.$l.specularWeight = this.zBaseParams.z;
        this.$l.ior = this.zBaseParams.w;
        this.$l.bodyIor = pb.max(openPBRModulateIor(this, this.ior, this.specularWeight).y, 1);
        if (coat) {
          // See getSurface
          this.$l.coatedIor = pb.div(this.ior, this.zCoatParams.z);
          this.ior = pb.mix(this.ior, pb.max(this.coatedIor, pb.div(1, this.coatedIor)), coat.x);
        }
        this.$l.reflected = openPBRFresnelDielectric(
          this,
          this.NoL,
          openPBRModulateIor(this, this.ior, this.specularWeight).y
        );
        that.calculatePassedColor(this);
        this.$l.cosInside = pb.sqrt(
          pb.max(
            pb.sub(1, pb.div(pb.sub(1, pb.mul(this.NoL, this.NoL)), pb.mul(this.bodyIor, this.bodyIor))),
            1e-4
          )
        );
        if (that.geometryThinWalled) {
          this.$l.passed = openPBRSheetTransmission(
            this,
            pb.vec3(this.reflected),
            pb.pow(this.passedColor, pb.vec3(pb.div(1, this.cosInside)))
          );
        } else {
          // The light passes the surface once more on the other side of the body, where the other half
          // of the absorption is
          this.$l.distance = pb.mul(transmission.y, this.$inputs.zThicknessScale, this.cosInside);
          this.$l.passed = pb.mul(
            pb.pow(
              this.passedColor,
              pb.vec3(
                pb.mul(
                  pb.add(pb.mul(this.distance, this.zTransmissionParams.z), this.zTransmissionParams.w),
                  0.5
                )
              )
            ),
            pb.sub(1, this.reflected)
          );
        }
        this.passed = pb.mul(this.passed, pb.mul(transmission.x, pb.sub(1, this.mr.x)));
        if (coat) {
          this.$l.coatPassed = pb.vec3(
            pb.sub(1, openPBRFresnelDielectric(this, this.NoL, this.zCoatParams.z))
          );
          if (that.coatHasColor()) {
            this.coatPassed = pb.mul(
              this.coatPassed,
              openPBRCoatTransmittance(this, this.zCoatLogTransmittance, this.NoL, this.zCoatConstants.z)
            );
          }
          this.passed = pb.mul(this.passed, pb.mix(pb.vec3(1), this.coatPassed, coat.x));
        }
        const fuzz = that.calculateFuzz(this);
        if (fuzz) {
          this.passed = pb.mul(
            this.passed,
            pb.sub(1, pb.mul(this.zFuzzWeight, openPBRFuzzShape(this, this.NoL, fuzz.w as PBShaderExp).z))
          );
        }
        this.$return(pb.clamp(pb.sub(1, pb.dot(this.passed, pb.vec3(0.2126, 0.7152, 0.0722))), 0, 1));
      });
      return scope.$g[funcName](worldPos) as PBShaderExp;
    }
    /** Whether the fuzz stands on a surface that is bent in another way than the base */
    fuzzHasNormal() {
      return (
        this.featureUsed<boolean>(FEATURE_FUZZ) &&
        this.featureUsed<boolean>(FEATURE_COAT) &&
        (this.hasNormalTexture() || this.hasCoatNormalTexture())
      );
    }
    /** What the lights have in common at a pixel */
    getSurfaceStruct(scope: PBInsideFunctionScope) {
      const pb = scope.$builder;
      return pb.defineStruct([
        pb.float('NoV'),
        pb.float('roughness'),
        // Scales of the two Fresnel terms, with everything that does not depend on the light
        pb.vec3('dielectricScale'),
        pb.float('dielectricIor'),
        pb.vec3('metalScale'),
        pb.vec3('metalF0'),
        pb.vec3('metalEdge'),
        ...(this.featureUsed<boolean>(FEATURE_ANISOTROPY)
          ? [
              // The direction highlights are drawn out along, and alpha along and across it
              pb.vec3('tangent'),
              pb.vec2('alphas'),
              // Stands for the normal in reflections of the environment
              pb.vec3('reflectionNormal')
            ]
          : []),
        ...(this.featureUsed<boolean>(FEATURE_THIN_FILM)
          ? [
              // What openPBRThinFilm takes, and the share of the surface that has the film
              pb.vec4('film'),
              pb.float('filmIor'),
              pb.vec3('filmMetalIor'),
              pb.vec3('filmMetalExtinction'),
              pb.float('filmWeight')
            ]
          : []),
        // Share of the light that the highlight and the body send to the viewer from all around
        pb.vec3('specularAlbedo'),
        pb.vec3('diffuseAlbedo'),
        // Body under what the highlight leaves, scattering the light once
        pb.vec3('diffuse'),
        ...(this.featureUsed<boolean>(FEATURE_DIFFUSE_ROUGHNESS)
          ? [pb.vec3('diffuseMultiple'), pb.float('diffuseRoughness')]
          : []),
        ...(this.featureUsed<boolean>(FEATURE_COAT)
          ? [
              pb.vec3('coatNormal'),
              pb.float('coatNoV'),
              pb.float('coatRoughness'),
              pb.float('coatWeight'),
              // Scale of the Fresnel term and share of the light from all around, like above
              pb.float('coatScale'),
              pb.float('coatAlbedo')
            ]
          : []),
        ...(this.featureUsed<boolean>(FEATURE_FUZZ)
          ? [
              // Share of the light that the fuzz sends to the viewer from all around
              pb.vec3('fuzzAlbedo'),
              // See openPBRFuzzShape
              pb.vec2('fuzzShape'),
              ...(this.fuzzHasNormal() ? [pb.vec3('fuzzNormal'), pb.float('fuzzNoV')] : [])
            ]
          : []),
        ...(this.featureUsed<boolean>(FEATURE_TRANSMISSION)
          ? [
              // Share of the light from behind that reaches the viewer
              pb.vec3('transmitted'),
              // See openPBRTransmissionAlpha
              pb.float('transmissionAlpha'),
              // The same for what is seen through the surface, which the roughness that keeps highlights
              // on bent surfaces from flickering is not to blur
              ...(this.specularAntiAliasing ? [pb.float('sightAlpha')] : []),
              // One over the albedo of the lobe a light behind is seen in
              pb.float('transmissionGain'),
              this.geometryThinWalled
                ? // What openPBRSheetReflection takes, and how much of the surface light passes
                  pb.vec4('sheet')
                : // From the surface to where the ray from the viewer leaves the body
                  pb.vec3('refractedPath')
            ]
          : []),
        // The same for red and for blue light
        ...(this.disperses() ? [pb.vec3('redPath'), pb.vec3('bluePath')] : []),
        ...(this.scattersInside()
          ? [
              // Shares of the light that the inside scatters to the viewer, of that from the side of the
              // viewer and of that from behind, and the first one for light from all around
              pb.vec3('scatteredFront'),
              pb.vec3('scatteredBack'),
              pb.vec3('scatteredAlbedo'),
              // In world units
              pb.float('bodyThickness')
            ]
          : []),
        // What the layers on top let out of the light the surface emits
        ...(this.hasLayersOnTop() ? [pb.vec3('emissionScale')] : []),
        // What a light loses in the coat on its way out, where the coat is and where it is not.
        // Without a colour both are in the terms above.
        ...(this.coatHasColor() ? [pb.vec3('coated'), pb.vec3('uncoated')] : [])
      ]);
    }
    /**
     * Everything that is the same for all lights. The textures are sampled here, as they can not
     * be in a branch on the light.
     */
    getSurface(
      scope: PBInsideFunctionScope,
      albedo: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      TBN: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'Z_openPBRSurface';
      pb.func(
        funcName,
        [pb.vec3('baseColor'), pb.vec3('normal'), pb.vec3('viewVec'), pb.mat3('TBN')],
        function () {
          this.$l.data = that.getSurfaceStruct(this)();
          const coat = that.calculateCoat(this);
          this.$l.mr = that.calculateMetalnessRoughness(this, coat);
          this.$l.metalness = this.mr.x;
          this.data.roughness = this.mr.y;
          if (coat) {
            this.data.coatRoughness = coat.y;
          }
          if (that.specularAntiAliasing) {
            this.$l.geometricRoughness = that.calculateGeometricRoughness(this, this.TBN[2]);
            this.data.roughness = pb.max(this.data.roughness, this.geometricRoughness);
            if (coat) {
              this.data.coatRoughness = pb.max(this.data.coatRoughness, this.geometricRoughness);
            }
          }
          this.data.NoV = pb.clamp(pb.dot(this.normal, this.viewVec), 0.0001, 1);
          if (that.featureUsed<boolean>(FEATURE_ANISOTROPY)) {
            that.applyAnisotropy(this);
          }
          this.$l.specularColor = this.zSpecularColor;
          this.$l.specularWeight = this.zBaseParams.z;
          if (that.hasSpecularColorTexture()) {
            this.$l.specularSample = that.sampleSpecularColorTexture(this);
            this.specularColor = pb.mul(this.specularColor, this.specularSample.rgb);
            this.specularWeight = pb.mul(this.specularWeight, this.specularSample.a);
          }
          // Albedo of a GGX lobe by the parts of its Fresnel term, see getGGXLUT
          this.$l.lobe = pb.textureSampleLevel(this.zGGXLut, pb.vec2(this.data.NoV, this.data.roughness), 0);
          this.$l.lobeAlbedo = pb.max(pb.add(this.lobe.x, this.lobe.y), 0.0001);

          // Metal
          this.$l.metalWeight = pb.min(this.specularWeight, 1);
          this.data.metalF0 = pb.mul(this.baseColor, this.zBaseParams.x);
          this.data.metalEdge = openPBRMetalEdge(this, this.data.metalF0, this.specularColor);
          const filmed = that.featureUsed<boolean>(FEATURE_THIN_FILM);
          if (filmed) {
            that.applyThinFilm(this, coat);
          }
          // Where the surface has the film its terms take the place of those without it
          const withFilm = (term: PBShaderExp, film: () => PBShaderExp) =>
            (filmed ? pb.mix(pb.vec3(term), film(), this.data.filmWeight) : term) as PBShaderExp;
          this.$l.metalCompensation = openPBREnergyCompensation(
            this,
            this.lobeAlbedo,
            withFilm(
              openPBRFresnelMetal(this, this.data.NoV, this.data.metalF0, this.data.metalEdge),
              () => this.filmMetal
            )
          );
          this.data.metalScale = pb.mul(this.metalCompensation, this.metalness, this.metalWeight);
          this.$l.metalAlbedo = pb.max(
            pb.sub(
              pb.add(pb.mul(this.data.metalF0, this.lobe.x), pb.vec3(this.lobe.y)),
              pb.mul(this.data.metalEdge, this.lobe.z)
            ),
            pb.vec3(0)
          );
          if (filmed) {
            this.metalAlbedo = withFilm(this.metalAlbedo, () => that.filmAlbedo(this, this.filmMetal));
          }

          // Dielectric
          this.$l.ior = this.zBaseParams.w;
          if (coat) {
            // Light comes to it out of the coat. The ratio is turned over where the coat is the
            // denser one: light from outside is bent too much by the coat to be reflected totally.
            this.$l.coatedIor = pb.div(this.ior, this.zCoatParams.z);
            this.ior = pb.mix(this.ior, pb.max(this.coatedIor, pb.div(1, this.coatedIor)), coat.x);
          }
          this.$l.dielectric = openPBRModulateIor(this, this.ior, this.specularWeight);
          this.data.dielectricIor = this.dielectric.y;
          this.$l.dielectricCompensation = openPBREnergyCompensation(
            this,
            this.lobeAlbedo,
            withFilm(
              openPBRFresnelDielectric(this, this.data.NoV, this.dielectric.y),
              () => this.filmDielectric
            )
          );
          this.$l.dielectricAlbedo = pb.clamp(
            pb.mul(
              withFilm(
                pb.add(
                  pb.mul(this.dielectric.x, this.lobe.x),
                  pb.mul(openPBRDielectricF90(this, this.dielectric.x), this.lobe.y)
                ),
                () => that.filmAlbedo(this, this.filmDielectric)
              ),
              this.dielectricCompensation
            ),
            filmed ? pb.vec3(0) : 0,
            filmed ? pb.vec3(1) : 1
          );
          this.$l.dielectricWeight = pb.sub(1, this.metalness);
          // The tint colours the reflection only, not what the body is left with
          this.$l.dielectricTint = pb.mul(this.specularColor, this.dielectricWeight);
          this.data.dielectricScale = pb.mul(this.dielectricTint, this.dielectricCompensation);
          this.data.specularAlbedo = pb.add(
            pb.mul(this.metalAlbedo, this.data.metalScale),
            pb.mul(this.dielectricTint, this.dielectricAlbedo)
          );

          // Body of the dielectric. Below a film it gets the colours that the film does not reflect.
          this.$l.bodyWeight = pb.mul(
            this.zBaseParams.x,
            this.dielectricWeight,
            pb.sub(1, this.dielectricAlbedo)
          );
          const transmission = that.calculateTransmission(this);
          if (transmission) {
            that.applyTransmission(this, transmission);
          }
          if (that.featureUsed<boolean>(FEATURE_DIFFUSE_ROUGHNESS)) {
            this.$l.single = pb.vec3();
            this.$l.multiple = pb.vec3();
            this.data.diffuseRoughness = pb.clamp(this.zBaseParams.y, 0, 1);
            this.$l.bodyAlbedo = openPBRRoughDiffuseSetup(
              this,
              this.data.NoV,
              this.baseColor,
              this.data.diffuseRoughness,
              this.single,
              this.multiple
            );
            this.data.diffuseAlbedo = pb.mul(this.bodyAlbedo, this.bodyWeight);
            this.data.diffuse = pb.mul(this.single, this.bodyWeight);
            this.data.diffuseMultiple = pb.mul(this.multiple, this.bodyWeight);
          } else {
            this.data.diffuseAlbedo = pb.mul(this.baseColor, this.bodyWeight);
            this.data.diffuse = this.data.diffuseAlbedo;
          }
          if (coat) {
            that.applyCoat(this, coat);
          }
          const fuzz = that.calculateFuzz(this);
          if (fuzz) {
            that.applyFuzz(this, fuzz);
          }
          if (transmission && that.hasLayersOnTop()) {
            // The light comes from below them, like that the surface emits
            this.data.transmitted = pb.mul(this.data.transmitted, this.data.emissionScale);
            if (that.scattersInside()) {
              this.data.scatteredBack = pb.mul(this.data.scatteredBack, this.data.emissionScale);
            }
          }
          this.$return(this.data);
        }
      );
      return scope.$g[funcName](albedo.rgb, normal, viewVec, TBN) as PBShaderExp;
    }
    /**
     * Lets light pass into the base instead of scattering it back: part of getSurface, whose variables
     * it takes
     *
     * @param transmission - What calculateTransmission returned
     */
    applyTransmission(scope: PBInsideFunctionScope, transmission: PBShaderExp) {
      const pb = scope.$builder;
      const data = scope.data;
      // A coat bends the light by as much as it makes the base bend it less
      scope.$l.bodyIor = pb.max(openPBRModulateIor(scope, scope.zBaseParams.w, scope.specularWeight).y, 1);
      data.transmissionAlpha = openPBRTransmissionAlpha(
        scope,
        pb.mul(data.roughness, data.roughness),
        scope.bodyIor
      );
      if (this.specularAntiAliasing) {
        data.sightAlpha = openPBRTransmissionAlpha(scope, pb.mul(scope.mr.y, scope.mr.y), scope.bodyIor);
      }
      scope.$l.transmissionLobe = pb.textureSampleLevel(
        scope.zGGXLut,
        pb.vec2(data.NoV, pb.sqrt(data.transmissionAlpha)),
        0
      );
      data.transmissionGain = pb.div(
        1,
        pb.max(pb.add(scope.transmissionLobe.x, scope.transmissionLobe.y), 0.0001)
      );
      scope.bodyWeight = pb.mul(scope.bodyWeight, pb.sub(1, transmission.x));
      this.calculatePassedColor(scope);
      if (this.geometryThinWalled) {
        // The colour is that of the light which passes straight on
        scope.$l.sine2 = pb.div(pb.sub(1, pb.mul(data.NoV, data.NoV)), pb.mul(scope.bodyIor, scope.bodyIor));
        scope.$l.transmittance = pb.pow(
          scope.passedColor,
          pb.vec3(pb.inverseSqrt(pb.max(pb.sub(1, scope.sine2), 1e-4)))
        );
        data.sheet = pb.vec4(pb.mul(scope.transmittance, scope.transmittance), transmission.x);
        scope.$l.oneSide = pb.vec3(scope.dielectricAlbedo);
        data.specularAlbedo = pb.add(
          data.specularAlbedo,
          pb.mul(
            scope.dielectricTint,
            pb.mul(
              pb.sub(openPBRSheetReflection(scope, scope.oneSide, data.sheet.rgb), scope.oneSide),
              transmission.x
            )
          )
        );
        data.transmitted = pb.mul(
          openPBRSheetTransmission(scope, scope.oneSide, scope.transmittance),
          pb.mul(transmission.x, scope.dielectricWeight)
        );
        return;
      }
      scope.$l.path = openPBRRefractedPath(
        scope,
        scope.normal,
        scope.viewVec,
        scope.bodyIor,
        pb.mul(transmission.y, scope.$inputs.zThicknessScale)
      );
      data.refractedPath = scope.path.xyz;
      if (this.disperses()) {
        scope.$l.dispersedIor = openPBRDispersedIor(scope, scope.bodyIor, scope.zDispersion);
        const pathOf = (ior: PBShaderExp) =>
          openPBRRefractedPath(
            scope,
            scope.normal,
            scope.viewVec,
            ior,
            pb.mul(transmission.y, scope.$inputs.zThicknessScale) as PBShaderExp
          ).xyz;
        data.redPath = pathOf(scope.dispersedIor.x);
        data.bluePath = pathOf(scope.dispersedIor.y);
      }
      // The colour is what the distance it is given for leaves of the light, or any distance
      scope.$l.transmittance = pb.pow(
        scope.passedColor,
        pb.vec3(pb.add(pb.mul(scope.path.w, scope.zTransmissionParams.z), scope.zTransmissionParams.w))
      );
      scope.$l.entering = pb.mul(
        pb.sub(pb.vec3(1), scope.dielectricAlbedo),
        pb.mul(transmission.x, scope.dielectricWeight)
      );
      data.transmitted = pb.mul(scope.transmittance, scope.entering);
      if (this.scattersInside()) {
        scope.$l.sentBack = pb.vec3();
        // Of the light that enters, without the share of the surface that it does not enter
        scope.$l.sentFront = openPBRScattering(
          scope,
          pb.div(scope.zTransmissionScatter.rgb, scope.extinction),
          scope.zTransmissionScatter.w,
          pb.mul(scope.extinction, pb.mul(scope.path.w, scope.zTransmissionParams.z)),
          scope.sentBack
        );
        data.scatteredFront = pb.mul(scope.sentFront, scope.entering);
        data.scatteredBack = pb.mul(scope.sentBack, scope.entering);
        data.scatteredAlbedo = data.scatteredFront;
        data.bodyThickness = pb.mul(transmission.y, scope.$inputs.zThicknessScale);
      }
    }
    /**
     * Draws the highlight of the base out along one direction: part of getSurface, whose variables it
     * takes
     */
    applyAnisotropy(scope: PBInsideFunctionScope) {
      const pb = scope.$builder;
      const data = scope.data;
      scope.$l.anisotropy = scope.zAnisotropy.x;
      scope.$l.along = scope.zAnisotropy.yz;
      if (this.hasAnisotropyTexture()) {
        scope.$l.anisotropySample = this.sampleAnisotropyTexture(scope).rgb;
        scope.$l.sampledAlong = pb.sub(pb.mul(scope.anisotropySample.xy, 2), pb.vec2(1));
        scope.$if(pb.lessThan(pb.dot(scope.sampledAlong, scope.sampledAlong), 1e-4), function () {
          this.sampledAlong = pb.vec2(1, 0);
        });
        scope.anisotropy = pb.mul(scope.anisotropy, scope.anisotropySample.z);
        scope.along = pb.add(
          pb.mul(scope.along, scope.sampledAlong.x),
          pb.mul(pb.vec2(pb.neg(scope.along.y), scope.along.x), scope.sampledAlong.y)
        );
      }
      data.tangent = this.getTangentTowards(scope, scope.normal, scope.TBN, scope.along);
      scope.$l.across = pb.cross(scope.normal, data.tangent);
      // The image of the environment is drawn out by turning the normal towards the view around that
      // direction
      scope.$l.stretched = pb.cross(pb.cross(scope.across, scope.viewVec), scope.across);
      data.reflectionNormal = pb.normalize(
        pb.mix(
          scope.normal,
          scope.stretched,
          pb.mul(scope.anisotropy, pb.clamp(pb.mul(data.roughness, 5), 0, 1))
        )
      );
      // From the specification of OpenPBR Surface, "Microfacet model". The mean of the squares stays
      // that of the roughness, which then stands for both wherever a lobe has to be round.
      scope.$l.narrow = pb.sub(1, scope.anisotropy);
      scope.$l.wide = pb.mul(
        data.roughness,
        data.roughness,
        pb.sqrt(pb.div(2, pb.add(1, pb.mul(scope.narrow, scope.narrow))))
      );
      data.alphas = pb.min(pb.mul(pb.vec2(1, scope.narrow), scope.wide), pb.vec2(1));
      data.roughness = pb.sqrt(pb.sqrt(pb.mul(pb.dot(data.alphas, data.alphas), 0.5)));
      scope.$l.smallestAlpha = pb.float(MIN_LIGHT_ROUGHNESS * MIN_LIGHT_ROUGHNESS);
      if (this.specularAntiAliasing) {
        scope.smallestAlpha = pb.max(
          scope.smallestAlpha,
          pb.mul(scope.geometricRoughness, scope.geometricRoughness)
        );
      }
      data.alphas = pb.max(data.alphas, pb.vec2(scope.smallestAlpha));
    }
    /**
     * How much of the surface the thin film covers and its thickness, each times its channel of the
     * texture. Leaves them in scope.filmParams.
     *
     * @returns vec2, or null without a film
     */
    calculateThinFilm(scope: PBInsideFunctionScope): Nullable<PBShaderExp> {
      if (!this.featureUsed<boolean>(FEATURE_THIN_FILM)) {
        return null;
      }
      const pb = scope.$builder;
      scope.$l.filmParams = scope.zThinFilm.xy;
      if (this.hasThinFilmTexture()) {
        scope.filmParams = pb.mul(scope.filmParams, this.sampleThinFilmTexture(scope).xy);
      }
      scope.filmParams = pb.clamp(scope.filmParams, pb.vec2(0), pb.vec2(1, 100));
      return scope.filmParams as PBShaderExp;
    }
    /**
     * Puts the thin film on the base: part of getSurface, whose variables it takes. Leaves the Fresnel
     * terms of the base below the film that stand for its whole lobe in scope.filmDielectric and
     * scope.filmMetal.
     *
     * @param coat - What calculateCoat returned
     */
    applyThinFilm(scope: PBInsideFunctionScope, coat: Nullable<PBShaderExp>) {
      const pb = scope.$builder;
      const data = scope.data;
      const film = this.calculateThinFilm(scope)!;
      // What is on top of the film. The colours of the base are those it has below the same medium.
      scope.$l.filmTop = coat ? pb.mix(1, scope.zCoatParams.z, coat.x) : pb.float(1);
      data.film = pb.vec4(scope.filmTop, pb.clamp(scope.zThinFilm.z, 1, 3), film.y, scope.metalness);
      data.filmWeight = film.x;
      data.filmIor = pb.mul(
        openPBRModulateIor(scope, pb.div(scope.zBaseParams.w, scope.filmTop), scope.specularWeight).y,
        scope.filmTop
      );
      scope.$l.metalIor = pb.vec3();
      scope.$l.metalExtinction = pb.vec3();
      openPBRMetalIor(scope, data.metalF0, data.metalEdge, scope.metalIor, scope.metalExtinction);
      data.filmMetalIor = pb.mul(scope.metalIor, scope.filmTop);
      data.filmMetalExtinction = pb.mul(scope.metalExtinction, scope.filmTop);
      scope.$l.filmVoH = openPBRMeanVoH(scope, data.NoV, data.roughness);
      scope.$l.filmMetal = pb.vec3();
      scope.$l.filmDielectric = openPBRThinFilm(
        scope,
        scope.filmVoH,
        data.film,
        data.filmIor,
        data.filmMetalIor,
        data.filmMetalExtinction,
        scope.filmMetal
      );
    }
    /**
     * Albedo of the highlight below the thin film: part of getSurface, whose variables it takes. Of
     * all Fresnel terms in the form of Schlick it takes the one that is right at the mean angle.
     *
     * @param fresnel - vec3: one of the terms applyThinFilm left
     * @returns vec3
     */
    filmAlbedo(scope: PBInsideFunctionScope, fresnel: PBShaderExp) {
      const pb = scope.$builder;
      const grazing = pb.min(pb.pow(pb.sub(1, scope.filmVoH), 5), 0.9999);
      const f0 = pb.div(pb.sub(fresnel, pb.vec3(grazing)), pb.sub(1, grazing));
      return pb.clamp(
        pb.add(pb.mul(f0, scope.lobe.x), pb.vec3(scope.lobe.y)),
        pb.vec3(0),
        pb.vec3(1)
      ) as PBShaderExp;
    }
    /**
     * Adds the coat to the surface: part of getSurface, whose variables it takes
     *
     * @param coat - What calculateCoat returned
     */
    applyCoat(scope: PBInsideFunctionScope, coat: PBShaderExp) {
      const pb = scope.$builder;
      const data = scope.data;
      const filmed = this.featureUsed<boolean>(FEATURE_THIN_FILM);
      if (this.hasCoatNormalTexture()) {
        scope.$l.coatNormalSample = pb.mul(
          pb.sub(pb.mul(this.sampleCoatNormalTexture(scope).rgb, 2), pb.vec3(1)),
          pb.vec3(scope.zCoatNormalScale, scope.zCoatNormalScale, 1)
        );
        data.coatNormal = pb.normalize(pb.mul(scope.TBN, scope.coatNormalSample));
      } else {
        // Varnish fills the bumps of what it covers
        data.coatNormal = scope.TBN[2];
      }
      data.coatNoV = pb.clamp(pb.dot(data.coatNormal, scope.viewVec), 0.0001, 1);
      data.coatWeight = coat.x;
      scope.$l.coatLobe = pb.textureSampleLevel(scope.zGGXLut, pb.vec2(data.coatNoV, data.coatRoughness), 0);
      scope.$l.coatFresnel = openPBRFresnelDielectric(scope, data.coatNoV, scope.zCoatParams.z);
      scope.$l.coatCompensation = openPBREnergyCompensation(
        scope,
        pb.max(pb.add(scope.coatLobe.x, scope.coatLobe.y), 0.0001),
        scope.coatFresnel
      );
      scope.$l.coatReflected = pb.clamp(
        pb.mul(
          pb.add(
            pb.mul(scope.zCoatConstants.x, scope.coatLobe.x),
            pb.mul(openPBRDielectricF90(scope, scope.zCoatConstants.x), scope.coatLobe.y)
          ),
          scope.coatCompensation
        ),
        0,
        1
      );
      data.coatScale = pb.mul(coat.x, scope.coatCompensation);
      data.coatAlbedo = pb.mul(coat.x, scope.coatReflected);

      // What is left for the surface below
      scope.$l.bodyColor = pb.mul(scope.baseColor, scope.zBaseParams.x);
      const transmissive = this.featureUsed<boolean>(FEATURE_TRANSMISSION);
      scope.$l.coatDarkening = this.calculateCoatDarkening(
        scope,
        coat,
        scope.metalness,
        scope.roughnessBelow,
        pb.mul(
          filmed ? pb.mix(scope.bodyColor, scope.filmMetal, data.filmWeight) : scope.bodyColor,
          scope.metalWeight
        ),
        // What passes into the base does not come back to the coat
        pb.mix(
          transmissive
            ? this.scattersInside()
              ? pb.mix(scope.bodyColor, scope.sentFront, scope.transmission.x)
              : pb.mul(scope.bodyColor, pb.sub(1, scope.transmission.x))
            : scope.bodyColor,
          pb.vec3(1),
          filmed
            ? pb.mix(pb.vec3(scope.dielectric.x), scope.filmDielectric, data.filmWeight)
            : scope.dielectric.x
        ),
        transmissive ? pb.mix(scope.dielectric.x, 1, scope.transmission.x) : scope.dielectric.x,
        scope.coatFresnel
      );
      scope.$l.uncovered = pb.sub(1, coat.x);
      scope.$l.covered = pb.mul(coat.x, pb.sub(1, scope.coatReflected));
      if (this.coatHasColor()) {
        const constants = scope.zCoatConstants;
        scope.$l.viewTransmittance = openPBRCoatTransmittance(
          scope,
          scope.zCoatLogTransmittance,
          data.coatNoV,
          constants.z
        );
        data.emissionScale = pb.add(pb.vec3(scope.uncovered), pb.mul(scope.viewTransmittance, scope.covered));
        data.uncoated = pb.mul(scope.coatDarkening, scope.uncovered);
        data.coated = pb.mul(scope.coatDarkening, scope.viewTransmittance, scope.covered);
        // A reflection comes in at the angle it leaves at, diffuse light from everywhere
        data.specularAlbedo = pb.mul(
          data.specularAlbedo,
          pb.add(data.uncoated, pb.mul(data.coated, scope.viewTransmittance))
        );
        scope.$l.diffuseCoated = pb.add(
          data.uncoated,
          pb.mul(data.coated, pb.exp2(pb.mul(scope.zCoatLogTransmittance, constants.w)))
        );
        data.diffuseAlbedo = pb.mul(data.diffuseAlbedo, scope.diffuseCoated);
        if (this.scattersInside()) {
          data.scatteredAlbedo = pb.mul(data.scatteredAlbedo, scope.diffuseCoated);
        }
      } else {
        data.emissionScale = pb.vec3(pb.add(scope.uncovered, scope.covered));
        scope.$l.below = pb.mul(scope.coatDarkening, pb.add(scope.uncovered, scope.covered));
        this.dimBase(scope, scope.below);
      }
    }
    /** Scales everything the base reflects: part of getSurface */
    dimBase(scope: PBInsideFunctionScope, scale: PBShaderExp) {
      const pb = scope.$builder;
      const data = scope.data;
      data.dielectricScale = pb.mul(data.dielectricScale, scale);
      data.metalScale = pb.mul(data.metalScale, scale);
      data.specularAlbedo = pb.mul(data.specularAlbedo, scale);
      data.diffuseAlbedo = pb.mul(data.diffuseAlbedo, scale);
      data.diffuse = pb.mul(data.diffuse, scale);
      if (this.featureUsed<boolean>(FEATURE_DIFFUSE_ROUGHNESS)) {
        data.diffuseMultiple = pb.mul(data.diffuseMultiple, scale);
      }
      if (this.scattersInside()) {
        data.scatteredFront = pb.mul(data.scatteredFront, scale);
        data.scatteredAlbedo = pb.mul(data.scatteredAlbedo, scale);
      }
    }
    /**
     * Adds the fuzz to the surface: part of getSurface, whose variables it takes
     *
     * @param fuzz - What calculateFuzz returned
     */
    applyFuzz(scope: PBInsideFunctionScope, fuzz: PBShaderExp) {
      const pb = scope.$builder;
      const data = scope.data;
      const coated = this.featureUsed<boolean>(FEATURE_COAT);
      if (this.fuzzHasNormal()) {
        data.fuzzNormal = pb.normalize(pb.mix(scope.normal, data.coatNormal, data.coatWeight));
        data.fuzzNoV = pb.clamp(pb.dot(data.fuzzNormal, scope.viewVec), 0.0001, 1);
      }
      scope.$l.fuzzTerms = openPBRFuzzShape(
        scope,
        this.fuzzHasNormal() ? data.fuzzNoV : data.NoV,
        fuzz.w as PBShaderExp
      );
      scope.$l.fuzzReflected = pb.mul(scope.zFuzzWeight, scope.fuzzTerms.z);
      data.fuzzShape = scope.fuzzTerms.xy;
      data.fuzzAlbedo = pb.mul(fuzz.rgb, scope.fuzzReflected);
      // The fibres only scatter: what they do not send back passes, whatever their colour is
      scope.$l.belowFuzz = pb.sub(1, scope.fuzzReflected);
      this.dimBase(scope, scope.belowFuzz);
      if (coated) {
        data.coatScale = pb.mul(data.coatScale, scope.belowFuzz);
        data.coatAlbedo = pb.mul(data.coatAlbedo, scope.belowFuzz);
      }
      data.emissionScale = coated ? pb.mul(data.emissionScale, scope.belowFuzz) : pb.vec3(scope.belowFuzz);
    }
    /** The colour that stands for the whole surface where one is all that is kept of it */
    calculateCaptureColor(scope: PBInsideFunctionScope, albedo: PBShaderExp) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'Z_openPBRCaptureColor';
      pb.func(funcName, [pb.vec3('baseColor')], function () {
        this.$l.color = pb.mul(this.baseColor, this.zBaseParams.x);
        const coat = that.calculateCoat(this);
        const film = that.calculateThinFilm(this);
        const transmission = that.calculateTransmission(this);
        if (coat || film || transmission) {
          this.$l.mr = that.calculateMetalnessRoughness(this, null);
        }
        if (transmission) {
          this.color = pb.mix(
            this.color,
            that.calculateTransmissionColor(this),
            pb.mul(transmission.x, pb.sub(1, this.mr.x))
          );
        }
        if (film) {
          // Metals take the colour of the film seen straight on
          this.$l.filmTop = coat ? pb.mix(1, this.zCoatParams.z, coat.x) : pb.float(1);
          this.$l.metalIor = pb.vec3();
          this.$l.metalExtinction = pb.vec3();
          openPBRMetalIor(
            this,
            this.color,
            openPBRMetalEdge(this, this.color, this.zSpecularColor),
            this.metalIor,
            this.metalExtinction
          );
          this.$l.filmMetal = pb.vec3();
          this.$l.filmDielectric = openPBRThinFilm(
            this,
            pb.float(1),
            pb.vec4(this.filmTop, pb.clamp(this.zThinFilm.z, 1, 3), film.y, 1),
            pb.float(1),
            pb.mul(this.metalIor, this.filmTop),
            pb.mul(this.metalExtinction, this.filmTop),
            this.filmMetal
          );
          this.color = pb.mix(this.color, this.filmMetal, pb.mul(film.x, this.mr.x));
        }
        if (coat) {
          this.$l.coatDarkening = that.calculateCoatDarkening(
            this,
            coat,
            this.mr.x,
            this.mr.y,
            this.color,
            this.color,
            pb.float(0),
            this.zCoatConstants.x
          );
          this.color = pb.mul(this.color, this.coatDarkening);
          if (that.coatHasColor()) {
            this.color = pb.mul(
              this.color,
              pb.mix(pb.vec3(1), pb.exp2(pb.mul(this.zCoatLogTransmittance, 2)), coat.x)
            );
          }
        }
        const fuzz = that.calculateFuzz(this);
        if (fuzz) {
          this.color = pb.mix(
            this.color,
            fuzz.rgb,
            pb.mul(this.zFuzzWeight, openPBRFuzzMeanAlbedo(this, fuzz.w as PBShaderExp))
          );
        }
        this.$return(this.color);
      });
      return pb.vec4(scope.$g[funcName](albedo.rgb), albedo.a) as PBShaderExp;
    }
    /**
     * Writes the surface attributes the lighting would use, in the surface capture pass, see
     * MeshMaterial.outputSurfaceCapture
     */
    captureSurface(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      normal: PBShaderExp,
      albedo: PBShaderExp,
      TBN: PBShaderExp
    ) {
      scope.$l.captureMR = this.calculateMetalnessRoughness(scope, this.calculateCoat(scope));
      if (this.specularAntiAliasing) {
        scope.captureMR.y = scope.$builder.max(
          scope.captureMR.y,
          this.calculateGeometricRoughness(scope, TBN[2])
        );
      }
      const occlusion = this.calculateCaptureOcclusion(scope);
      this.outputSurfaceCapture(
        scope,
        worldPos,
        this.calculateCaptureColor(scope, albedo),
        normal,
        occlusion,
        scope.captureMR.y,
        scope.captureMR.x
      );
    }
    /**
     * The GGX lobe of one light without its Fresnel term, times the cosine to the light
     *
     * @param outVoH - Receives the cosine the Fresnel term goes by
     * @param tangent - Direction the lobe is drawn out along, if it is not round
     * @param alphas - vec2: alpha along and across that direction, which then replaces the roughness
     */
    highlight(
      scope: PBInsideFunctionScope,
      lightDir: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      NoV: PBShaderExp,
      roughness: PBShaderExp,
      sourceRadiusFactor: PBShaderExp,
      outVoH: PBShaderExp,
      tangent?: PBShaderExp,
      alphas?: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = tangent ? 'Z_openPBRHighlight_A' : 'Z_openPBRHighlight';
      pb.func(
        funcName,
        [
          pb.vec3('L'),
          pb.vec3('normal'),
          pb.vec3('viewVec'),
          pb.float('NoV'),
          pb.float('roughness'),
          pb.float('sourceRadiusFactor'),
          pb.float('VoH').out(),
          ...(tangent ? [pb.vec3('T'), pb.vec2('alphas')] : [])
        ],
        function () {
          // A sphere light shines from its point closest to the reflected view
          this.$l.specularL = this.L;
          this.$if(pb.greaterThan(this.sourceRadiusFactor, 0), function () {
            this.$l.R = pb.reflect(pb.neg(this.viewVec), this.normal);
            this.$l.centerToRay = pb.sub(pb.mul(this.R, pb.dot(this.L, this.R)), this.L);
            this.$l.towardsRay = pb.clamp(
              pb.div(this.sourceRadiusFactor, pb.max(pb.length(this.centerToRay), 0.0001)),
              0,
              1
            );
            this.specularL = pb.normalize(pb.add(this.L, pb.mul(this.centerToRay, this.towardsRay)));
          });
          this.$l.H = pb.normalize(pb.add(this.viewVec, this.specularL));
          this.$l.NoH = pb.clamp(pb.dot(this.normal, this.H), 0, 1);
          this.VoH = pb.clamp(pb.dot(this.viewVec, this.H), 0, 1);
          this.$l.specularNoL = pb.clamp(pb.dot(this.normal, this.specularL), 0, 1);
          if (tangent) {
            this.$l.B = pb.cross(this.normal, this.T);
            this.$return(
              pb.mul(
                that.distributionGGXAnisotropic(
                  this,
                  this.NoH,
                  pb.dot(this.T, this.H),
                  pb.dot(this.B, this.H),
                  this.alphas.x,
                  this.alphas.y
                ),
                that.visGGXAnisotropic(
                  this,
                  this.NoV,
                  this.specularNoL,
                  pb.dot(this.T, this.viewVec),
                  pb.dot(this.B, this.viewVec),
                  pb.dot(this.T, this.specularL),
                  pb.dot(this.B, this.specularL),
                  this.alphas.x,
                  this.alphas.y
                ),
                this.specularNoL
              )
            );
            return;
          }
          this.$l.lightRoughness = pb.max(this.roughness, MIN_LIGHT_ROUGHNESS);
          this.$l.alpha = pb.mul(this.lightRoughness, this.lightRoughness);
          this.$return(
            pb.mul(
              that.distributionGGX(this, this.NoH, this.alpha),
              that.visGGX(this, this.NoV, this.specularNoL, this.alpha),
              this.specularNoL
            )
          );
        }
      );
      return scope.$g[funcName](
        lightDir,
        normal,
        viewVec,
        NoV,
        roughness,
        sourceRadiusFactor,
        outVoH,
        ...(tangent ? [tangent, alphas!] : [])
      ) as PBShaderExp;
    }
    /**
     * Adds the light of a directional, point or spot light
     *
     * @param scatterDir - Direction to the light and its colour where the inside of the body scatters it,
     * see getScatterPos
     */
    directLighting(
      scope: PBInsideFunctionScope,
      lightDir: PBShaderExp,
      lightColor: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      surface: PBShaderExp,
      diffuseScale: PBShaderExp,
      specularScale: PBShaderExp,
      sourceRadiusFactor: PBShaderExp,
      outColor: PBShaderExp,
      scatterDir?: PBShaderExp,
      scatterColor?: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'Z_openPBRDirectLight';
      pb.func(
        funcName,
        [
          pb.vec3('L'),
          pb.vec3('lightColor'),
          pb.vec3('normal'),
          pb.vec3('viewVec'),
          that.getSurfaceStruct(scope)('data'),
          pb.float('diffuseScale'),
          pb.float('specularScale'),
          pb.float('sourceRadiusFactor'),
          pb.vec3('outColor').inout(),
          ...(scatterDir ? [pb.vec3('scatterL'), pb.vec3('scatterColor')] : [])
        ],
        function () {
          const fuzzy = that.featureUsed<boolean>(FEATURE_FUZZ);
          const fuzzLight = function (this: PBInsideFunctionScope, NoV: PBShaderExp, NoL: PBShaderExp) {
            return pb.mul(
              this.data.fuzzAlbedo,
              pb.mul(
                openPBRFuzzLobe(this, NoV, NoL, pb.dot(this.L, this.viewVec), this.data.fuzzShape),
                this.specularScale
              )
            ) as PBShaderExp;
          };
          this.$l.NoL = pb.clamp(pb.dot(this.normal, this.L), 0, 1);
          this.$if(pb.greaterThan(this.NoL, 0), function () {
            this.$l.VoH = pb.float();
            this.$l.lobe = that.highlight(
              this,
              this.L,
              this.normal,
              this.viewVec,
              this.data.NoV,
              this.data.roughness,
              this.sourceRadiusFactor,
              this.VoH,
              ...(that.featureUsed<boolean>(FEATURE_ANISOTROPY) ? [this.data.tangent, this.data.alphas] : [])
            );
            let dielectricFresnel = openPBRFresnelDielectric(this, this.VoH, this.data.dielectricIor);
            let metalFresnel = openPBRFresnelMetal(this, this.VoH, this.data.metalF0, this.data.metalEdge);
            if (that.featureUsed<boolean>(FEATURE_THIN_FILM)) {
              this.$l.filmMetal = pb.vec3();
              this.$l.filmDielectric = openPBRThinFilm(
                this,
                this.VoH,
                this.data.film,
                this.data.filmIor,
                this.data.filmMetalIor,
                this.data.filmMetalExtinction,
                this.filmMetal
              );
              dielectricFresnel = pb.mix(
                pb.vec3(dielectricFresnel),
                this.filmDielectric,
                this.data.filmWeight
              ) as PBShaderExp;
              metalFresnel = pb.mix(metalFresnel, this.filmMetal, this.data.filmWeight) as PBShaderExp;
            }
            if (that.featureUsed<boolean>(FEATURE_TRANSMISSION) && that.geometryThinWalled) {
              this.$l.oneSide = pb.vec3(dielectricFresnel);
              dielectricFresnel = pb.mix(
                this.oneSide,
                openPBRSheetReflection(this, this.oneSide, this.data.sheet.rgb),
                this.data.sheet.w
              ) as PBShaderExp;
            }
            this.$l.fresnel = pb.add(
              pb.mul(this.data.dielectricScale, dielectricFresnel),
              pb.mul(this.data.metalScale, metalFresnel)
            );
            this.$l.specular = pb.mul(this.fresnel, pb.mul(this.lobe, this.specularScale));
            if (that.featureUsed<boolean>(FEATURE_DIFFUSE_ROUGHNESS)) {
              this.$l.diffuse = openPBRRoughDiffuse(
                this,
                this.data.NoV,
                this.NoL,
                pb.dot(this.L, this.viewVec),
                this.data.diffuseRoughness,
                this.data.diffuse,
                this.data.diffuseMultiple
              );
            } else {
              this.$l.diffuse = this.data.diffuse;
            }
            this.diffuse = pb.mul(this.diffuse, pb.mul(this.NoL, this.diffuseScale, 1 / Math.PI));
            this.$l.reflected = pb.add(this.diffuse, this.specular);
            if (that.coatHasColor()) {
              this.$l.lightTransmittance = openPBRCoatTransmittance(
                this,
                this.zCoatLogTransmittance,
                pb.clamp(pb.dot(this.data.coatNormal, this.L), 0, 1),
                this.zCoatConstants.z
              );
              this.reflected = pb.mul(
                this.reflected,
                pb.add(this.data.uncoated, pb.mul(this.data.coated, this.lightTransmittance))
              );
            }
            if (fuzzy && !that.fuzzHasNormal()) {
              this.reflected = pb.add(this.reflected, fuzzLight.call(this, this.data.NoV, this.NoL));
            }
            this.outColor = pb.add(this.outColor, pb.mul(this.lightColor, this.reflected));
          });
          if (scatterDir) {
            this.$l.scatteredFront = this.data.scatteredFront;
            if (that.coatHasColor()) {
              this.scatteredFront = pb.mul(
                this.scatteredFront,
                pb.add(
                  this.data.uncoated,
                  pb.mul(
                    this.data.coated,
                    openPBRCoatTransmittance(
                      this,
                      this.zCoatLogTransmittance,
                      pb.clamp(pb.dot(this.data.coatNormal, this.scatterL), 0, 1),
                      this.zCoatConstants.z
                    )
                  )
                )
              );
            }
            this.outColor = pb.add(
              this.outColor,
              pb.mul(
                this.scatterColor,
                openPBRScatteredLight(
                  this,
                  pb.dot(this.normal, this.scatterL),
                  this.scatteredFront,
                  this.data.scatteredBack
                ),
                pb.mul(this.diffuseScale, 1 / Math.PI)
              )
            );
          }
          if (that.featureUsed<boolean>(FEATURE_TRANSMISSION)) {
            // A light behind is seen in the lobe the scene there is blurred with, which is that of a
            // reflection of the light mirrored to the front
            this.$l.behind = pb.dot(this.normal, this.L);
            this.$if(pb.lessThan(this.behind, 0), function () {
              this.$l.behindVoH = pb.float();
              this.$l.behindLobe = that.highlight(
                this,
                pb.sub(this.L, pb.mul(this.normal, pb.mul(this.behind, 2))) as PBShaderExp,
                this.normal,
                this.viewVec,
                this.data.NoV,
                pb.sqrt(this.data.transmissionAlpha) as PBShaderExp,
                this.sourceRadiusFactor,
                this.behindVoH
              );
              this.outColor = pb.add(
                this.outColor,
                pb.mul(
                  this.lightColor,
                  this.data.transmitted,
                  pb.mul(this.behindLobe, this.data.transmissionGain, this.specularScale)
                )
              );
            });
          }
          if (that.fuzzHasNormal()) {
            this.$l.fuzzNoL = pb.clamp(pb.dot(this.data.fuzzNormal, this.L), 0, 1);
            this.$if(pb.greaterThan(this.fuzzNoL, 0), function () {
              this.outColor = pb.add(
                this.outColor,
                pb.mul(this.lightColor, fuzzLight.call(this, this.data.fuzzNoV, this.fuzzNoL))
              );
            });
          }
          if (that.featureUsed<boolean>(FEATURE_COAT)) {
            // The coat can face the light where the bumps below it do not
            this.$if(pb.greaterThan(pb.dot(this.data.coatNormal, this.L), 0), function () {
              this.$l.coatVoH = pb.float();
              this.$l.coatLobe = that.highlight(
                this,
                this.L,
                this.data.coatNormal,
                this.viewVec,
                this.data.coatNoV,
                this.data.coatRoughness,
                this.sourceRadiusFactor,
                this.coatVoH
              );
              this.$l.coatFresnel = openPBRFresnelDielectric(this, this.coatVoH, this.zCoatParams.z);
              this.outColor = pb.add(
                this.outColor,
                pb.mul(
                  this.lightColor,
                  pb.mul(this.coatFresnel, this.coatLobe, this.data.coatScale, this.specularScale)
                )
              );
            });
          }
        }
      );
      scope.$g[funcName](
        lightDir,
        lightColor,
        normal,
        viewVec,
        surface,
        diffuseScale,
        specularScale,
        sourceRadiusFactor,
        outColor,
        ...(scatterDir ? [scatterDir, scatterColor!] : [])
      );
    }
    /** Adds the light of a rect light, with the lobes integrated over its area */
    directRectLight(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      surface: PBShaderExp,
      posRange: PBShaderExp,
      axisX: PBShaderExp,
      axisY: PBShaderExp,
      colorIntensity: PBShaderExp,
      outColor: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      defineLTCRectLightFunctions(scope);
      const funcName = 'Z_openPBRRectLight';
      pb.func(
        funcName,
        [
          pb.vec3('worldPos'),
          pb.vec3('normal'),
          pb.vec3('viewVec'),
          that.getSurfaceStruct(scope)('data'),
          pb.vec4('posRange'),
          pb.vec3('axisX'),
          pb.vec3('axisY'),
          pb.vec4('colorIntensity'),
          pb.vec3('outColor').inout()
        ],
        function () {
          this.$l.p0 = pb.vec3();
          this.$l.p1 = pb.vec3();
          this.$l.p2 = pb.vec3();
          this.$l.p3 = pb.vec3();
          this.$l.falloff = this.Z_LTCRectLightCorners(
            this.worldPos,
            this.posRange,
            this.axisX,
            this.axisY,
            this.p0,
            this.p1,
            this.p2,
            this.p3
          );
          this.$if(pb.greaterThan(this.falloff, 0), function () {
            const integrate = (matrix: PBShaderExp, lobeNormal: PBShaderExp) =>
              this.Z_LTCEvaluateRect(
                lobeNormal,
                this.viewVec,
                this.worldPos,
                matrix,
                this.p0,
                this.p1,
                this.p2,
                this.p3
              ).x as PBShaderExp;
            // The share of the lobe the light covers, times the albedo of the whole lobe: what the
            // table of the matrices knows of the albedo is not needed
            this.$l.Minv = pb.mat3();
            this.Z_LTCSpecularLobe(this.data.NoV, this.data.roughness, this.Minv);
            this.$l.specular = pb.mul(
              this.data.specularAlbedo,
              pb.mul(integrate(this.Minv, this.normal), that.getRectSpecularScale(this))
            );
            if (that.featureUsed<boolean>(FEATURE_COAT)) {
              this.Z_LTCSpecularLobe(this.data.coatNoV, this.data.coatRoughness, this.Minv);
              this.specular = pb.add(
                this.specular,
                pb.vec3(
                  pb.mul(
                    this.data.coatAlbedo,
                    integrate(this.Minv, this.data.coatNormal),
                    that.getRectSpecularScale(this)
                  )
                )
              );
            }
            if (that.featureUsed<boolean>(FEATURE_FUZZ)) {
              const ownNormal = that.fuzzHasNormal();
              this.$l.fuzzMinv = openPBRFuzzMatrix(
                this,
                ownNormal ? this.data.fuzzNoV : this.data.NoV,
                this.data.fuzzShape
              );
              this.specular = pb.add(
                this.specular,
                pb.mul(
                  this.data.fuzzAlbedo,
                  pb.mul(
                    integrate(this.fuzzMinv, ownNormal ? this.data.fuzzNormal : this.normal),
                    that.getRectSpecularScale(this)
                  )
                )
              );
            }
            this.$l.diffuse = pb.mul(
              this.data.diffuseAlbedo,
              integrate(pb.mat3(pb.vec3(1, 0, 0), pb.vec3(0, 1, 0), pb.vec3(0, 0, 1)), this.normal)
            );
            this.outColor = pb.add(
              this.outColor,
              pb.mul(
                this.colorIntensity.rgb,
                pb.mul(this.colorIntensity.a, this.falloff),
                pb.add(this.diffuse, this.specular)
              )
            );
          });
          if (that.featureUsed<boolean>(FEATURE_TRANSMISSION)) {
            // See directLighting. The light shines on the other side of the body.
            this.$l.exitPos = that.getExitPos(this, this.worldPos, this.data);
            if (!that.geometryThinWalled) {
              this.falloff = this.Z_LTCRectLightCorners(
                this.exitPos,
                this.posRange,
                this.axisX,
                this.axisY,
                this.p0,
                this.p1,
                this.p2,
                this.p3
              );
            }
            const height = (corner: PBShaderExp) =>
              pb.dot(pb.sub(corner, this.exitPos), this.normal) as PBShaderExp;
            this.$l.heights = pb.vec4(height(this.p0), height(this.p1), height(this.p2), height(this.p3));
            this.$if(
              pb.and(
                pb.greaterThan(this.falloff, 0),
                pb.lessThan(
                  pb.min(pb.min(this.heights.x, this.heights.y), pb.min(this.heights.z, this.heights.w)),
                  0
                )
              ),
              function () {
                const mirror = (corner: PBShaderExp, height: PBShaderExp) =>
                  pb.sub(corner, pb.mul(this.normal, pb.mul(height, 2)));
                this.$l.behindMinv = pb.mat3();
                this.Z_LTCSpecularLobe(this.data.NoV, pb.sqrt(this.data.transmissionAlpha), this.behindMinv);
                // The other way round, as they are in a mirror
                this.$l.behindShare = this.Z_LTCEvaluateRect(
                  this.normal,
                  this.viewVec,
                  this.exitPos,
                  this.behindMinv,
                  mirror(this.p0, this.heights.x),
                  mirror(this.p3, this.heights.w),
                  mirror(this.p2, this.heights.z),
                  mirror(this.p1, this.heights.y)
                ).x;
                this.outColor = pb.add(
                  this.outColor,
                  pb.mul(
                    this.colorIntensity.rgb,
                    pb.mul(this.colorIntensity.a, this.falloff),
                    this.data.transmitted,
                    pb.mul(this.behindShare, that.getRectSpecularScale(this))
                  )
                );
              }
            );
          }
          if (that.scattersInside()) {
            // For the body the light is as good as a distant one in the direction of the vector of its
            // irradiance
            this.$l.scatterPos = that.getScatterPos(
              this,
              this.worldPos,
              this.normal,
              this.data,
              (pos) => pb.sub(this.posRange.xyz, pos) as PBShaderExp
            );
            this.falloff = this.Z_LTCRectLightCorners(
              this.scatterPos,
              this.posRange,
              this.axisX,
              this.axisY,
              this.p0,
              this.p1,
              this.p2,
              this.p3
            );
            this.$if(pb.greaterThan(this.falloff, 0), function () {
              this.p0 = pb.normalize(pb.sub(this.p0, this.scatterPos));
              this.p1 = pb.normalize(pb.sub(this.p1, this.scatterPos));
              this.p2 = pb.normalize(pb.sub(this.p2, this.scatterPos));
              this.p3 = pb.normalize(pb.sub(this.p3, this.scatterPos));
              this.$l.gathered = pb.add(
                this.Z_LTCIntegrateEdgeVec(this.p0, this.p1),
                this.Z_LTCIntegrateEdgeVec(this.p1, this.p2),
                this.Z_LTCIntegrateEdgeVec(this.p2, this.p3),
                this.Z_LTCIntegrateEdgeVec(this.p3, this.p0)
              );
              this.$l.amount = pb.max(pb.length(this.gathered), 1e-6);
              this.outColor = pb.add(
                this.outColor,
                pb.mul(
                  this.colorIntensity.rgb,
                  pb.mul(this.colorIntensity.a, this.falloff, this.amount),
                  openPBRScatteredLight(
                    this,
                    pb.div(pb.dot(this.normal, this.gathered), this.amount),
                    this.data.scatteredAlbedo,
                    this.data.scatteredBack
                  )
                )
              );
            });
          }
        }
      );
      scope.$g[funcName](
        worldPos,
        normal,
        viewVec,
        surface,
        posRange,
        axisX.xyz,
        axisY.xyz,
        colorIntensity,
        outColor
      );
    }
    /** Where the light from behind that reaches the viewer enters the body */
    getExitPos(scope: PBInsideFunctionScope, worldPos: PBShaderExp, surface: PBShaderExp) {
      return (
        this.geometryThinWalled ? worldPos : scope.$builder.add(worldPos, surface.refractedPath)
      ) as PBShaderExp;
    }
    /**
     * Where a light shines on the body whose inside scatters it to the viewer: the side of the body that
     * faces the light, which for one from the side is half way through it. Other than the points of
     * calculateLitSide this one does not jump, which would show with a light that is close.
     *
     * @param direction - Gives a vector to the light from a point, of any length
     */
    getScatterPos(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      normal: PBShaderExp,
      surface: PBShaderExp,
      direction: (this: PBInsideFunctionScope, pos: PBShaderExp) => PBShaderExp
    ) {
      const pb = scope.$builder;
      scope.$l.middle = pb.add(worldPos, pb.mul(surface.refractedPath, 0.5));
      scope.$l.towardsLight = pb.dot(normal, pb.normalize(direction.call(scope, scope.middle)));
      return pb.sub(
        scope.middle,
        pb.mul(surface.refractedPath, pb.mul(scope.towardsLight, 0.5))
      ) as PBShaderExp;
    }
    /**
     * Where a light shines on the body that the viewer sees at a point of the surface: this point or,
     * for a light behind the body, the one on its other side. A light inside the body is seen through
     * the surface only. Leaves it in scope.litPos, and in scope.litSide whether the light is on the side
     * of the surface normal (1) or not (-1). scope.litNormal is the normal to take the offset of a shadow
     * lookup from: none for a light behind, where it is the largest there is, as the face the light
     * shines on is one of the casters and may be right next to the light, such as that of a lampshade.
     *
     * @param direction - Gives a vector to the light from a point, of any length
     */
    calculateLitSide(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      normal: PBShaderExp,
      surface: PBShaderExp,
      direction: (this: PBInsideFunctionScope, pos: PBShaderExp) => PBShaderExp
    ) {
      const pb = scope.$builder;
      scope.$l.litPos = worldPos;
      if (!this.geometryThinWalled) {
        scope.$l.exitPos = this.getExitPos(scope, worldPos, surface);
        scope.$if(pb.lessThan(pb.dot(normal, direction.call(scope, scope.exitPos)), 0), function () {
          this.litPos = this.exitPos;
        });
      }
      scope.$l.litSide = scope.$choice(
        pb.lessThan(pb.dot(normal, direction.call(scope, scope.litPos)), 0),
        pb.float(-1),
        pb.float(1)
      );
      scope.$l.litNormal = pb.mul(normal, pb.max(scope.litSide, 0));
    }
    /**
     * Where to look up the shadow on a body that lets light through. Leaves the point in scope.shadowPos
     * and in scope.shadowNormal the direction of its offset, see calculateLitSide.
     *
     * The light that a cloudy body scatters has been weakened by the body already, so that the body
     * must not shade itself as well: for it the point moves towards the light until it is outside. As
     * with other uses of shadow maps for the light inside of a body, such as Dachsbacher and Stamminger,
     * "Translucent Shadow Maps" (2003), whatever is closer than that counts as part of the body. How far
     * is the way through a sheet of the thickness of the body, which is long enough for most directions
     * through balls, boxes and cylinders as well.
     *
     * @param normal - Normal of the geometry
     * @param toLight - Direction to the light from worldPos, normalized
     * @param lightDistance - Distance to the light
     */
    calculateShadowPos(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      normal: PBShaderExp,
      surface: PBShaderExp,
      toLight: PBShaderExp,
      lightDistance: PBShaderExp
    ) {
      const pb = scope.$builder;
      scope.$l.toLight = toLight;
      scope.$l.facing = pb.dot(normal, scope.toLight);
      // On the side of the light only the edge needs it, where a shadow lookup is unreliable
      scope.$l.wayOut = pb.mul(
        surface.bodyThickness,
        pb.min(pb.div(1.1, pb.max(pb.neg(scope.facing), 0.001)), 3),
        pb.clamp(pb.sub(1, pb.mul(scope.facing, 5)), 0, 1)
      );
      scope.$l.shadowPos = pb.add(
        worldPos,
        pb.mul(scope.toLight, pb.min(scope.wayOut, pb.mul(lightDistance, 0.95)))
      );
      scope.$l.shadowNormal = scope.$choice(pb.greaterThan(scope.facing, 0.2), normal, scope.toLight);
    }
    /**
     * What is seen through the surface. Only the first light pass draws it, the others add their light
     * to it. Most of the time it goes straight to the output, see MeshMaterial.setSceneBehind.
     *
     * @returns vec3: what to add to the light from the surface, or null for nothing
     */
    getSceneBehind(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      viewVec: PBShaderExp,
      surface: PBShaderExp
    ): Nullable<PBShaderExp> {
      const pb = scope.$builder;
      const ctx = this.drawContext;
      if (ctx.sceneColorTexture && ctx.linearDepthTexture) {
        scope.$l.sceneBehind = openPBRSceneBehind(
          scope,
          worldPos,
          this.geometryThinWalled ? null : this.getExitPos(scope, worldPos, surface),
          this.specularAntiAliasing ? surface.sightAlpha : surface.transmissionAlpha,
          this.disperses()
            ? [
                pb.add(worldPos, surface.redPath) as PBShaderExp,
                pb.add(worldPos, surface.bluePath) as PBShaderExp
              ]
            : undefined
        );
        this.setSceneBehind(
          scope,
          pb.mul(scope.sceneBehind, surface.transmitted),
          pb.sub(pb.vec3(1), surface.transmitted)
        );
        return null;
      }
      // Where the scene is not drawn in this order, such as in reflections, the environment stands for it
      const envLight = ctx.env!.light.envLight;
      if (!ctx.drawEnvLight || !envLight.hasRadiance()) {
        return null;
      }
      // Straight on where the body has no thickness
      const radianceAlong = (path: PBShaderExp) =>
        envLight.getRadiance(
          scope,
          this.geometryThinWalled ? pb.neg(viewVec) : pb.normalize(pb.sub(path, pb.mul(viewVec, 1e-4))),
          pb.sqrt(surface.transmissionAlpha)
        )!;
      scope.$l.radianceBehind = radianceAlong(
        (this.geometryThinWalled ? viewVec : surface.refractedPath) as PBShaderExp
      );
      if (this.disperses()) {
        scope.radianceBehind = pb.vec3(
          radianceAlong(surface.redPath as PBShaderExp).r,
          scope.radianceBehind.g,
          radianceAlong(surface.bluePath as PBShaderExp).b
        );
      }
      return pb.mul(
        scope.radianceBehind,
        surface.transmitted,
        ShaderHelper.getEnvLightStrength(scope)
      ) as PBShaderExp;
    }
    /** The normal the base reflects its surroundings by */
    getReflectionNormal(normal: PBShaderExp, surface: PBShaderExp) {
      return (
        this.featureUsed<boolean>(FEATURE_ANISOTROPY) ? surface.reflectionNormal : normal
      ) as PBShaderExp;
    }
    /** Adds the light of the environment, the probes and the screen space effects */
    indirectLighting(
      scope: PBInsideFunctionScope,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      surface: PBShaderExp,
      outColor: PBShaderExp,
      outRoughness?: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const ctx = this.drawContext;
      const funcName = outRoughness ? 'Z_openPBRIndirectLight_R' : 'Z_openPBRIndirectLight';
      pb.func(
        funcName,
        [
          pb.vec3('normal'),
          pb.vec3('viewVec'),
          that.getSurfaceStruct(scope)('data'),
          pb.vec3('outColor').inout(),
          ...(outRoughness ? [pb.vec4('outRoughness').out()] : [])
        ],
        function () {
          const coated = that.featureUsed<boolean>(FEATURE_COAT);
          const fuzzy = that.featureUsed<boolean>(FEATURE_FUZZ);
          // What screen space reflections weight the radiance they find with. They resolve one
          // lobe: the more coat there is the more they belong to it rather than to the surface
          // below, whose reflection of the environment is then added here.
          this.$l.specularWeight = this.data.specularAlbedo;
          if (coated) {
            this.$l.coatSpecularWeight = this.data.coatAlbedo;
          }
          const writeReflection = function (this: PBInsideFunctionScope) {
            if (outRoughness) {
              this.outRoughness = coated
                ? pb.vec4(
                    pb.add(
                      pb.mul(this.specularWeight, pb.sub(1, this.data.coatWeight)),
                      pb.vec3(this.coatSpecularWeight)
                    ),
                    pb.mix(this.data.roughness, this.data.coatRoughness, this.data.coatWeight)
                  )
                : pb.vec4(this.specularWeight, this.data.roughness);
            }
          };
          const envLight = ctx.env!.light.envLight;
          if (!ctx.drawEnvLight || (!envLight.hasRadiance() && !envLight.hasIrradiance())) {
            writeReflection.call(this);
            return;
          }
          this.$l.bodyAlbedo = that.scattersInside()
            ? pb.add(this.data.diffuseAlbedo, this.data.scatteredAlbedo)
            : this.data.diffuseAlbedo;
          const { probes, ambientOcclusion, diffuseOcclusion, specularOcclusion, skySpecularOcclusion } =
            that.prepareIndirectLighting(
              this,
              this.normal,
              this.viewVec,
              this.data.roughness,
              fuzzy ? pb.add(this.bodyAlbedo, this.data.fuzzAlbedo) : this.bodyAlbedo
            );
          this.specularWeight = pb.mul(this.specularWeight, specularOcclusion);
          if (coated) {
            if (ambientOcclusion) {
              this.coatSpecularWeight = pb.mul(
                this.coatSpecularWeight,
                ShaderHelper.specularOcclusion(
                  this,
                  this.data.coatNoV,
                  this.data.coatRoughness,
                  ambientOcclusion
                )
              );
            }
            this.$l.coatSkyOcclusion = envLight.getSkySpecularOcclusion(
              this,
              this.data.coatNormal,
              this.data.coatNoV,
              this.data.coatRoughness,
              ctx,
              probes
            );
          }
          writeReflection.call(this);
          // Left to the reflections in screen space where they add it, see MeshMaterial.receivesSSR
          const ssrResolvesSpecular = !!outRoughness && that.receivesSSR(ctx, that.pass);
          if (ssrResolvesSpecular && probes) {
            that.setSSRSpecularOcclusion(
              this,
              coated
                ? pb.mix(skySpecularOcclusion, this.coatSkyOcclusion, this.data.coatWeight)
                : skySpecularOcclusion
            );
          }
          if (envLight.hasRadiance() && (coated || !ssrResolvesSpecular)) {
            const addReflection = function (
              this: PBInsideFunctionScope,
              normal: PBShaderExp,
              roughness: PBShaderExp,
              weight: PBShaderExp,
              skyOcclusion: PBShaderExp
            ) {
              this.outColor = pb.add(
                this.outColor,
                pb.mul(
                  envLight.getRadiance(this, pb.reflect(pb.neg(this.viewVec), normal), roughness)!,
                  weight,
                  pb.mul(
                    ShaderHelper.getEnvLightStrength(this),
                    ShaderHelper.getEnvLightSpecularStrength(this),
                    skyOcclusion
                  )
                )
              );
            };
            addReflection.call(
              this,
              that.getReflectionNormal(this.normal, this.data),
              this.data.roughness,
              ssrResolvesSpecular ? pb.mul(this.specularWeight, this.data.coatWeight) : this.specularWeight,
              skySpecularOcclusion
            );
            if (coated && !ssrResolvesSpecular) {
              addReflection.call(
                this,
                this.data.coatNormal,
                this.data.coatRoughness,
                pb.vec3(this.coatSpecularWeight),
                this.coatSkyOcclusion
              );
            }
          }
          if (envLight.hasIrradiance()) {
            // Carries the strength of the environment already
            this.$l.irradiance = envLight.getIrradiance(this, this.normal, ctx, probes?.irradiance);
            this.$l.scattered = pb.mul(this.bodyAlbedo, this.irradiance);
            if (fuzzy) {
              // Its lobe is wide enough for the irradiance to stand for the light it gathers
              this.scattered = pb.add(
                this.scattered,
                pb.mul(
                  this.data.fuzzAlbedo,
                  that.fuzzHasNormal()
                    ? envLight.getIrradiance(this, this.data.fuzzNormal, ctx)
                    : this.irradiance
                )
              );
            }
            this.outColor = pb.add(this.outColor, pb.mul(this.scattered, diffuseOcclusion));
            if (that.scattersInside()) {
              this.outColor = pb.add(
                this.outColor,
                pb.mul(
                  this.data.scatteredBack,
                  envLight.getIrradiance(this, pb.neg(this.normal) as PBShaderExp, ctx)
                )
              );
            }
          }
        }
      );
      if (outRoughness) {
        scope.$g[funcName](normal, viewVec, surface, outColor, outRoughness);
      } else {
        scope.$g[funcName](normal, viewVec, surface, outColor);
      }
    }
    PBRLight(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      albedo: PBShaderExp,
      TBN: PBShaderExp,
      outRoughness?: PBShaderExp,
      outNormal?: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = `Z_openPBRLight${outRoughness ? '_R' : ''}${outNormal ? '_N' : ''}`;
      const baseLightPass = !that.drawContext.lightBlending;
      pb.func(
        funcName,
        [
          pb.vec3('worldPos'),
          pb.vec3('normal'),
          pb.mat3('TBN'),
          pb.vec3('viewVec'),
          pb.vec4('albedo'),
          ...(outRoughness ? [pb.vec4('outRoughness').out()] : []),
          ...(outNormal ? [pb.vec3('outNormal').out()] : [])
        ],
        function () {
          const coated = that.featureUsed<boolean>(FEATURE_COAT);
          this.$l.surface = that.getSurface(this, this.albedo, this.normal, this.viewVec, this.TBN);
          if (outNormal) {
            const baseNormal = that.getReflectionNormal(this.normal, this.surface);
            this.outNormal = coated
              ? pb.normalize(pb.mix(baseNormal, this.surface.coatNormal, this.surface.coatWeight))
              : baseNormal;
          }
          this.$l.lightingColor = pb.vec3(0);
          if (baseLightPass) {
            this.lightingColor = that.calculateEmissiveColor(this);
            if (that.hasLayersOnTop()) {
              this.lightingColor = pb.mul(this.lightingColor, this.surface.emissionScale);
            }
            that.indirectLighting(
              this,
              this.normal,
              this.viewVec,
              this.surface,
              this.lightingColor,
              outRoughness ? this.outRoughness : undefined
            );
            if (that.featureUsed<boolean>(FEATURE_TRANSMISSION)) {
              const behind = that.getSceneBehind(this, this.worldPos, this.viewVec, this.surface);
              if (behind) {
                this.lightingColor = pb.add(this.lightingColor, behind);
              }
            }
          }
          const transmissive = that.featureUsed<boolean>(FEATURE_TRANSMISSION);
          that.forEachLight(this, function (type, posRange, dirCutoff, colorIntensity, extra, shadow) {
            const rectLight = function (this: PBInsideFunctionScope) {
              if (transmissive && shadow) {
                that.calculateLitSide(
                  this,
                  this.worldPos,
                  this.normal,
                  this.surface,
                  (pos) => pb.sub(posRange.xyz, pos) as PBShaderExp
                );
                if (that.scattersInside()) {
                  this.$l.lightVec = pb.sub(posRange.xyz, this.worldPos);
                  this.$l.lightDistance = pb.max(pb.length(this.lightVec), 1e-5);
                  that.calculateShadowPos(
                    this,
                    this.worldPos,
                    this.TBN[2],
                    this.surface,
                    pb.div(this.lightVec, this.lightDistance) as PBShaderExp,
                    this.lightDistance
                  );
                }
              }
              const moved = shadow && that.scattersInside();
              const rectColorIntensity = that.calculateShadowedRectLight(
                this,
                moved ? this.shadowPos : transmissive && shadow ? this.litPos : this.worldPos,
                transmissive && shadow ? this.litNormal : this.normal,
                moved
                  ? this.shadowNormal
                  : transmissive && shadow
                    ? pb.mul(this.TBN[2], this.litSide)
                    : this.TBN[2],
                posRange,
                colorIntensity,
                !!shadow
              );
              that.directRectLight(
                this,
                this.worldPos,
                this.normal,
                this.viewVec,
                this.surface,
                posRange,
                dirCutoff,
                extra,
                rectColorIntensity,
                this.lightingColor
              );
            };
            const punctualLight = function (this: PBInsideFunctionScope) {
              this.$l.diffuseScale = pb.float(1);
              this.$l.specularScale = pb.float(1);
              this.$l.sourceRadiusFactor = pb.float(0);
              if (transmissive) {
                that.calculateLitSide(this, this.worldPos, this.normal, this.surface, function (pos) {
                  return that.calculateLightDirection(
                    this,
                    type,
                    pos,
                    posRange,
                    dirCutoff,
                    extra,
                    true
                  ) as PBShaderExp;
                });
              }
              const litPos = transmissive ? this.litPos : this.worldPos;
              if (that.lightTypeUsed(LIGHT_TYPE_POINT)) {
                this.$if(pb.equal(type, LIGHT_TYPE_POINT), function () {
                  this.diffuseScale = extra.x;
                  this.specularScale = extra.y;
                  this.sourceRadiusFactor = pb.div(
                    extra.z,
                    pb.max(pb.distance(posRange.xyz, litPos), 0.0001)
                  );
                });
              }
              this.$l.lightAtten = that.calculateLightAttenuation(
                this,
                type,
                litPos,
                posRange,
                dirCutoff,
                extra,
                true
              );
              this.$l.lightDir = that.calculateLightDirection(
                this,
                type,
                litPos,
                posRange,
                dirCutoff,
                extra,
                true
              );
              this.$l.lightColor = pb.mul(colorIntensity.rgb, colorIntensity.a, this.lightAtten);
              const scatters = that.scattersInside();
              if (scatters) {
                const directionFrom = (pos: PBShaderExp) =>
                  that.calculateLightDirection(
                    this,
                    type,
                    pos,
                    posRange,
                    dirCutoff,
                    extra,
                    true
                  ) as PBShaderExp;
                this.$l.scatterPos = that.getScatterPos(
                  this,
                  this.worldPos,
                  this.normal,
                  this.surface,
                  directionFrom
                );
                this.$l.scatterDir = directionFrom(this.scatterPos);
                this.$l.scatterColor = pb.mul(
                  colorIntensity.rgb,
                  colorIntensity.a,
                  that.calculateLightAttenuation(
                    this,
                    type,
                    this.scatterPos,
                    posRange,
                    dirCutoff,
                    extra,
                    true
                  )
                );
              }
              if (shadow) {
                this.$l.shadowNoL = pb.clamp(
                  pb.dot(transmissive ? this.litNormal : this.normal, this.lightDir),
                  0,
                  1
                );
                if (scatters) {
                  that.calculateShadowPos(
                    this,
                    this.worldPos,
                    this.TBN[2],
                    this.surface,
                    that.calculateLightDirection(
                      this,
                      type,
                      this.worldPos,
                      posRange,
                      dirCutoff,
                      extra,
                      true
                    ) as PBShaderExp,
                    this.$choice(
                      pb.equal(type, LIGHT_TYPE_DIRECTIONAL),
                      pb.float(1e10),
                      pb.distance(posRange.xyz, this.worldPos)
                    )
                  );
                }
                this.$l.lightPassed = that.calculateShadow(
                  this,
                  scatters ? this.shadowPos : litPos,
                  scatters
                    ? this.shadowNormal
                    : transmissive
                      ? pb.mul(this.TBN[2], this.litSide)
                      : this.TBN[2],
                  this.shadowNoL
                );
                this.lightColor = pb.mul(this.lightColor, this.lightPassed);
                if (scatters) {
                  this.scatterColor = pb.mul(this.scatterColor, this.lightPassed);
                }
              }
              that.directLighting(
                this,
                this.lightDir,
                this.lightColor,
                this.normal,
                this.viewVec,
                this.surface,
                this.diffuseScale,
                this.specularScale,
                this.sourceRadiusFactor,
                this.lightingColor,
                scatters ? this.scatterDir : undefined,
                scatters ? this.scatterColor : undefined
              );
            };
            that.branchOnRectLight(this, type, rectLight, punctualLight);
          });
          this.$return(this.lightingColor);
        }
      );
      return scope.$g[funcName](
        worldPos,
        normal,
        TBN,
        viewVec,
        albedo,
        ...(outRoughness ? [outRoughness] : []),
        ...(outNormal ? [outNormal] : [])
      ) as PBShaderExp;
    }
  } as unknown as T & { new (...args: any[]): IMixinOpenPBR };
  FEATURE_DIFFUSE_ROUGHNESS = cls.defineFeature();
  FEATURE_ANISOTROPY = cls.defineFeature();
  FEATURE_THIN_FILM = cls.defineFeature();
  FEATURE_COAT = cls.defineFeature();
  FEATURE_COAT_COLOR = cls.defineFeature();
  FEATURE_FUZZ = cls.defineFeature();
  FEATURE_TRANSMISSION = cls.defineFeature();
  FEATURE_THIN_WALLED = cls.defineFeature();
  FEATURE_SCATTER = cls.defineFeature();
  FEATURE_DISPERSION = cls.defineFeature();
  return cls;
}
