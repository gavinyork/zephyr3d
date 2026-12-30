import { linearToGamma } from '../shaders/misc';
import type { AtmosphereParams } from '../shaders';
import {
  getDefaultAtmosphereParams,
  getAerialPerspectiveLut,
  getAtmosphereParamsStruct,
  getSkyViewLut,
  getTransmittanceLut,
  getMultiScatteringLut,
  renderAtmosphereLUTs,
  renderAtmosphereViewLUTs,
  rayIntersectSphere,
  transmittanceToSky,
  MIN_OBSERVER_ALTITUDE,
  skyBox,
  smoothNoise3D,
  createTransmittanceLutProgram,
  createMultiScatteringLutProgram,
  createSkyViewLutProgram,
  createAPLutProgram,
  atmosphereLUTRendered
} from '../shaders';
import type { IDisposable, Immutable, Nullable } from '@zephyr3d/base';
import { Disposable, DRef, objectKeys, Vector3 } from '@zephyr3d/base';
import {
  CubeFace,
  DEPTH_COMPARE_DEFAULT,
  DEPTH_COMPARE_FARTHER,
  DEPTH_FARTHEST,
  Matrix4x4,
  Vector2,
  Vector4
} from '@zephyr3d/base';
import { Primitive } from './primitive';
import { BoxShape } from '../shapes';
import type { Camera } from '../camera/camera';
import { prefilterCubemap } from '../utility/pmrem';
import type { DirectionalLight } from '../scene';
import type { BaseTexture, GPUDataBuffer, Texture2D } from '@zephyr3d/device';
import type {
  AbstractDevice,
  BindGroup,
  FrameBuffer,
  GPUProgram,
  RenderStateSet,
  TextureCube,
  TextureFormat,
  VertexLayout
} from '@zephyr3d/device';
import type { DrawContext } from './drawable';
import { ShaderHelper } from '../material/shader/helper';
import { PHYSICAL_BAKE_EXPOSURE } from '../utility/physical';
import { fetchSampler } from '../utility/misc';
import { CubemapSHProjector } from '../utility/shprojector';
import { Fog, uniformSphereSamples } from '../values';
import type { HeightFogParams } from '../shaders/fog';
import {
  calculateFog,
  getDefaultHeightFogParams,
  getHeightFogParamsStruct,
  MAX_FOG_HEIGHT
} from '../shaders/fog';
import { getDevice, getEngine } from '../app/api';
import { drawFullscreenQuad } from './fullscreenquad';
import { panoramaToCubemap } from '../utility/panorama';
import type { CloudMode, VolumetricCloudDebugView } from './volumetric_cloud/volumetric_cloud';
import { VolumetricCloud } from './volumetric_cloud/volumetric_cloud';
import { VolumetricCloudResources } from './volumetric_cloud/resources';
import { drawVolumetricCloudDebug } from './volumetric_cloud/debug_view';
import { VolumetricCloudSkyCache } from './volumetric_cloud/sky_cache';
import { VolumetricCloudShadowMap } from './volumetric_cloud/cloud_shadow';
import { cloudCacheEncode } from './volumetric_cloud/cloud_common';
import { PerspectiveCamera } from '../camera';
import type { VolumetricFogQuality } from './volumetric_fog/fog_grid';
import type { VolumetricFogDebugOutput, VolumetricFogResult } from './volumetric_fog/fog_sampling';
import {
  compositeVolumetricFog,
  declareVolumetricFogUniforms,
  UNIFORM_NAME_VOLUMETRIC_FOG,
  UNIFORM_NAME_VOLUMETRIC_FOG_PARAMS,
  volumetricFogExcludeDistance
} from './volumetric_fog/fog_sampling';
import { VolumetricFogRenderer } from './volumetric_fog/volumetric_fog';
import { declareFogSkyLight, FOG_SKY_SH, FOG_SKY_WINDOW } from './volumetric_fog/fog_sky';
import type { LocalFogVolumeSkyMode, LocalFogVolumeViewData } from './local_fog_volume/lfv_shaders';
import {
  compositeLocalFogVolumes,
  declareLocalFogVolumeTiles,
  declareLocalFogVolumeUniforms,
  LFV_FOG_PASS_SKY_NAMES,
  localFogVolumeContribution,
  localFogVolumeHeightFogClearing,
  localFogVolumeTileMask,
  setLocalFogVolumeTiles,
  setLocalFogVolumeUniforms
} from './local_fog_volume/lfv_shaders';
import { LocalFogVolumeTiles } from './local_fog_volume/lfv_tiles';

/**
 * Type of sky
 *
 * @remarks
 * none - Sky will not be rendered
 * color - Sky will be rendered with a solid color.
 * skybox - Sky will be rendered as box using a preloaded cube texture.
 * scatter - Render dynamic sky with atmospheric scattering.
 *
 * @public
 */
export type SkyType = 'image' | 'skybox' | 'scatter' | 'none';

/**
 * Type of fog
 * @public
 */
export type FogType = 'height_fog' | 'none';

const fogTypeMap: Record<FogType, number> = {
  height_fog: Fog.FOG_TYPE_HEIGHT,
  none: Fog.FOG_TYPE_NONE
};

const defaultSkyWorldMatrix = Matrix4x4.identity();
const SKY_OUTPUT_MAX = 64512 * 0.5;
/** Volumetric clouds give way to procedural ones this far below the cloud base, in meters */
const VOLUMETRIC_CLOUD_CEILING_MARGIN = 500;

/**
 * The sky renderer
 * @public
 */
export class SkyRenderer extends Disposable {
  /**
   * @internal
   * Fixed exposure the physical sky bake is stored at. See {@link PHYSICAL_BAKE_EXPOSURE}.
   */
  static readonly PHYSICAL_BAKE_EXPOSURE = PHYSICAL_BAKE_EXPOSURE;
  /**
   * @internal
   *
   * Reference-exposure anchor previously used to lift authored fog colors into photometric space.
   *
   * @deprecated Physical fog now derives its luminance from `EnvLightWrapper.intensity`, mirroring
   * Filament, which scales fog color by `iblLuminance`. Retained only because it documents the
   * Sunny-16 equivalence: 38,400 = 1 / exposure(f/16, 1/125s, ISO 100).
   */
  static readonly FOG_PHYSICAL_LUMINANCE = 38400;
  /**
   * @internal
   *
   * Direct-sun transmittance floor under full cloud cover. Heavy overcast leaves only a few
   * percent of direct sunlight; keeping a small non-zero floor lets shadows fade out smoothly
   * instead of snapping off.
   */
  static readonly CLOUD_SUN_MIN_TRANSMITTANCE = 0.05;
  private static readonly _skyCamera = (() => {
    return new PerspectiveCamera(null, Math.PI * 0.5, 1, 20, 1);
  })();
  private static transmittanceLutProgram: Nullable<GPUProgram> = null;
  private static multiScatteringLutProgram: Nullable<GPUProgram> = null;
  private static skyViewLutProgram: Nullable<GPUProgram> = null;
  private static APLutProgram: Nullable<GPUProgram> = null;
  private static readonly _programSky: Partial<Record<SkyType, GPUProgram>> = {};
  private static _programDistantLight: Nullable<GPUProgram> = null;
  private static _programFog: Nullable<GPUProgram> = null;
  private static _programFogNoDepth: Nullable<GPUProgram> = null;
  private static _programFogVolumetric: Nullable<GPUProgram> = null;
  /** Fog programs that composite the local fog volumes, see _getLocalFogKey */
  private static readonly _programsFogLocal: Map<string, GPUProgram> = new Map();
  private static _vertexLayout: Nullable<VertexLayout> = null;
  private static _primitiveSky: Nullable<Primitive> = null;
  private static _primitiveDistantLight: Nullable<Primitive> = null;
  private static _renderStatesSky: Nullable<RenderStateSet> = null;
  private static _renderStatesSkyNoDepthTest: Nullable<RenderStateSet> = null;
  private static _renderStatesFog: Nullable<RenderStateSet> = null;
  private static _renderStatesFogScatter: Nullable<RenderStateSet> = null;
  private static _renderStatesDistantLight: Nullable<RenderStateSet> = null;
  private static _defaultSkyImage: DRef<Texture2D> = new DRef();
  private _skyType: SkyType;
  private readonly _skyColor: Vector4;
  private readonly _skyImage: DRef<Texture2D>;
  private _bakedSkyboxDirty: boolean;
  private _bakedSkyboxTextureSize: number;
  private _skyboxTextureSize: number;
  private readonly _skyboxTexture: DRef<TextureCube>;
  private readonly _bakedSkyboxTexture: DRef<TextureCube>;
  private readonly _bakedSkyboxFrameBuffer: DRef<FrameBuffer>;
  private readonly _radianceMap: DRef<TextureCube>;
  private readonly _radianceFrameBuffer: DRef<FrameBuffer>;
  private readonly _irradianceSH: DRef<GPUDataBuffer>;
  private readonly _irradianceSHFB: DRef<FrameBuffer>;
  /**
   * Targets of a time-sliced rebake, swapped with the baked skybox, the radiance map and the
   * irradiance SH once it completes, so lighting never reads a half-updated environment.
   */
  private readonly _captureTexture: DRef<TextureCube>;
  private readonly _captureFrameBuffer: DRef<FrameBuffer>;
  private readonly _radianceMapWork: DRef<TextureCube>;
  private readonly _radianceFrameBufferWork: DRef<FrameBuffer>;
  private readonly _irradianceSHFBWork: DRef<FrameBuffer>;
  /**
   * A gradual change (cloud round, 2D cloud wind, the sun or the observer moving) asks for a
   * time-sliced rebake
   */
  private _bakedSkyboxGradual: boolean;
  /** Step of the time-sliced rebake in flight, -1 when idle */
  private _sliceState: number;
  /** Frame the time-sliced rebake last advanced in, so several views advance it once */
  private _sliceFrame: number;
  /** Whether the time-sliced rebake in flight updates the scene IBL */
  private _sliceUpdatesIBL: boolean;
  private readonly _skyDistantLightLut: DRef<FrameBuffer>;
  private readonly _irradianceFrameBuffer: DRef<FrameBuffer>;
  private readonly _radianceMapWidth: number;
  private readonly _atmosphereParams: AtmosphereParams;
  private _atmosphereExposure: number;
  private _lowerHemisphereIsBlack: boolean;
  private _physicalSunDisk: boolean;
  /** Observer local up (planet center to observer) of the current frame, in world space. */
  private readonly _observerUp: Vector3;
  /** Observer altitude and local up the IBL was last baked at; altitude < 0 when never baked. */
  private _bakedObserverAltitude: number;
  private readonly _bakedObserverUp: Vector3;
  private _rebakeAltitudeRatio: number;
  private _rebakeAngle: number;
  private _fogType: FogType;
  private readonly _heightFogParams: HeightFogParams;
  private _volumetricFog: boolean;
  private _volumetricFogQuality: VolumetricFogQuality;
  private _volumetricFogScatteringDistribution: number;
  private readonly _volumetricFogAlbedo: Vector3;
  private readonly _volumetricFogEmissive: Vector3;
  private _volumetricFogExtinctionScale: number;
  private _volumetricFogViewDistance: number;
  private _volumetricFogStartDistance: number;
  private _volumetricFogNearFadeInDistance: number;
  private _volumetricFogSkyLightIntensity: number;
  private _volumetricFogDebug: VolumetricFogDebugOutput;
  private _cameraCutCount: number;
  private _cloudy: number;
  private _cloudIntensity: number;
  private _cloudMode: CloudMode;
  private readonly _volumetricCloud: VolumetricCloud;
  private readonly _volumetricCloudResources: VolumetricCloudResources;
  private readonly _volumetricCloudCache: VolumetricCloudSkyCache;
  private readonly _cloudShadowMap: VolumetricCloudShadowMap;
  /** The sky view and aerial perspective LUTs of this frame wait for the cloud shadow map */
  private _viewLUTsDeferred: boolean;
  /** On surface strength of the cloud shadow map of the last update, 0 when it was not traced */
  private _cloudShadowSurfaceStrength: number;
  /** Volumetric clouds drawn this frame: requested, supported and the observer below the layer */
  private _volumetricActive: boolean;
  private readonly _bindgroupSkyVolumetric: DRef<BindGroup>;
  private static _programSkyVolumetric: Nullable<GPUProgram> = null;
  private readonly _bindgroupSkyNoCloud: DRef<BindGroup>;
  private static _programSkyNoCloud: Nullable<GPUProgram> = null;
  private static _volumetricAltitudeWarned = false;
  private _cloudDebugView: VolumetricCloudDebugView;
  private _cloudDebugSlice: number;
  private _cloudDebugChannel: number;
  private static _volumetricFallbackWarned = false;
  private _debugAerialPerspective: number;
  private readonly _wind: Vector2;
  private readonly _skyboxRotation: Vector3;
  private _skyWorldMatrix: Matrix4x4;
  private readonly _lastSunDir: Vector3;
  private readonly _lastSunColor: Vector4;
  private _panoramaAsset: string;
  private readonly _shProjector: CubemapSHProjector;
  private readonly _shWindowWeights: Vector3;
  private _radianceConvSamples: number;
  private _irradianceConvSamples: number;
  private readonly _bindgroupDistantLight: Nullable<DRef<BindGroup>> = null;
  private _bindgroupSky: Partial<Record<SkyType, DRef<BindGroup>>> = {};
  private readonly _bindgroupFog: Nullable<DRef<BindGroup>> = null;
  private readonly _bindgroupFogNoDepth: Nullable<DRef<BindGroup>> = null;
  private readonly _bindgroupFogVolumetric: Nullable<DRef<BindGroup>> = null;
  private readonly _bindgroupsFogLocal: Map<string, DRef<BindGroup>> = new Map();
  private _format: Nullable<TextureFormat>;
  /**
   * @internal Scale lifting the authored 0..1 height-fog colors into the pre-exposed space for the
   * current frame (1 in legacy, `EnvLightWrapper.intensity * cameraExposure` in physical).
   */
  private _fogLuminanceScale: number;
  /**
   * @internal Ratio converting the fog shader's atmosphere-derived LUT samples from the fixed bake
   * exposure to the live one (1 in legacy).
   */
  private _fogPreExposure: number;
  /**
   * What the sky view and aerial perspective LUTs are multiplied by to the bake exposure: they are
   * drawn at the frame's pre-exposure, see renderAtmosphereLUTs. 1 in legacy.
   */
  private _viewLutScale: number;
  /** @internal Cubemap latched in update() for the height fog sky light term. */
  private _fogSkyLightCubemap: Nullable<TextureCube>;
  /**
   * Creates an instance of SkyRenderer
   */
  constructor() {
    super();
    this._skyType = 'scatter';
    this._skyColor = new Vector4(0, 0, 0, 1);
    this._skyImage = new DRef();
    this._skyboxTexture = new DRef();
    this._skyboxTextureSize = 1024;
    this._bakedSkyboxTexture = new DRef();
    this._bakedSkyboxFrameBuffer = new DRef();
    this._bakedSkyboxDirty = true;
    this._bakedSkyboxTextureSize = 256;
    this._radianceMap = new DRef();
    this._radianceFrameBuffer = new DRef();
    this._radianceMapWidth = 128;
    this._irradianceSH = new DRef();
    this._irradianceSHFB = new DRef();
    this._captureTexture = new DRef();
    this._captureFrameBuffer = new DRef();
    this._radianceMapWork = new DRef();
    this._radianceFrameBufferWork = new DRef();
    this._irradianceSHFBWork = new DRef();
    this._bakedSkyboxGradual = false;
    this._sliceState = -1;
    this._sliceFrame = -1;
    this._sliceUpdatesIBL = false;
    this._skyDistantLightLut = new DRef();
    this._irradianceFrameBuffer = new DRef();
    this._atmosphereParams = getDefaultAtmosphereParams();
    this._atmosphereExposure = 1;
    this._lowerHemisphereIsBlack = true;
    this._physicalSunDisk = false;
    this._observerUp = Vector3.axisPY();
    this._bakedObserverAltitude = -1;
    this._bakedObserverUp = Vector3.axisPY();
    this._rebakeAltitudeRatio = 0.05;
    this._rebakeAngle = 0.5;
    this._debugAerialPerspective = 0;
    this._fogType = 'height_fog';
    this._heightFogParams = getDefaultHeightFogParams();
    this._volumetricFog = false;
    this._volumetricFogQuality = 'high';
    this._volumetricFogScatteringDistribution = 0.2;
    this._volumetricFogAlbedo = new Vector3(1, 1, 1);
    this._volumetricFogEmissive = new Vector3(0, 0, 0);
    this._volumetricFogExtinctionScale = 1;
    this._volumetricFogViewDistance = 60;
    this._volumetricFogStartDistance = 0;
    this._volumetricFogNearFadeInDistance = 0;
    this._volumetricFogSkyLightIntensity = 1;
    this._volumetricFogDebug = 'none';
    this._cameraCutCount = 0;
    this._cloudy = 0.45;
    this._cloudIntensity = 15;
    this._cloudMode = 'volumetric';
    this._volumetricCloud = new VolumetricCloud();
    this._volumetricCloudResources = new VolumetricCloudResources();
    this._volumetricCloudCache = new VolumetricCloudSkyCache();
    this._cloudShadowMap = new VolumetricCloudShadowMap();
    this._viewLUTsDeferred = false;
    this._cloudShadowSurfaceStrength = 0;
    this._volumetricActive = false;
    this._bindgroupSkyVolumetric = new DRef();
    this._bindgroupSkyNoCloud = new DRef();
    this._cloudDebugView = 'none';
    this._cloudDebugSlice = 0;
    this._cloudDebugChannel = 0;
    this._wind = new Vector2(0, 0);
    this._skyboxRotation = new Vector3(0, 0, 0);
    this._skyWorldMatrix = defaultSkyWorldMatrix;
    // Copied: without a sun light _getSunDir returns the shared ShaderHelper.defaultSunDir, which
    // update() would otherwise overwrite with the last scene's sun direction.
    this._lastSunDir = new Vector3(SkyRenderer._getSunDir(null));
    this._lastSunColor = SkyRenderer._getSunColor(null);
    this._panoramaAsset = '';
    this._shProjector = new CubemapSHProjector(10000);
    this._shWindowWeights = new Vector3(1, 0.8, 0.6);
    this._radianceConvSamples = 64;
    this._irradianceConvSamples = 256;
    this._bindgroupDistantLight = new DRef();
    this._bindgroupSky = {};
    this._bindgroupFog = new DRef();
    this._bindgroupFogNoDepth = new DRef();
    this._bindgroupFogVolumetric = new DRef();
    this._format = null;
    this._fogLuminanceScale = 1;
    this._fogPreExposure = 1;
    this._viewLutScale = 1;
    this._fogSkyLightCubemap = null;
  }
  /** @internal */
  getHash(_ctx: DrawContext) {
    return `${this.skyType}:${this.fogType}`;
  }
  /**
   * Gets the preferred environment texture format.
   */
  get envTextureFormat() {
    if (!this._format) {
      const texCaps = getDevice().getDeviceCaps().textureCaps;
      this._format = texCaps.getTextureFormatInfo('rg11b10uf')?.renderable
        ? 'rg11b10uf'
        : texCaps.supportHalfFloatColorBuffer && texCaps.supportLinearHalfFloatTexture
          ? 'rgba16f'
          : 'rgba32f';
    }
    return this._format;
  }
  /** Which type of the sky should be rendered */
  get skyType() {
    return this._skyType;
  }
  set skyType(val) {
    if (val !== this._skyType) {
      this._skyType = val;
      this.invalidate();
    }
  }
  /** @internal */
  get panoramaTextureAsset() {
    return this._panoramaAsset;
  }
  /** @internal */
  set panoramaTextureAsset(id: string) {
    if (id !== this._panoramaAsset) {
      this._panoramaAsset = id ?? '';
      if (!this._panoramaAsset) {
        this.skyboxTexture = null;
        return;
      }
      this._updateSkyboxTexture();
    }
  }
  /** @internal */
  get skyboxTextureSize() {
    return this._skyboxTextureSize;
  }
  /** @internal */
  set skyboxTextureSize(size: number) {
    if (size !== this._skyboxTextureSize) {
      this._skyboxTextureSize = size;
      this._updateSkyboxTexture();
    }
  }
  /** Baked sky texture */
  getBakedSkyTexture(ctx: DrawContext) {
    if (this._bakedSkyboxDirty) {
      this.update(ctx);
    }
    return this._bakedSkyboxTexture.get()!;
  }
  /**
   * The color used when sky type is `image`
   */
  get skyColor(): Immutable<Vector4> {
    return this._skyColor;
  }
  set skyColor(val: Immutable<Vector4>) {
    if (!val.equalsTo(this._skyColor)) {
      this._skyColor.set(val);
      this.invalidate();
    }
  }
  /**
   * The image used when sky type is `image`
   */
  get skyImage() {
    return this._skyImage.get();
  }
  set skyImage(texture) {
    if (texture !== this._skyImage.get()) {
      this._skyImage.set(texture);
      this.invalidate();
    }
  }
  /**
   * Window weights for SH projection
   */
  get shWindowWeights(): Immutable<Vector3> {
    return this._shWindowWeights;
  }
  set shWindowWeights(weights: Immutable<Vector3>) {
    this._shWindowWeights.set(weights);
    this.invalidate();
  }
  /**
   * Sample count for radiance convolution
   */
  get radianceConvSamples() {
    return this._radianceConvSamples;
  }
  set radianceConvSamples(val) {
    if (val !== this._radianceConvSamples) {
      this._radianceConvSamples = val;
      this.invalidate();
    }
  }
  /**
   * Sample count for irradiance convolution
   */
  get irradianceConvSamples() {
    return this._irradianceConvSamples;
  }
  set irradianceConvSamples(val) {
    if (val !== this._irradianceConvSamples) {
      this._irradianceConvSamples = val;
      this.invalidate();
    }
  }
  /**
   * Distance covered by the aerial perspective LUT, in atmosphere meters (world distance times
   * {@link SkyRenderer.cameraHeightScale}). Beyond it aerial perspective no longer increases.
   */
  get aerialPerspectiveDistance() {
    return this._atmosphereParams.apDistance;
  }
  set aerialPerspectiveDistance(val) {
    if (val !== this._atmosphereParams.apDistance) {
      this._atmosphereParams.apDistance = val;
      this.invalidate();
    }
  }
  /**
   * Whether the environment lighting baked from the scattering sky sees black below the horizon.
   */
  get lowerHemisphereIsBlack() {
    return this._lowerHemisphereIsBlack;
  }
  set lowerHemisphereIsBlack(val: boolean) {
    if (val !== this._lowerHemisphereIsBlack) {
      this._lowerHemisphereIsBlack = val;
      this.invalidate();
    }
  }
  /**
   * Strength of the aerial perspective: scales the distance the atmosphere is integrated over
   * between the camera and the scene, so distant objects get hazier (>1) or clearer (<1). The sky
   * itself is unaffected.
   */
  get aerialPerspectiveViewDistanceScale() {
    return this._atmosphereParams.apViewDistanceScale;
  }
  set aerialPerspectiveViewDistanceScale(val: number) {
    val = Math.max(0, val);
    if (val !== this._atmosphereParams.apViewDistanceScale) {
      this._atmosphereParams.apViewDistanceScale = val;
    }
  }
  /**
   * Virtual distance of the aerial perspective: surfaces are hazed as if this many times farther
   * away. The sky and clouds are unaffected.
   *
   * @remarks
   * Lets the hills of a small scene fade into the sky like distant mountains. Unlike
   * {@link SkyRenderer.aerialPerspectiveViewDistanceScale}, which thickens the air along the true
   * line of sight and so turns far surfaces a flat grey, the line of sight itself is lengthened
   * and runs on through the air the sky is seen through, so far surfaces take on the sky's colour.
   * Unlike {@link SkyRenderer.cameraHeightScale} the camera stays at its altitude, which no
   * lengthening can square with every surface keeping its place on screen; see
   * {@link SkyRenderer.aerialPerspectiveStretchHeight} for how it is lengthened.
   * {@link SkyRenderer.aerialPerspectiveDistance} still counts true distances.
   */
  get aerialPerspectiveHorizontalScale() {
    return this._atmosphereParams.apHorizontalScale;
  }
  set aerialPerspectiveHorizontalScale(val: number) {
    this._atmosphereParams.apHorizontalScale = Math.max(0.01, val);
  }
  /**
   * Altitude in atmosphere meters (world height times {@link SkyRenderer.cameraHeightScale}) that
   * a line of sight lengthened by {@link SkyRenderer.aerialPerspectiveHorizontalScale} levels off
   * towards. Default 2000.
   *
   * @remarks
   * A line of sight rising from the camera is lengthened along itself, as the pixel sees it, so
   * its rise grows by the same factor and the tops of hills thin out like those of high mountains;
   * nearing this altitude it levels off, so they do not climb out of the atmosphere. One falling
   * from the camera is lengthened along the ground, ending at the altitude of the surface, since
   * lengthened along itself it would sink under the ground. 0, or a camera above this altitude,
   * lengthens every line of sight along the ground.
   */
  get aerialPerspectiveStretchHeight() {
    return this._atmosphereParams.apStretchHeight;
  }
  set aerialPerspectiveStretchHeight(val: number) {
    this._atmosphereParams.apStretchHeight = Math.max(0, val);
  }
  /**
   * Distance from the camera where aerial perspective starts, in the same units as
   * {@link SkyRenderer.aerialPerspectiveDistance} (atmosphere meters). Nearer surfaces get no
   * atmospheric haze.
   */
  get aerialPerspectiveStartDepth() {
    return this._atmosphereParams.apStartDepth;
  }
  set aerialPerspectiveStartDepth(val: number) {
    this._atmosphereParams.apStartDepth = Math.max(0, val);
  }
  /** Atmosphere exposure */
  get atmosphereExposure() {
    return this._atmosphereExposure;
  }
  set atmosphereExposure(val) {
    if (val !== this._atmosphereExposure) {
      this._atmosphereExposure = val;
      this.invalidate();
    }
  }
  /**
   * Color of the virtual planet ground of the scattering sky.
   *
   * @remarks
   * Shown below the horizon where no scene geometry covers the sky, lit by the sun through the
   * atmosphere, and bounced back into the sky as part of multiple scattering.
   */
  get groundAlbedo(): Immutable<Vector3> {
    return this._atmosphereParams.groundAlbedo;
  }
  set groundAlbedo(val: Immutable<Vector3>) {
    if (!val.equalsTo(this._atmosphereParams.groundAlbedo)) {
      this._atmosphereParams.groundAlbedo.set(val);
      this.invalidate();
    }
  }
  /**
   * Relative change of the observer altitude that re-bakes the environment lighting of the
   * scattering sky, e.g. 0.05 re-bakes after climbing or descending 5% (and at least 10 m).
   *
   * @remarks
   * The on-screen sky and aerial perspective follow the camera every frame; only the cached IBL
   * bake, which is expensive, waits for this threshold or {@link SkyRenderer.atmosphereRebakeAngle},
   * and is then re-baked over the next frames. A jump is re-baked at once through
   * {@link SkyRenderer.notifyCameraCut}.
   */
  get atmosphereRebakeAltitudeRatio() {
    return this._rebakeAltitudeRatio;
  }
  set atmosphereRebakeAltitudeRatio(val: number) {
    this._rebakeAltitudeRatio = Math.max(0, val);
  }
  /**
   * Angle in degrees the local vertical may turn, by travelling across the curved planet, before
   * the environment lighting of the scattering sky is re-baked. 0.5 degrees is about 55 km on Earth.
   */
  get atmosphereRebakeAngle() {
    return this._rebakeAngle;
  }
  set atmosphereRebakeAngle(val: number) {
    this._rebakeAngle = Math.max(0, val);
  }
  /**
   * Atmosphere meters per world unit.
   *
   * @remarks
   * The planet top sits at the world origin with its center straight below.
   * The camera position, scaled by this factor, places the observer in the
   * atmosphere: its altitude, and for large horizontal distances where on the
   * curved planet it stands. Aerial perspective distances are scaled the same way.
   */
  get cameraHeightScale() {
    return this._atmosphereParams.cameraHeightScale;
  }
  set cameraHeightScale(val) {
    if (val !== this._atmosphereParams.cameraHeightScale) {
      this._atmosphereParams.cameraHeightScale = val;
      this.invalidate();
    }
  }
  /** Height fog color */
  get heightFogColor(): Immutable<Vector3> {
    return this._heightFogParams.parameter1.xyz();
  }
  set heightFogColor(val: Immutable<Vector3>) {
    if (!val.equalsTo(this._heightFogParams.parameter1.xyz())) {
      this._heightFogParams.parameter1.set(val);
      this.invalidate();
    }
  }
  /** Height fog density */
  get heightFogDensity() {
    return this._heightFogParams.parameter2.x;
  }
  set heightFogDensity(val) {
    if (val !== this._heightFogParams.parameter2.x) {
      this._heightFogParams.parameter2.x = val;
      this.invalidate();
    }
  }
  /** Height fog falloff */
  get heightFogFalloff() {
    return this._heightFogParams.parameter1.w;
  }
  set heightFogFalloff(val) {
    if (val !== this._heightFogParams.parameter1.w) {
      this._heightFogParams.parameter1.w = val;
      this.invalidate();
    }
  }
  /** Height fog start height */
  get heightFogStartHeight() {
    return this._heightFogParams.parameter2.y;
  }
  set heightFogStartHeight(val) {
    if (val !== this._heightFogParams.parameter2.y) {
      this._heightFogParams.parameter2.y = val;
      this.invalidate();
    }
  }
  /** Height fog start distance */
  get heightFogStartDistance() {
    return this._heightFogParams.parameter2.z;
  }
  set heightFogStartDistance(val) {
    if (val !== this._heightFogParams.parameter2.z) {
      this._heightFogParams.parameter2.z = val;
      this.invalidate();
    }
  }
  /** Height fog end distance */
  get heightFogEndDistance() {
    return this._heightFogParams.parameter2.w;
  }
  set heightFogEndDistance(val) {
    if (val !== this._heightFogParams.parameter2.w) {
      this._heightFogParams.parameter2.w = val;
      this.invalidate();
    }
  }
  /** Height fog maximum opacity */
  get heightFogMaxOpacity() {
    return this._heightFogParams.parameter3.x;
  }
  set heightFogMaxOpacity(val) {
    if (val !== this._heightFogParams.parameter3.x) {
      this._heightFogParams.parameter3.x = val;
      this.invalidate();
    }
  }
  /** Height fog atmosphere contribution strength */
  get heightFogAtmosphereContribution() {
    return this._heightFogParams.parameter3.y;
  }
  set heightFogAtmosphereContribution(val) {
    if (val !== this._heightFogParams.parameter3.y) {
      this._heightFogParams.parameter3.y = val;
      this.invalidate();
    }
  }
  /** Height fog directional exponent */
  get heightFogDirExponent() {
    return this._heightFogParams.parameter3.w;
  }
  set heightFogDirExponent(val) {
    if (val !== this._heightFogParams.parameter3.w) {
      this._heightFogParams.parameter3.w = val;
      this.invalidate();
    }
  }
  /** Height fog directional inscattering color */
  get heightFogDirColor(): Immutable<Vector3> {
    return this._heightFogParams.parameter4.xyz();
  }
  set heightFogDirColor(val: Immutable<Vector3>) {
    if (!val.equalsTo(this._heightFogParams.parameter4.xyz())) {
      this._heightFogParams.parameter4.set(val);
      this.invalidate();
    }
  }
  /**
   * How much distant height fog takes the color of the environment behind it (0..1).
   */
  get heightFogSkyLightStrength() {
    return this._heightFogParams.skyLightStrength;
  }
  set heightFogSkyLightStrength(val) {
    if (val !== this._heightFogParams.skyLightStrength) {
      this._heightFogParams.skyLightStrength = val;
      this.invalidate();
    }
  }
  /**
   * Blurriness of the environment seen through the fog, as a roughness selecting the radiance map
   * mip.
   */
  get heightFogSkyLightRoughness() {
    return this._heightFogParams.skyLightRoughness;
  }
  set heightFogSkyLightRoughness(val) {
    if (val !== this._heightFogParams.skyLightRoughness) {
      this._heightFogParams.skyLightRoughness = val;
      this.invalidate();
    }
  }
  /**
   * @internal
   * Cubemap the height fog samples for {@link SkyRenderer.heightFogSkyLightStrength}: the scene's
   * IBL radiance map, or the sky's own radiance map as a placeholder binding when there is none
   * (the fog then sees a zero scale and skips it).
   */
  getFogSkyLightCubemap(ctx: DrawContext): TextureCube {
    const light = ctx.scene.env.light;
    return (light.type === 'ibl' && light.radianceMap) || this.radianceMap;
  }
  /**
   * Light density of the sky.
   *
   * @remarks
   * This value controls how much cloud should be rendered when the sky type is scatter.
   * Typically, the value should be in the range of 0 to 1.
   */
  get cloudy() {
    return this._cloudy;
  }
  set cloudy(val) {
    if (val !== this._cloudy && this._skyType === 'scatter') {
      this._cloudy = val;
      this.invalidate();
    }
  }
  /**
   * Intensity of the sky color
   */
  get cloudIntensity() {
    return this._cloudIntensity;
  }
  set cloudIntensity(val) {
    if (val !== this._cloudIntensity && this._skyType === 'scatter') {
      this._cloudIntensity = val;
      this.invalidate();
    }
  }
  /**
   * How the clouds of the scatter sky are drawn. Default `volumetric`; `none` draws a clear sky.
   *
   * @remarks
   * `volumetric` needs half float render targets on WebGL2 (`EXT_color_buffer_half_float` or
   * `EXT_color_buffer_float`); without them the procedural clouds are drawn instead, see
   * {@link SkyRenderer.effectiveCloudMode}.
   */
  get cloudMode(): CloudMode {
    return this._cloudMode;
  }
  set cloudMode(val: CloudMode) {
    if (val !== this._cloudMode) {
      this._cloudMode = val;
      this.invalidate();
    }
  }
  /**
   * The cloud mode actually drawn: `volumetric` falls back to `procedural` on a WebGL2 device
   * that cannot render to half float textures.
   */
  get effectiveCloudMode(): CloudMode {
    if (this._cloudMode === 'volumetric' && !SkyRenderer._volumetricSupported()) {
      if (!SkyRenderer._volumetricFallbackWarned) {
        SkyRenderer._volumetricFallbackWarned = true;
        console.warn(
          'Volumetric clouds need half float render targets, which this device lacks, drawing procedural clouds instead'
        );
      }
      return 'procedural';
    }
    return this._cloudMode;
  }
  /** Whether the device can draw volumetric clouds: their caches are half float. */
  private static _volumetricSupported() {
    const device = getDevice();
    return device.type === 'webgpu' || device.getDeviceCaps().textureCaps.supportHalfFloatColorBuffer;
  }
  /** Parameters of the volumetric clouds. */
  get volumetricCloud(): VolumetricCloud {
    return this._volumetricCloud;
  }
  /**
   * Base shape noise of the volumetric clouds, as a 2D atlas of the slices of a cubic volume,
   * or null to generate it.
   *
   * @remarks
   * An N^3 volume is stored as N slices of N x N texels laid out row by row, left to right, so
   * that the atlas holds width * height = N^3 texels, e.g. 128^3 as 2048 x 1024 (16 x 8 slices).
   * Channels: R Perlin-Worley, GBA Worley fbm of increasing frequency.
   */
  get cloudBaseNoise(): Nullable<Texture2D> {
    return this._volumetricCloudResources.baseNoiseSource;
  }
  set cloudBaseNoise(tex: Nullable<Texture2D>) {
    this._volumetricCloudResources.baseNoiseSource = tex;
    this._volumetricCloudCache.invalidate();
  }
  /**
   * Detail noise of the volumetric clouds as a slice atlas (see {@link SkyRenderer.cloudBaseNoise}),
   * or null to generate it. Channels: RGB Worley fbm of increasing frequency.
   */
  get cloudDetailNoise(): Nullable<Texture2D> {
    return this._volumetricCloudResources.detailNoiseSource;
  }
  set cloudDetailNoise(tex: Nullable<Texture2D>) {
    this._volumetricCloudResources.detailNoiseSource = tex;
    this._volumetricCloudCache.invalidate();
  }
  /**
   * Weather map (the cloud map of Nubis 2017) of the volumetric clouds, or null to generate it.
   * Channels: R coverage of the connected formation, G coverage of the isolated formation (clouds
   * grow where it is highest; Coverage lowers the threshold, rather than prescribing sky area),
   * B cloud type (0 stratus, 0.5 stratocumulus, 1 cumulus).
   */
  get cloudWeatherMap(): Nullable<Texture2D> {
    return this._volumetricCloudResources.weatherMapSource;
  }
  set cloudWeatherMap(tex: Nullable<Texture2D>) {
    this._volumetricCloudResources.weatherMapSource = tex;
    this._volumetricCloudCache.invalidate();
  }
  /** Draws a volumetric cloud resource over the sky, for inspection. */
  get cloudDebugView(): VolumetricCloudDebugView {
    return this._cloudDebugView;
  }
  set cloudDebugView(val: VolumetricCloudDebugView) {
    this._cloudDebugView = val;
  }
  /** @internal Whether {@link SkyRenderer.drawCloudDebugView} has anything to draw this frame. */
  get cloudDebugViewActive() {
    return (
      this._cloudDebugView !== 'none' &&
      this._skyType === 'scatter' &&
      this.effectiveCloudMode === 'volumetric'
    );
  }
  /**
   * @internal Draws {@link SkyRenderer.cloudDebugView} over the current render target. Called on
   * the presented image, after tone mapping, so the texels show their stored values.
   */
  drawCloudDebugView() {
    drawVolumetricCloudDebug(
      this._volumetricCloudResources,
      this._cloudDebugView,
      this._cloudDebugSlice,
      this._cloudDebugChannel,
      this._volumetricCloudCache.densityParams
    );
  }
  /** Slice, 0 to 1: noise volume depth, density XY depth, or density XZ altitude. */
  get cloudDebugSlice() {
    return this._cloudDebugSlice;
  }
  set cloudDebugSlice(val: number) {
    this._cloudDebugSlice = Math.min(1, Math.max(0, val));
  }
  /** Channel shown by {@link SkyRenderer.cloudDebugView}: 0 RGB, 1-4 R, G, B or A as grey. */
  get cloudDebugChannel() {
    return this._cloudDebugChannel;
  }
  set cloudDebugChannel(val: number) {
    this._cloudDebugChannel = Math.min(4, Math.max(0, Math.round(val)));
  }
  /**
   * Wind velocity
   *
   * @remarks
   * This value affects the movement of the cloud
   */
  get wind(): Immutable<Vector2> {
    return this._wind;
  }
  set wind(val: Immutable<Vector2>) {
    this._wind.set(val);
  }
  /**
   * Radiance map of the sky.
   */
  get radianceMap() {
    if (!this._radianceMap.get()) {
      this._radianceMap.set(this._createRadianceMap());
    }
    return this._radianceMap.get()!;
  }
  /** @internal */
  private _createRadianceMap() {
    const tex = getDevice().createCubeTexture(this.envTextureFormat, this._radianceMapWidth)!;
    tex.name = 'SkyRadianceMap';
    return tex;
  }
  /**
   * Radiance map of the sky reused for sheen.
   *
   * @remarks
   * Dynamic sky is smooth enough that the GGX-prefiltered radiance map is a practical approximation for sheen.
   */
  get sheenRadianceMap() {
    return this.radianceMap;
  }
  /** @internal */
  get atmosphereParams() {
    return this._atmosphereParams;
  }
  /** @internal */
  get heightFogParams() {
    return this._heightFogParams;
  }
  /**
   * @internal
   * Scale lifting the authored 0..1 fog colors into the pre-exposed space for the current frame, see
   * {@link SkyRenderer.updateAtmosphere}.
   */
  get fogLuminanceScale() {
    return this._fogLuminanceScale;
  }
  /**
   * Whether the height fog is rendered as volumetric fog near the camera, which the lights shine
   * through, out to {@link SkyRenderer.volumetricFogViewDistance}; the analytic height fog takes over
   * beyond. Takes its density from the height fog. Only for `height_fog` and perspective cameras;
   * forces the camera's Hi-Z and the shadow mask on while active. Default false.
   *
   * @remarks
   * Needs half float render targets on WebGL2 (`EXT_color_buffer_half_float` or
   * `EXT_color_buffer_float`); without them only the height fog is drawn.
   */
  get volumetricFog() {
    return this._volumetricFog;
  }
  set volumetricFog(val: boolean) {
    val = !!val;
    if (val !== this._volumetricFog) {
      this._volumetricFog = val;
      if (!val) {
        VolumetricFogRenderer.releaseAll();
      }
    }
  }
  /**
   * Resolution of the volumetric fog: `high` evaluates it every 16 pixels across in 64 slices,
   * `epic` every 8 pixels in 128 slices, at four times the cost and more. Default `high`.
   */
  get volumetricFogQuality(): VolumetricFogQuality {
    return this._volumetricFogQuality;
  }
  set volumetricFogQuality(val: VolumetricFogQuality) {
    this._volumetricFogQuality = val === 'epic' ? 'epic' : 'high';
  }
  /**
   * How much the volumetric fog scatters light forward rather than all round, -0.9 to 0.9: positive
   * values brighten it looking towards the light, negative values looking away. Default 0.2.
   */
  get volumetricFogScatteringDistribution() {
    return this._volumetricFogScatteringDistribution;
  }
  set volumetricFogScatteringDistribution(val: number) {
    this._volumetricFogScatteringDistribution = Math.min(Math.max(Number(val) || 0, -0.9), 0.9);
  }
  /** Color of the volumetric fog under light, the share of it the fog scatters (linear). Default white. */
  get volumetricFogAlbedo(): Immutable<Vector3> {
    return this._volumetricFogAlbedo;
  }
  set volumetricFogAlbedo(val: Immutable<Vector3>) {
    this._volumetricFogAlbedo.set(val);
  }
  /** Light the volumetric fog gives off by itself, in the dark too (linear). Default black. */
  get volumetricFogEmissive(): Immutable<Vector3> {
    return this._volumetricFogEmissive;
  }
  set volumetricFogEmissive(val: Immutable<Vector3>) {
    this._volumetricFogEmissive.set(val);
  }
  /** How much thicker the volumetric fog is than the height fog density makes it. Default 1. */
  get volumetricFogExtinctionScale() {
    return this._volumetricFogExtinctionScale;
  }
  set volumetricFogExtinctionScale(val: number) {
    this._volumetricFogExtinctionScale = Math.max(Number(val) || 0, 0);
  }
  /**
   * How far past its start the volumetric fog reaches, in view depth; the height fog takes over
   * beyond. Farther spreads its slices thinner. Default 60.
   */
  get volumetricFogViewDistance() {
    return this._volumetricFogViewDistance;
  }
  set volumetricFogViewDistance(val: number) {
    this._volumetricFogViewDistance = Math.max(Number(val) || 0, 0.1);
  }
  /** View depth where the volumetric fog starts, clear in front of it. Default 0. */
  get volumetricFogStartDistance() {
    return this._volumetricFogStartDistance;
  }
  set volumetricFogStartDistance(val: number) {
    this._volumetricFogStartDistance = Math.max(Number(val) || 0, 0);
  }
  /** Distance over which the volumetric fog thickens from nothing at its start. Default 0. */
  get volumetricFogNearFadeInDistance() {
    return this._volumetricFogNearFadeInDistance;
  }
  set volumetricFogNearFadeInDistance(val: number) {
    this._volumetricFogNearFadeInDistance = Math.max(Number(val) || 0, 0);
  }
  /**
   * How brightly the environment light lights the volumetric fog. Default 1. Where the global
   * illumination's probes cover the fog they light it in its place, sky included, and this has no
   * effect there.
   */
  get volumetricFogSkyLightIntensity() {
    return this._volumetricFogSkyLightIntensity;
  }
  set volumetricFogSkyLightIntensity(val: number) {
    this._volumetricFogSkyLightIntensity = Math.max(Number(val) || 0, 0);
  }
  /** Debug output of the volumetric fog, see {@link VolumetricFogDebugOutput}. Default `none`. */
  get volumetricFogDebug(): VolumetricFogDebugOutput {
    return this._volumetricFogDebug;
  }
  set volumetricFogDebug(val: VolumetricFogDebugOutput) {
    this._volumetricFogDebug = val;
  }
  /** @internal */
  get radianceFramebuffer() {
    if (!this._radianceFrameBuffer.get()) {
      this._radianceFrameBuffer.set(getDevice().createFrameBuffer([this.radianceMap], null));
    }
    return this._radianceFrameBuffer.get();
  }
  /**
   * Irradiance SH coeffecients buffer
   */
  get irradianceSH() {
    if (!this._irradianceSH.get()) {
      const buffer = getDevice().createBuffer(4 * 4 * 9, { usage: 'uniform' })!;
      this._irradianceSH.set(buffer);
    }
    return this._irradianceSH.get()!;
  }
  /**
   * Irradiance SH coeffecients texture
   */
  get irradianceSHFB() {
    if (!this._irradianceSHFB.get()) {
      this._irradianceSHFB.set(SkyRenderer._createSHFrameBuffer());
    }
    return this._irradianceSHFB.get()!;
  }
  /** @internal */
  private static _createSHFrameBuffer() {
    const device = getDevice();
    const texCaps = device.getDeviceCaps().textureCaps;
    const format =
      !device.getDeviceCaps().framebufferCaps.supportFloatBlending && texCaps.supportHalfFloatColorBuffer
        ? 'rgba16f'
        : 'rgba32f';
    const texture = device.createTexture2D(format, 3, 3, {
      mipmapping: false
    })!;
    return device.createFrameBuffer([texture], null);
  }
  /**
   * Cube texture for skybox.
   */
  get skyboxTexture() {
    return this._skyboxTexture.get();
  }
  set skyboxTexture(tex) {
    if (tex !== this.skyboxTexture) {
      this._skyboxTexture.set(tex);
      if (this._skyType === 'skybox') {
        this.invalidate();
      }
    }
  }
  /**
   * Additional euler rotation (in degrees) applied to skybox.
   */
  get skyboxRotation(): Immutable<Vector3> {
    return this._skyboxRotation;
  }
  set skyboxRotation(val: Immutable<Vector3>) {
    if (!val.equalsTo(this._skyboxRotation)) {
      this._skyboxRotation.set(val);
      if (this._skyType === 'skybox') {
        this.invalidate();
      }
    }
  }
  /** @internal */
  get skyWorldMatrix(): Immutable<Matrix4x4> {
    return this._skyWorldMatrix;
  }
  /** @internal */
  set skyWorldMatrix(val: Immutable<Matrix4x4>) {
    val = val ?? defaultSkyWorldMatrix;
    if (!val.equalsTo(this._skyWorldMatrix)) {
      this._skyWorldMatrix = val;
      this.invalidate();
    }
  }
  /** @internal */
  get mappedFogType() {
    return fogTypeMap[this._fogType];
  }
  /** Current fog type */
  get fogType() {
    return this._fogType;
  }
  set fogType(val) {
    if (val !== this._fogType) {
      this._fogType = val;
      this.invalidate();
    }
  }
  /** @internal */
  get aerialPerspectiveDebug() {
    return this._debugAerialPerspective;
  }
  /** @internal */
  set aerialPerspectiveDebug(val) {
    this._debugAerialPerspective = val;
  }
  /** @internal */
  get fogPresents() {
    return this._skyType === 'scatter' || this._fogType !== 'none';
  }
  /**
   * Force the radiance map and irradiance map to be regenerated.
   */
  invalidate() {
    this._bakedSkyboxDirty = true;
  }
  /**
   * Tells the sky the camera jumped rather than moved, as on a cut to another view or a teleport.
   *
   * @remarks
   * The volumetric clouds and the environment lighting baked from the sky follow a moving camera
   * gradually: right after a jump the clouds overhead take a couple of seconds to settle into
   * place, and the lighting a fraction of a second. Calling this redraws both for the new position
   * on the next frame instead, at the cost of that one frame taking much longer. The same holds for
   * the sun: call it too after the sun jumps far, as on skipping to another time of day, for the
   * clouds and the lighting to follow at once. The volumetric fog, which blends each frame with
   * the ones before, starts over too, rather than showing the old view fading out.
   */
  notifyCameraCut() {
    this._volumetricCloudCache.invalidate();
    this._bakedSkyboxDirty = true;
    this._cameraCutCount++;
  }
  /**
   * How many times {@link SkyRenderer.notifyCameraCut} has been called, for the effects keeping a
   * history to tell a cut happened since their last frame.
   * @internal
   */
  get cameraCutCount() {
    return this._cameraCutCount;
  }
  /** @internal */
  drawScatteredFog(_ctx: DrawContext) {
    return this.skyType === 'scatter';
  }
  /** @internal */
  getAerialPerspectiveLUT(_ctx: DrawContext) {
    return getAerialPerspectiveLut();
  }
  /** @internal */
  getSkyDistantLightLUT(_ctx: DrawContext) {
    return this._skyDistantLightLut.get()!.getColorAttachments()[0] as Texture2D;
  }
  /**
   * Updates everything the sky provides for the frame. Returns the sun light color before the
   * atmosphere transmittance was applied to it.
   *
   * @remarks
   * Runs the stages {@link SkyRenderer.updateAtmosphere}, {@link SkyRenderer.updateClouds},
   * {@link SkyRenderer.updateCloudShadow} and {@link SkyRenderer.updateEnvironment} in order; the
   * render graph calls them one by one so each is timed on its own.
   */
  update(ctx: DrawContext) {
    this.updateAtmosphere(ctx);
    this.updateClouds(ctx);
    this.updateCloudShadow(ctx);
    return this.updateEnvironment(ctx);
  }
  /** @internal First stage of {@link SkyRenderer.update}: frame parameters and atmosphere LUTs */
  updateAtmosphere(ctx: DrawContext) {
    // Latch the fog scales for this frame. The bake path (updateBakedSkyMap) uses the sky camera
    // whose scene is null, so it cannot read lightingMode itself; both bake and main pass run after
    // update(), so caching them here keeps them consistent.
    // The fog shader mixes two differently-scaled sources, so it needs both factors:
    //  - the atmosphere-derived LUTs (distant sky, aerial perspective) are stored at the fixed bake
    //    exposure, so they convert with the bake-to-live ratio;
    //  - the authored 0..1 fog colors are lifted by the environment intensity (lux) -- the same
    //    anchor the sky and IBL use, mirroring Filament's `fogColor *= iblLuminance` -- and then
    //    take the plain camera pre-exposure.
    // Legacy leaves both at 1 so its authored colors are untouched.
    this._fogPreExposure = SkyRenderer.getBakeToPreExposedScale(ctx);
    this._physicalSunDisk = ctx.scene.lightingMode === 'physical';
    // Sky light for height fog: radiance map samples times the same scale the IBL applies to them.
    const envLight = ctx.scene.env.light;
    const fogSkyLightMap = envLight.type === 'ibl' ? envLight.radianceMap : null;
    // Same scale as ShaderHelper.getEnvLightLuminance(), which cannot be used here: it reads ctx.env,
    // and update() runs before the render graph sets it.
    this._heightFogParams.skyLightScale = fogSkyLightMap
      ? SkyRenderer.getBakeToPreExposedScale(ctx) * (envLight.strength ?? 0)
      : 0;
    this._heightFogParams.skyLightMaxLod = fogSkyLightMap ? fogSkyLightMap.mipLevelCount - 1 : 0;
    this._fogSkyLightCubemap = this.getFogSkyLightCubemap(ctx);
    this._fogLuminanceScale =
      ctx.scene.lightingMode === 'physical'
        ? ctx.scene.env.light.intensity * ShaderHelper.getPreExposure(ctx)
        : 1;
    const useScatter = this._skyType === 'scatter';
    // With cloud shadows on the atmosphere the sky view and aerial perspective LUTs wait for the
    // cloud shadow map of this frame (updateCloudShadow)
    const sun = ctx.sunLight;
    this._viewLUTsDeferred =
      useScatter &&
      this.effectiveCloudMode === 'volumetric' &&
      !!sun?.castCloudShadows &&
      sun.cloudShadowStrength > 0 &&
      sun.cloudShadowOnAtmosphereStrength > 0;
    if (useScatter || !atmosphereLUTRendered()) {
      this.renderAtmosphereLUTs(ctx, this._viewLUTsDeferred);
    } else {
      this._viewLUTsDeferred = false;
    }
  }
  /** @internal Second stage of {@link SkyRenderer.update}: the volumetric cloud sky cache */
  updateClouds(ctx: DrawContext) {
    this._updateVolumetricClouds(
      ctx,
      this._skyType === 'scatter' && this.effectiveCloudMode === 'volumetric'
    );
  }
  /** @internal Third stage of {@link SkyRenderer.update}: the sun's volumetric cloud shadow map */
  updateCloudShadow(ctx: DrawContext) {
    const ready = this._updateCloudShadow(ctx);
    if (this._viewLUTsDeferred) {
      this._viewLUTsDeferred = false;
      const sun = ctx.sunLight!;
      const u = this._cloudShadowMap.uniforms;
      renderAtmosphereViewLUTs(
        ready
          ? {
              texture: this._cloudShadowMap.texture!,
              rowU: u.planetRowU,
              rowV: u.planetRowV,
              rowDepth: u.planetRowDepth,
              params: new Vector4(u.lightDir.w, sun.cloudShadowOnAtmosphereStrength, 0, 0)
            }
          : null
      );
    }
  }
  /**
   * @internal Last stage of {@link SkyRenderer.update}: the baked sky and IBL, the sun light
   * color and the height fog. Returns the sun light color before the atmosphere transmittance.
   */
  updateEnvironment(ctx: DrawContext) {
    const useScatter = this._skyType === 'scatter';
    const oldSunLight = ctx.sunLight && useScatter ? ctx.sunLight.color : null;
    const sunDir = SkyRenderer._getSunDir(ctx.sunLight);
    const sunColor = SkyRenderer._getSunColor(ctx.sunLight);
    if (
      this._skyType === 'scatter' &&
      !this._volumetricActive &&
      this._cloudMode !== 'none' &&
      (this._wind.x !== 0 || this._wind.y !== 0)
    ) {
      // The 2D clouds drift a little each frame: the environment follows them time-sliced
      this._bakedSkyboxGradual = true;
    }
    if (!this._skyDistantLightLut.get()) {
      const tex = ctx.device.createTexture2D(this.envTextureFormat, 1, 1, { mipmapping: false })!;
      tex.name = 'DistantSkyLut';
      this._skyDistantLightLut.set(ctx.device.createFrameBuffer([tex], null));
      this._bakedSkyboxDirty = true;
    }
    if (!sunDir.equalsTo(this._lastSunDir) || !sunColor.equalsTo(this._lastSunColor)) {
      this._lastSunDir.set(sunDir);
      this._lastSunColor.set(sunColor);
      if (this._bakedSkyboxTexture.get()) {
        // Followed time-sliced however far the sun moved: a change, whether since the last frame or
        // since the bake began, cannot tell a jump from a sun swept steadily across the sky, which
        // passes any threshold every few frames. Jumps are reported through notifyCameraCut(). The
        // visible sky is drawn live either way.
        this._bakedSkyboxGradual = true;
      } else {
        this._bakedSkyboxDirty = true;
      }
    }
    // The scattering sky seen from the observer changes as the camera climbs or travels across the
    // planet. Re-baking the IBL every frame would be far too expensive, so it waits for thresholds,
    // and is then followed time-sliced for the same reason as the sun.
    if (useScatter) {
      const altitude = this._atmosphereParams.observerAltitude;
      const baked = this._bakedObserverAltitude;
      if (
        baked < 0 ||
        Math.abs(altitude - baked) > Math.max(10, this._rebakeAltitudeRatio * baked) ||
        Vector3.dot(this._observerUp, this._bakedObserverUp) < Math.cos((this._rebakeAngle * Math.PI) / 180)
      ) {
        this._bakedObserverAltitude = altitude;
        this._bakedObserverUp.set(this._observerUp);
        if (baked < 0) {
          this._bakedSkyboxDirty = true;
        } else {
          this._bakedSkyboxGradual = true;
        }
      }
    }
    const newSunLight = oldSunLight
      ? Vector3.mul(ctx.sunLight!.color.xyz(), this.sunLightTransmittance(ctx.sunLight!))
      : Vector3.zero();
    // Update height fog parameters, ahead of the bake: it composites the fog into the baked skybox
    if (this._fogType === 'height_fog') {
      const cameraY = Math.min(
        this._heightFogParams.parameter2.y + MAX_FOG_HEIGHT,
        ctx.camera.getWorldPosition().y
      );
      const p = Math.max(
        -125,
        Math.min(126, -this._heightFogParams.parameter1.w * (cameraY - this._heightFogParams.parameter2.y))
      );
      this._heightFogParams.parameter3.z = this._heightFogParams.parameter2.x * Math.pow(2, p);
      if (ctx.scene.lightingMode === 'physical') {
        const sunIlluminance = ctx.sunLight ? ctx.sunLight.intensity : 0;
        this._heightFogParams.lightColor.set(
          Vector3.scale(newSunLight, (sunIlluminance * ShaderHelper.getPreExposure(ctx)) / (4 * Math.PI))
        );
      } else {
        this._heightFogParams.lightColor.set(newSunLight);
      }
      this._heightFogParams.lightDir.set(SkyRenderer._getSunDir(ctx.sunLight));
    }
    if (this._bakedSkyboxDirty) {
      this._bakedSkyboxDirty = false;
      // A full rebake supersedes a time-sliced one in flight or asked for
      this._bakedSkyboxGradual = false;
      this._sliceState = -1;
      // updateBakedSkyMap derives both the IBL and the distant-sky LUT from the fog-free cubemap,
      // before compositing fog. Deriving the distant-sky LUT from the fogged cubemap would feed the
      // fog color back into its own ambient term.
      this.updateBakedSkyMap(ctx);
    } else {
      this._advanceSlicedBake(ctx);
    }
    if (oldSunLight) {
      ctx.sunLight!.setColor(newSunLight);
    }
    return oldSunLight;
  }
  /**
   * Advances the volumetric cloud sky cache, after the atmosphere parameters of the frame are set.
   * The sky cache only holds what an observer below the layer sees; above that the procedural
   * clouds are drawn instead.
   */
  private _updateVolumetricClouds(ctx: DrawContext, wanted: boolean) {
    let active = wanted;
    if (active) {
      const altitude = this._atmosphereParams.observerAltitude;
      if (altitude > this._volumetricCloud.layerBottomAltitude - VOLUMETRIC_CLOUD_CEILING_MARGIN) {
        active = false;
        if (!SkyRenderer._volumetricAltitudeWarned) {
          SkyRenderer._volumetricAltitudeWarned = true;
          console.warn(
            'Volumetric clouds are only drawn below the cloud layer, drawing procedural clouds instead'
          );
        }
      }
    }
    if (active) {
      this._volumetricCloudResources.update(this._volumetricCloud.noiseSeed);
      // Traced at the frame's pre-exposure like the sky view LUT: a night stays out of the
      // denormals of the half float maps
      this._volumetricCloudCache.update(
        this._volumetricCloud,
        this._volumetricCloudResources,
        this._atmosphereParams,
        ctx.device.frameInfo.elapsedOverall * 0.001,
        1 / this._viewLutScale
      );
      active = !!this._volumetricCloudCache.toMap;
      if (this._volumetricCloudCache.roundCompleted) {
        // The environment lighting follows the clouds once per round, time-sliced
        this._bakedSkyboxGradual = true;
      }
    } else if (this._volumetricActive) {
      // Resumes with a full rebuild rather than a fade from stale maps
      this._volumetricCloudCache.invalidate();
    }
    if (active !== this._volumetricActive) {
      this._volumetricActive = active;
      this._bakedSkyboxDirty = true;
    }
  }
  /**
   * The sun's cloud shadow map of the last update, for passes that run before this frame's, such
   * as the GI voxel lighting; null when the sun cast no cloud shadow on surfaces then.
   * @internal
   */
  get lastSurfaceCloudShadow() {
    const texture = this._cloudShadowMap.texture;
    return this._cloudShadowSurfaceStrength > 0 && texture
      ? {
          texture,
          uniforms: this._cloudShadowMap.uniforms,
          surfaceStrength: this._cloudShadowSurfaceStrength
        }
      : null;
  }
  /**
   * Traces the sun's volumetric cloud shadow map and publishes it to the light passes. Returns
   * whether the map is ready this frame.
   */
  private _updateCloudShadow(ctx: DrawContext) {
    this._cloudShadowSurfaceStrength = 0;
    const sun = ctx.sunLight;
    if (
      !this._volumetricActive ||
      !sun ||
      !sun.castCloudShadows ||
      sun.cloudShadowStrength <= 0 ||
      (sun.cloudShadowOnSurfaceStrength <= 0 && sun.cloudShadowOnAtmosphereStrength <= 0)
    ) {
      return false;
    }
    const ready = this._cloudShadowMap.update(
      this._volumetricCloud,
      this._volumetricCloudResources,
      this._atmosphereParams,
      {
        extent: sun.cloudShadowExtent,
        resolutionScale: sun.cloudShadowMapResolutionScale,
        raySampleCountScale: sun.cloudShadowRaySampleCountScale,
        strength: sun.cloudShadowStrength,
        depthBias: sun.cloudShadowDepthBias
      },
      SkyRenderer._getSunDir(sun),
      ctx.camera.getWorldPosition(),
      ctx.device.frameInfo.elapsedOverall * 0.001
    );
    if (ready && sun.cloudShadowOnSurfaceStrength > 0) {
      ctx.cloudShadowTexture = this._cloudShadowMap.texture;
      ctx.cloudShadowUniforms = this._cloudShadowMap.uniforms;
      ctx.cloudShadowSurfaceStrength = sun.cloudShadowOnSurfaceStrength;
      this._cloudShadowSurfaceStrength = sun.cloudShadowOnSurfaceStrength;
    }
    return ready;
  }
  renderAtmosphereLUTs(ctx: DrawContext, deferViewLUTs = false) {
    this._atmosphereParams.lightDir.set(SkyRenderer._getSunDir(ctx.sunLight));
    this._atmosphereParams.lightColor.set(SkyRenderer._getSunColor(ctx.sunLight));
    // In physical lighting the model takes the sun's illuminance in lux, the same the sun lights
    // the surfaces with, and gives luminance in cd/m², stored at the bake exposure
    this._atmosphereParams.lightColor.w *=
      this._atmosphereExposure *
      (ctx.scene.lightingMode === 'physical' ? SkyRenderer.PHYSICAL_BAKE_EXPOSURE : 1);
    this._atmosphereParams.cameraAspect = ctx.camera.getAspect();
    this._atmosphereParams.cameraTanHalfFovy = ctx.camera.isPerspective() ? ctx.camera.getTanHalfFovy() : 1;
    const referential = this._updateObserver(ctx.camera.getWorldPosition());
    Matrix4x4.multiply(referential, ctx.camera.worldMatrix, this._atmosphereParams.cameraWorldMatrix);
    referential.transformVectorAffine(this._atmosphereParams.lightDir, this._atmosphereParams.lightDir);
    // The sky view and aerial perspective LUTs are drawn again whenever their light changes, so
    // unlike the cached bakes they can hold the frame's pre-exposure: a night keeps as much
    // precision in their half floats as a day, instead of falling into denormals the night's
    // exposure would magnify into blocks. Everything else keeps the light at the bake exposure.
    this._viewLutScale =
      ctx.scene.lightingMode === 'physical'
        ? SkyRenderer.PHYSICAL_BAKE_EXPOSURE / ShaderHelper.getPreExposure(ctx)
        : 1;
    const light = this._atmosphereParams.lightColor;
    renderAtmosphereLUTs(
      this._viewLutScale === 1
        ? this._atmosphereParams
        : {
            ...this._atmosphereParams,
            lightColor: new Vector4(light.x, light.y, light.z, light.w / this._viewLutScale)
          },
      deferViewLUTs
    );
  }
  /**
   * Places the observer for the camera at `cameraPos` and returns the world to observer-local
   * rotation, also stored in the atmosphere params.
   */
  private _updateObserver(cameraPos: Immutable<Vector3>) {
    const params = this._atmosphereParams;
    const scale = params.cameraHeightScale;
    const R = params.plantRadius;
    const px = cameraPos.x * scale;
    const py = R + cameraPos.y * scale;
    const pz = cameraPos.z * scale;
    const len = Math.hypot(px, py, pz);
    params.observerAltitude = Math.max(len - R, MIN_OBSERVER_ALTITUDE);
    const up = len > 0 ? new Vector3(px / len, py / len, pz / len) : Vector3.axisPY();
    this._observerUp.set(up);
    // Duff et al. would do, but projecting a fixed axis keeps the identity at the origin.
    const ref = Math.abs(up.x) < 0.999 ? Vector3.axisPX() : Vector3.axisPZ();
    const localX = Vector3.sub(ref, Vector3.scale(up, Vector3.dot(ref, up))).inplaceNormalize();
    const localZ = Vector3.cross(localX, up).inplaceNormalize();
    // Rows of the world to local rotation are the local axes. Matrix4x4 is column-major: its
    // setColXYZW(i, ...) writes the strided elements transformVectorAffine and shader mat * vec
    // treat as row i.
    const m = params.skyViewReferential;
    m.setColXYZW(0, localX.x, localX.y, localX.z, 0);
    m.setColXYZW(1, up.x, up.y, up.z, 0);
    m.setColXYZW(2, localZ.x, localZ.y, localZ.z, 0);
    m.setColXYZW(3, 0, 0, 0, 1);
    return m;
  }
  renderSkyDistantLut(ctx: DrawContext, skybox: TextureCube) {
    this._prepareSkyBox(ctx.device);
    ctx.device.pushDeviceStates();
    ctx.device.setRenderStates(SkyRenderer._renderStatesDistantLight);
    ctx.device.setProgram(SkyRenderer._programDistantLight);
    ctx.device.setFramebuffer(this._skyDistantLightLut.get());
    ctx.device.clearFrameBuffer(new Vector4(0, 0, 0, 1), null, null);
    this._bindgroupDistantLight!.get()!.setTexture('skybox', skybox, fetchSampler('clamp_linear_nomip'));
    this._bindgroupDistantLight!.get()!.setValue('physical', ctx.scene.lightingMode === 'physical' ? 1 : 0);
    ctx.device.setBindGroup(0, this._bindgroupDistantLight!.get()!);
    SkyRenderer._primitiveDistantLight!.draw();
    ctx.device.popDeviceStates();
  }
  updateBakedSkyMap(ctx: DrawContext) {
    const device = ctx.device;
    const tex =
      this._bakedSkyboxTexture.get() && this._bakedSkyboxTexture.get()!.width === this._bakedSkyboxTextureSize
        ? this._bakedSkyboxTexture.get()!
        : device.createCubeTexture(this.envTextureFormat, this._bakedSkyboxTextureSize, {
            mipmapping: false
          })!;
    tex.name = 'BakedSkyboxTexture';
    if (tex !== this._bakedSkyboxTexture.get()) {
      this._bakedSkyboxFrameBuffer.set(device.createFrameBuffer([tex], null));
    }
    const camera = SkyRenderer._skyCamera;
    const saveRenderStates = device.getRenderStates();
    device.pushDeviceStates();
    device.setFramebuffer(this._bakedSkyboxFrameBuffer.get());
    for (const face of [CubeFace.PX, CubeFace.NX, CubeFace.PY, CubeFace.NY, CubeFace.PZ, CubeFace.NZ]) {
      camera.lookAtCubeFace(face);
      this._bakedSkyboxFrameBuffer.get()!.setColorAttachmentCubeFace(0, face);
      // Direct sunlight is represented by the scene's directional sun light. Keep the analytic
      // sun disk out of both diffuse and specular IBL to avoid baking that direct contribution a
      // second time. Atmospheric scattering and clouds remain in the cubemap.
      this._renderSky(
        camera,
        false,
        false,
        this._getSkyBakeLuminanceScale(ctx),
        this._lowerHemisphereIsBlack
      );
    }
    device.popDeviceStates();

    this.renderSkyDistantLut(ctx, tex);

    // Publish the texture reference before deriving IBL so _updateIBLFromBakedSky reads the
    // current cubemap.
    this._bakedSkyboxTexture.set(tex);

    // Derive the IBL from the fog-free cubemap. Height fog is a view/position-dependent participating
    // medium applied per-pixel in screen space (see lightpass renderFog); baking it into the distant
    // environment probe would both double-count it against that screen-space pass and wrongly lift the
    // lower hemisphere (ground direction) from the atmosphere's dark value to a bright fog color. The
    // same reasoning that keeps the sun disk out of the IBL applies to fog, for diffuse and specular alike.
    this._updateIBLFromBakedSky(ctx, tex);

    // Composite fog into the cubemap afterwards. This copy is only used as the visible skybox
    // background (UNIFORM_NAME_BAKED_SKY_MAP), where the fogged distant sky is desired.
    device.pushDeviceStates();
    device.setFramebuffer(this._bakedSkyboxFrameBuffer.get());
    for (const face of [CubeFace.PX, CubeFace.NX, CubeFace.PY, CubeFace.NY, CubeFace.PZ, CubeFace.NZ]) {
      camera.lookAtCubeFace(face);
      this._bakedSkyboxFrameBuffer.get()!.setColorAttachmentCubeFace(0, face);
      this.renderFog(camera, true);
    }
    device.popDeviceStates();

    device.setRenderStates(saveRenderStates);
  }
  /**
   * @internal
   * Updates the scene's IBL (GGX-prefiltered specular radiance map + irradiance SH) from the given
   * cubemap, provided the scene environment light is still driven by this dynamic sky. Must be called
   * with the fog-free cubemap so height fog does not leak into the environment lighting.
   */
  private _updateIBLFromBakedSky(ctx: DrawContext, skybox: TextureCube) {
    if (this._skyDrivesIBL(ctx)) {
      prefilterCubemap(skybox, 'ggx', this.radianceFramebuffer!, this._radianceConvSamples);
      ctx.scene.env.light.sheenRadianceMap = this.radianceMap;
      this._shProjector.projectCubemapToTexture(skybox, this.irradianceSHFB);
      ctx.scene.env.light.irradianceSHFB = this.irradianceSHFB;
      ctx.scene.env.light.irradianceSH = null;
      ctx.scene.env.light.irradianceWindow = this._shWindowWeights;
    }
  }
  /** Whether the scene environment light is still driven by this dynamic sky */
  private _skyDrivesIBL(ctx: DrawContext) {
    const light = ctx.scene.env.light;
    return !!(
      light.radianceMap &&
      (light.radianceMap === this.radianceMap ||
        (this._irradianceSH.get() && light.irradianceSH === this.irradianceSH) ||
        (this._irradianceSHFB.get() && light.irradianceSHFB === this.irradianceSHFB))
    );
  }
  /**
   * Advances a time-sliced rebake by one step per frame: two cube faces of sky per frame, then
   * the specular convolution of mip 0 two faces per frame, then mips 1, 2, 3, 4-5 and the rest,
   * then the irradiance SH. Everything is written to separate targets that replace the live ones
   * only in the last step, so lighting never reads a half-updated environment.
   */
  private _advanceSlicedBake(ctx: DrawContext) {
    const frame = ctx.device.frameInfo.frameCounter;
    if (frame === this._sliceFrame) {
      return;
    }
    if (this._sliceState < 0) {
      if (!this._bakedSkyboxGradual || !this._bakedSkyboxTexture.get()) {
        return;
      }
      this._bakedSkyboxGradual = false;
      this._sliceState = 0;
      this._sliceUpdatesIBL = this._skyDrivesIBL(ctx);
    }
    this._sliceFrame = frame;
    const state = this._sliceState++;
    const device = ctx.device;
    if (state <= 2) {
      // Sky and clouds, two faces per frame
      const size = this._bakedSkyboxTextureSize;
      let capture = this._captureTexture.get();
      if (!capture || capture.width !== size) {
        capture = device.createCubeTexture(this.envTextureFormat, size, { mipmapping: false })!;
        capture.name = 'BakedSkyboxTexture';
        this._captureTexture.set(capture);
        this._captureFrameBuffer.set(device.createFrameBuffer([capture], null));
      }
      const fb = this._captureFrameBuffer.get()!;
      const camera = SkyRenderer._skyCamera;
      const saveRenderStates = device.getRenderStates();
      device.pushDeviceStates();
      device.setFramebuffer(fb);
      for (const face of SLICE_FACES[state]) {
        camera.lookAtCubeFace(face);
        fb.setColorAttachmentCubeFace(0, face);
        // Fog-free and without the sun disk, as in updateBakedSkyMap
        this._renderSky(
          camera,
          false,
          false,
          this._getSkyBakeLuminanceScale(ctx),
          this._lowerHemisphereIsBlack
        );
      }
      device.popDeviceStates();
      device.setRenderStates(saveRenderStates);
      return;
    }
    const capture = this._captureTexture.get()!;
    if (state <= 10) {
      if (this._sliceUpdatesIBL) {
        let radianceFB = this._radianceFrameBufferWork.get();
        if (!radianceFB) {
          const tex = this._createRadianceMap();
          this._radianceMapWork.set(tex);
          radianceFB = device.createFrameBuffer([tex], null);
          this._radianceFrameBufferWork.set(radianceFB);
        }
        // Mip 0 two faces per frame, then mips 1, 2, 3, 4-5 and the rest
        const region =
          state <= 5
            ? { firstMip: 0, mipCount: 1, firstFace: (state - 3) * 2, faceCount: 2 }
            : state <= 8
              ? { firstMip: state - 5, mipCount: 1 }
              : state === 9
                ? { firstMip: 4, mipCount: 2 }
                : { firstMip: 6 };
        prefilterCubemap(capture, 'ggx', radianceFB, this._radianceConvSamples, true, region);
      }
      return;
    }
    // Last step: irradiance SH, distant sky light, then swap the new environment in
    this._sliceState = -1;
    if (this._sliceUpdatesIBL && this._skyDrivesIBL(ctx)) {
      if (!this._irradianceSHFBWork.get()) {
        this._irradianceSHFBWork.set(SkyRenderer._createSHFrameBuffer());
      }
      this._shProjector.projectCubemapToTexture(capture, this._irradianceSHFBWork.get()!);
      // The live targets must exist to be swapped out
      this.radianceFramebuffer;
      this.irradianceSHFB;
      swapRefs(this._radianceMap, this._radianceMapWork);
      swapRefs(this._radianceFrameBuffer, this._radianceFrameBufferWork);
      swapRefs(this._irradianceSHFB, this._irradianceSHFBWork);
      const light = ctx.scene.env.light;
      light.radianceMap = this.radianceMap;
      light.sheenRadianceMap = this.radianceMap;
      light.irradianceSHFB = this.irradianceSHFB;
      light.irradianceSH = null;
      light.irradianceWindow = this._shWindowWeights;
    }
    // From the fog-free cubemap, as in updateBakedSkyMap
    this.renderSkyDistantLut(ctx, capture);
    const camera = SkyRenderer._skyCamera;
    const fb = this._captureFrameBuffer.get()!;
    const saveRenderStates = device.getRenderStates();
    device.pushDeviceStates();
    device.setFramebuffer(fb);
    for (const face of [CubeFace.PX, CubeFace.NX, CubeFace.PY, CubeFace.NY, CubeFace.PZ, CubeFace.NZ]) {
      camera.lookAtCubeFace(face);
      fb.setColorAttachmentCubeFace(0, face);
      this.renderFog(camera, true);
    }
    device.popDeviceStates();
    device.setRenderStates(saveRenderStates);
    swapRefs(this._bakedSkyboxTexture, this._captureTexture);
    swapRefs(this._bakedSkyboxFrameBuffer, this._captureFrameBuffer);
  }
  renderUberFog(
    camera: Camera,
    depthTexture: Nullable<BaseTexture>,
    bake = false,
    volumetricFog: Nullable<VolumetricFogResult> = null
  ) {
    this._renderUberFog(camera, depthTexture, bake, volumetricFog, null);
  }
  /** renderUberFog with the local fog volumes of the view between the height and volumetric fog */
  private _renderUberFog(
    camera: Camera,
    depthTexture: Nullable<BaseTexture>,
    bake: boolean,
    volumetricFog: Nullable<VolumetricFogResult>,
    localFogVolumes: Nullable<LocalFogVolumeViewData>
  ) {
    const device = getDevice();
    // The baked skybox has no depth, and keeps to the height fog
    const volumetric = !!volumetricFog && !!depthTexture && !bake;
    const local = bake ? null : localFogVolumes;
    let fogProgram: GPUProgram;
    let bindgroup: BindGroup;
    if (local) {
      const tiled = !!local.tiles;
      const key = `${depthTexture ? 1 : 0}|${volumetric ? 1 : 0}|${local.skyMode}|${tiled ? 1 : 0}`;
      let program = SkyRenderer._programsFogLocal.get(key);
      if (!program) {
        program = SkyRenderer._createFogProgram(device, !depthTexture, volumetric, local.skyMode, tiled);
        SkyRenderer._programsFogLocal.set(key, program);
      }
      let bindGroupRef = this._bindgroupsFogLocal.get(key);
      if (!bindGroupRef) {
        bindGroupRef = new DRef(device.createBindGroup(program.bindGroupLayouts[0]));
        this._bindgroupsFogLocal.set(key, bindGroupRef);
      }
      fogProgram = program;
      bindgroup = bindGroupRef.get()!;
      setLocalFogVolumeUniforms(bindgroup, local, local.skyMode === 'uniform');
      if (tiled) {
        setLocalFogVolumeTiles(bindgroup, local);
      }
      if (local.skyMode === 'shTexture') {
        bindgroup.setTexture(
          FOG_SKY_SH,
          local.ibl!.irradianceSHFB!.getColorAttachments()[0],
          fetchSampler('clamp_nearest_nomip')
        );
        bindgroup.setValue(FOG_SKY_WINDOW, local.ibl!.irradianceWindow);
      } else if (local.skyMode === 'shBuffer') {
        bindgroup.setBuffer(FOG_SKY_SH, local.ibl!.irradianceSH!);
        bindgroup.setValue(FOG_SKY_WINDOW, local.ibl!.irradianceWindow);
      }
    } else {
      fogProgram = volumetric
        ? SkyRenderer._programFogVolumetric!
        : depthTexture
          ? SkyRenderer._programFog!
          : SkyRenderer._programFogNoDepth!;
      bindgroup = volumetric
        ? this._bindgroupFogVolumetric!.get()!
        : depthTexture
          ? this._bindgroupFog!.get()!
          : this._bindgroupFogNoDepth!.get()!;
    }
    const renderStates = SkyRenderer._renderStatesFog;
    if (depthTexture) {
      bindgroup.setTexture('depthTex', depthTexture, fetchSampler('clamp_nearest_nomip'));
    }
    if (volumetric) {
      bindgroup.setTexture(UNIFORM_NAME_VOLUMETRIC_FOG, volumetricFog!.integrated);
      bindgroup.setValue(UNIFORM_NAME_VOLUMETRIC_FOG_PARAMS, volumetricFog!.uniforms);
    }
    bindgroup.setTexture(
      'skyDistantLightLut',
      this._skyDistantLightLut.get()!.getColorAttachments()[0],
      fetchSampler('clamp_nearest_nomip')
    );
    bindgroup.setTexture('apLut', getAerialPerspectiveLut(), fetchSampler('clamp_linear_nomip'));
    bindgroup.setTexture(
      'skyLightCubemap',
      this._fogSkyLightCubemap ?? this.radianceMap,
      fetchSampler('clamp_linear')
    );
    bindgroup.setValue('rt', device.getFramebuffer() ? 1 : 0);
    bindgroup.setValue('invProjViewMatrix', camera.invViewProjectionMatrix);
    bindgroup.setValue('cameraNearFar', new Vector2(camera.getNearPlane(), camera.getFarPlane()));
    bindgroup.setValue('cameraPosition', camera.getWorldPosition());
    bindgroup.setValue('srgbOut', device.getFramebuffer() ? 0 : 1);
    bindgroup.setValue('withAerialPerspective', this.skyType === 'scatter' ? 1 : 0);
    bindgroup.setValue('fogType', this.mappedFogType);
    bindgroup.setValue('atmosphereParams', this._atmosphereParams);
    bindgroup.setValue('heightFogParams', this.getUploadHeightFogParams(bake));
    device.setProgram(fogProgram);
    device.setBindGroup(0, bindgroup);
    device.setVertexLayout(SkyRenderer._vertexLayout);
    device.setRenderStates(renderStates);
    device.draw('triangle-strip', 0, 4);
  }
  /**
   * @internal
   * Height-fog upload params with the authored base/directional colors lifted into the pre-exposed
   * physical space when physical lighting is active, plus the pre-exposure the shader applies to its
   * atmosphere-derived LUT samples. Legacy returns the stored params untouched so its upload stays
   * byte-identical. Stored authored values are never mutated.
   *
   * With `bake` everything the fog adds is taken to {@link PHYSICAL_BAKE_EXPOSURE} instead, for the
   * fog composited into the baked skybox: its sky is stored at that exposure and its readers convert
   * from it to the live one, so fog added at the live exposure would be raised by the pre-exposure
   * twice, hundreds of times too bright at night, and would keep the exposure of the frame it was
   * baked in.
   */
  getUploadHeightFogParams(bake = false) {
    const p = this._heightFogParams;
    const k = bake && this._fogPreExposure > 0 ? 1 / this._fogPreExposure : 1;
    const scale = this._fogLuminanceScale * k;
    if (k === 1 && scale === 1 && this._fogPreExposure === 1 && this._viewLutScale === 1) {
      return p;
    }
    const p1 = p.parameter1;
    const p4 = p.parameter4;
    return {
      ...p,
      parameter1: new Vector4(p1.x * scale, p1.y * scale, p1.z * scale, p1.w),
      parameter4: new Vector4(p4.x * scale, p4.y * scale, p4.z * scale, p4.w),
      lightColor: k === 1 ? p.lightColor : Vector3.scale(p.lightColor, k),
      skyLightScale: p.skyLightScale * k,
      preExposure: this._fogPreExposure * k,
      apPreExposure: this._fogPreExposure * this._viewLutScale * k
    };
  }
  /**
   * @internal
   * Composites the fog over the current framebuffer, with the volumetric fog of the view in front
   * of the height fog when `volumetricFog` is given, and the local fog volumes of the view between
   * the two when `localFogVolumes` is.
   */
  renderFog(
    camera: Camera,
    bake = false,
    volumetricFog: Nullable<VolumetricFogResult> = null,
    localFogVolumes: Nullable<LocalFogVolumeViewData> = null
  ) {
    const device = getDevice();
    const currentFramebuffer = device.getFramebuffer();
    const depthBuffer = currentFramebuffer?.getDepthAttachment() ?? null;
    const colorBuffer = currentFramebuffer?.getColorAttachments()[0] ?? null;
    const fogFramebuffer =
      depthBuffer && colorBuffer
        ? device.pool.fetchTemporalFramebuffer(false, 0, 0, colorBuffer, null, false)
        : null;
    if (fogFramebuffer) {
      const vp = device.getViewport();
      const scissor = device.getScissor();
      device.pushDeviceStates();
      device.setFramebuffer(fogFramebuffer);
      device.setViewport(vp);
      device.setScissor(scissor);
    }
    const savedRenderStates = device.getRenderStates();
    this._prepareSkyBox(device);
    this._renderUberFog(camera, depthBuffer, bake, volumetricFog, localFogVolumes);
    /*
    if (this._skyType === 'scatter') {
      this.renderAtmosphericFog(ctx, depthBuffer);
    }
    */
    /*
    if (this._fogType === 'height_fog') {
      this.renderHeightFog(ctx, depthBuffer);
    }
    */
    device.setRenderStates(savedRenderStates);
    if (fogFramebuffer) {
      device.popDeviceStates();
      device.pool.releaseFrameBuffer(fogFramebuffer);
    }
  }
  /** @internal */
  private _beginSingleColorPass(withDepth: boolean) {
    const device = getDevice();
    const currentFramebuffer = device.getFramebuffer();
    const colorBuffer = currentFramebuffer?.getColorAttachments()[0] ?? null;
    const depthBuffer = withDepth ? (currentFramebuffer?.getDepthAttachment() ?? null) : null;
    if (!currentFramebuffer || currentFramebuffer.getColorAttachments().length <= 1 || !colorBuffer) {
      return null;
    }
    const framebuffer = device.pool.fetchTemporalFramebuffer(false, 0, 0, colorBuffer, depthBuffer, false);
    const vp = device.getViewport();
    const scissor = device.getScissor();
    device.pushDeviceStates();
    device.setFramebuffer(framebuffer);
    device.setViewport(vp);
    device.setScissor(scissor);
    return framebuffer;
  }
  /** @internal */
  private _endSingleColorPass(framebuffer: Nullable<FrameBuffer>) {
    if (!framebuffer) {
      return;
    }
    const device = getDevice();
    device.popDeviceStates();
    device.pool.releaseFrameBuffer(framebuffer);
  }
  /** @internal */
  renderSky(ctx: DrawContext) {
    let skyCamera = ctx.camera;
    if (!skyCamera.isPerspective()) {
      skyCamera = SkyRenderer._skyCamera;
      ctx.camera.worldMatrix.decompose(null, skyCamera.rotation, null);
    }
    const framebuffer = this._beginSingleColorPass(true);
    try {
      this._renderSky(skyCamera, true, true, this._getSkyScreenLuminanceScale(ctx));
    } finally {
      this._endSingleColorPass(framebuffer);
    }
  }
  /** Disposes resources of this SkyRenderer */
  protected onDispose() {
    super.onDispose();
    this._skyboxTexture.dispose();
    this._bakedSkyboxTexture.dispose();
    this._bakedSkyboxFrameBuffer.dispose();
    this._radianceMap.dispose();
    this._radianceFrameBuffer.dispose();
    this._irradianceSH.dispose();
    this._irradianceSHFB.dispose();
    this._captureTexture.dispose();
    this._captureFrameBuffer.dispose();
    this._radianceMapWork.dispose();
    this._radianceFrameBufferWork.dispose();
    this._irradianceSHFBWork.dispose();
    this._irradianceFrameBuffer.dispose();
    this._shProjector.dispose();
    this._volumetricCloudResources.dispose();
    this._volumetricCloudCache.dispose();
    this._cloudShadowMap.dispose();
    this._bindgroupSkyVolumetric.dispose();
    this._bindgroupSkyNoCloud.dispose();
    if (this._skyDistantLightLut.get()) {
      this._skyDistantLightLut.get()!.getColorAttachments()[0].dispose();
      this._skyDistantLightLut.dispose();
    }
    this._bindgroupDistantLight!.dispose();
    for (const k of objectKeys(this._bindgroupSky)) {
      this._bindgroupSky[k]?.dispose();
    }
    this._bindgroupSky = {};
    this._bindgroupFog!.dispose();
    this._bindgroupFogNoDepth!.dispose();
    this._bindgroupFogVolumetric!.dispose();
    for (const bindGroup of this._bindgroupsFogLocal.values()) {
      bindGroup.dispose();
    }
    this._bindgroupsFogLocal.clear();
    if (this._volumetricFog) {
      VolumetricFogRenderer.releaseAll();
    }
    LocalFogVolumeTiles.releaseAll();
  }
  /** @internal */
  private _updateSkyboxTexture() {
    if (this._panoramaAsset) {
      getEngine()
        .resourceManager.fetchTexture<Texture2D>(this._panoramaAsset, { linearColorSpace: true })
        .then((tex) => {
          if (!tex.isTexture2D()) {
            console.error(`Invalid panorama texture asset: ${this._panoramaAsset}`);
          } else {
            const skyboxTexture = getDevice().createCubeTexture(
              this.envTextureFormat,
              this._skyboxTextureSize,
              {
                mipmapping: false
              }
            )!;
            panoramaToCubemap(tex, skyboxTexture);
            skyboxTexture.name = 'SkyboxTexture';
            this.skyboxTexture = skyboxTexture;
          }
        })
        .catch((err) => {
          console.error(`Load asset failed: ${this._panoramaAsset}: ${err}`);
        });
    }
  }
  /** @internal */
  private _renderSky(
    camera: Camera,
    depthTest: boolean,
    includeSunDisk: boolean,
    luminanceScale = 1,
    lowerHemisphereBlack = false
  ) {
    const device = getDevice();
    const savedRenderStates = device.getRenderStates();
    this._prepareSkyBox(device);
    if (this._skyType === 'scatter') {
      // The atmosphere LUTs already hold physical luminance, so only the caller's exposure applies.
      this._drawScattering(camera, depthTest, includeSunDisk, luminanceScale, lowerHemisphereBlack);
    } else if (this._skyType === 'skybox' && this.skyboxTexture) {
      this._drawSkybox(camera, depthTest, luminanceScale);
    } else {
      this._drawSkyColor(camera, depthTest, luminanceScale);
    }
    device.setRenderStates(savedRenderStates);
  }
  /**
   * @internal
   *
   * Converts a value stored at {@link PHYSICAL_BAKE_EXPOSURE} into the live pre-exposed space.
   *
   * @remarks
   * Everything derived from the cached sky bake (the IBL, the distant-light LUT, the visible baked
   * skybox) is stored at the fixed reference exposure. Multiplying by this ratio yields the same
   * result as if the live camera exposure had been baked in, without invalidating the cache when
   * the camera stops down. Returns 1 in legacy.
   */
  static getBakeToPreExposedScale(ctx: DrawContext) {
    return ctx.scene.lightingMode === 'physical'
      ? ShaderHelper.getPreExposure(ctx) / SkyRenderer.PHYSICAL_BAKE_EXPOSURE
      : 1;
  }
  /**
   * @internal
   *
   * Scale that normalizes a sky into the IBL bake's storage space.
   *
   * @remarks
   * An authored 0..1 `skybox` / `image` is treated as an emitter of `EnvLightWrapper.intensity` lux.
   * The scattering atmosphere needs no lift: its LUTs already carry photometric sun illuminance.
   *
   * Both are then scaled to {@link PHYSICAL_BAKE_EXPOSURE}. The bake is cached and only invalidated
   * by sun changes, so it must be exposure-independent; storing it at raw photometric magnitude
   * would overflow the environment cubemap's float range (see {@link PHYSICAL_BAKE_EXPOSURE}).
   *
   * Returns 1 in legacy so its bake stays byte-identical.
   */
  private _getSkyBakeLuminanceScale(ctx: DrawContext) {
    if (ctx.scene.lightingMode !== 'physical') {
      return 1;
    }
    // scatter already includes the bake exposure via renderAtmosphereLUTs().
    return this._skyType === 'scatter'
      ? 1
      : ctx.scene.env.light.intensity * SkyRenderer.PHYSICAL_BAKE_EXPOSURE;
  }
  /**
   * @internal
   *
   * On-screen sky scale: the bake-time normalization converted from the stored reference exposure
   * to the live one, so the visible sky lands in the same pre-exposed space as every lit surface.
   */
  private _getSkyScreenLuminanceScale(ctx: DrawContext) {
    return this._getSkyBakeLuminanceScale(ctx) * SkyRenderer.getBakeToPreExposedScale(ctx);
  }
  /** @internal */
  private _drawSkyColor(camera: Camera, depthTest: boolean, luminanceScale: number) {
    const device = getDevice();
    const bindgroup = this._bindgroupSky.image!.get()!;
    bindgroup.setValue('color', this._skyColor);
    bindgroup.setValue('luminanceScale', luminanceScale);
    bindgroup.setTexture(
      'texture',
      this._skyImage.get() ?? SkyRenderer._defaultSkyImage.get()!,
      fetchSampler('clamp_linear_nomip')
    );
    bindgroup.setValue('flip', device.getFramebuffer() && device.type === 'webgpu' ? -1 : 1);
    bindgroup.setValue('srgbOut', device.getFramebuffer() ? 0 : 1);
    device.setProgram(SkyRenderer._programSky.image!);
    device.setBindGroup(0, bindgroup);
    drawFullscreenQuad(depthTest ? SkyRenderer._renderStatesSky! : SkyRenderer._renderStatesSkyNoDepthTest!);
  }
  /** @internal */
  private _drawSkybox(camera: Camera, depthTest: boolean, luminanceScale: number) {
    const device = getDevice();
    const bindgroup = this._bindgroupSky.skybox!.get()!;
    bindgroup.setTexture('skyCubeMap', this.skyboxTexture!, fetchSampler('clamp_linear_nomip'));
    bindgroup.setValue('luminanceScale', luminanceScale);
    bindgroup.setValue(
      'flip',
      device.getFramebuffer() && device.type === 'webgpu' ? new Vector4(1, -1, 1, 1) : new Vector4(1, 1, 1, 1)
    );
    bindgroup.setValue('viewProjMatrix', camera.viewProjectionMatrix);
    bindgroup.setValue('worldMatrix', this._skyWorldMatrix);
    bindgroup.setValue('cameraPos', camera.getWorldPosition());
    bindgroup.setValue('srgbOut', device.getFramebuffer() ? 0 : 1);
    device.setProgram(SkyRenderer._programSky.skybox!);
    device.setBindGroup(0, bindgroup);
    device.setRenderStates(
      depthTest ? SkyRenderer._renderStatesSky : SkyRenderer._renderStatesSkyNoDepthTest
    );
    SkyRenderer._primitiveSky!.draw();
  }
  /** @internal */
  private _rayIntersectSphere(radius: number, rayStart: Vector3, rayDir: Vector3) {
    const OS = rayStart.magnitude;
    const SH = -Vector3.dot(rayStart, rayDir);
    const OH = Math.sqrt(Math.max(0, OS * OS - SH * SH));
    const PH = Math.sqrt(Math.max(0, radius * radius - OH * OH));
    if (OH > radius) {
      return -1;
    }
    const t1 = SH - PH;
    const t2 = SH + PH;
    return t1 < 0 ? t2 : t1;
  }
  /**
   * Transmittance of the cloud layer along the sun direction.
   *
   * @remarks
   * Energy-conservation counterpart of the clouds baked into the environment map: the light the
   * cloud layer scatters into the sky dome has to be removed from the direct sun, otherwise
   * raising cloud density only ever adds energy. This method is the seam where a future cloud
   * renderer plugs in; a volumetric implementation should replace it with the transmittance
   * ray-marched toward the sun (spectral, hence a Vector3).
   *
   * The procedural 2D cloud has no real optical depth, so the sun direction is unused and the
   * result is a gray-scale estimate from coverage alone. In the scatter shader, cloud opacity is
   * `smoothStep(1, 1 + cloudy, noise + cloudy)`: by `cloudy = 1` the whole 0..1-ish fbm noise
   * range falls inside the ramp, i.e. the sky is visually fully covered. `cloudy` (clamped to
   * 0..1) is therefore used directly as the sky coverage. Squaring it accounts for thin/partial
   * clouds at low coverage barely attenuating the sun, while full cover drops to the
   * heavy-overcast floor {@link SkyRenderer.CLOUD_SUN_MIN_TRANSMITTANCE}.
   */
  cloudSunTransmittance(_sunDir: Immutable<Vector3>): Vector3 {
    // Volumetric clouds shade the sun per pixel through their shadow instead
    if (this._skyType !== 'scatter' || this._volumetricActive || this._cloudMode === 'none') {
      return Vector3.one();
    }
    const coverage = Math.min(1, Math.max(0, this._cloudy));
    const t = 1 - coverage * coverage * (1 - SkyRenderer.CLOUD_SUN_MIN_TRANSMITTANCE);
    return new Vector3(t, t, t);
  }
  /**
   * @internal What reaches the ground of the sun light's color: atmosphere extinction times cloud
   * occlusion for the scattering sky (zero once the sun is below the horizon), one for any other
   * sky. The frame's rendering applies it to the light's color for its duration; anything lighting
   * with the sun outside that span, such as the GI voxel lighting, multiplies it in itself.
   *
   * The cloud term intentionally applies only to the scene's directional light, not to the sky
   * bake: the clouds in the cubemap are lit by the unoccluded sun above the layer, and the bake is
   * where their scattered share of the energy re-enters as ambient.
   */
  sunLightTransmittance(sunLight: DirectionalLight): Vector3 {
    if (this._skyType !== 'scatter') {
      return Vector3.one();
    }
    return Vector3.mul(
      this.sunTransmittance(sunLight),
      this.cloudSunTransmittance(SkyRenderer._getSunDir(sunLight))
    );
  }
  /** @internal */
  sunTransmittance(sunLight: DirectionalLight) {
    const TRANSMITTANCE_SAMPLES = 32;
    const RAYLEIGH_SIGMA = [5.802, 13.558, 33.1];
    const MIE_SIGMA = 3.996;
    const MIE_ABSORPTION_SIGMA = 4.4;
    const OZONE_ABSORPTION_SIGMA = [0.65, 1.881, 0.085];
    function rayleighSc(params: AtmosphereParams, fH: number) {
      const sigma = new Vector3(RAYLEIGH_SIGMA[0] * 1e-6, RAYLEIGH_SIGMA[1] * 1e-6, RAYLEIGH_SIGMA[2] * 1e-6);
      const rho_h = Math.exp(-Math.max(fH, 0) / params.rayleighScatteringHeight);
      return Vector3.scale(sigma, rho_h);
    }
    function mieSc(params: AtmosphereParams, fH: number) {
      const sigma = new Vector3(MIE_SIGMA * 1e-6, MIE_SIGMA * 1e-6, MIE_SIGMA * 1e-6);
      const rho_h = Math.exp(-Math.max(fH, 0) / params.mieScatteringHeight);
      return Vector3.scale(sigma, rho_h);
    }
    function mieAb(params: AtmosphereParams, fH: number) {
      const sigma = new Vector3(
        MIE_ABSORPTION_SIGMA * 1e-6,
        MIE_ABSORPTION_SIGMA * 1e-6,
        MIE_ABSORPTION_SIGMA * 1e-6
      );
      const rho_h = Math.exp(-Math.max(fH, 0) / params.mieScatteringHeight);
      return Vector3.scale(sigma, rho_h);
    }
    function ozoneAb(params: AtmosphereParams, fH: number) {
      const sigma = new Vector3(
        OZONE_ABSORPTION_SIGMA[0] * 1e-6,
        OZONE_ABSORPTION_SIGMA[1] * 1e-6,
        OZONE_ABSORPTION_SIGMA[2] * 1e-6
      );
      const rho_h = Math.max(0, 1 - Math.abs(fH - params.ozoneCenter) / params.ozoneWidth);
      return Vector3.scale(sigma, rho_h);
    }
    const eyePos = new Vector3(0, this._atmosphereParams.plantRadius + MIN_OBSERVER_ALTITUDE, 0);
    const lightDir = SkyRenderer._getSunDir(sunLight);
    // Planet shadow, as transmittanceToSky tests it: the march below would otherwise run through
    // the planet at ground density and leave a set sun a few percent of red light
    if (this._rayIntersectSphere(this._atmosphereParams.plantRadius, eyePos, lightDir) > 0) {
      return new Vector3(0, 0, 0);
    }
    const d = this._rayIntersectSphere(
      this._atmosphereParams.plantRadius + this._atmosphereParams.atmosphereHeight,
      eyePos,
      lightDir
    );
    if (d < 0) {
      return new Vector3(0, 0, 0);
    }
    const ds = d / TRANSMITTANCE_SAMPLES;
    const sum = new Vector3(0, 0, 0);
    const p = Vector3.combine(eyePos, lightDir, 1, ds * 0.5);
    for (let i = 0; i < TRANSMITTANCE_SAMPLES; i++) {
      const h = p.magnitude - this._atmosphereParams.plantRadius;
      const scattering = Vector3.add(rayleighSc(this._atmosphereParams, h), mieSc(this._atmosphereParams, h));
      const absorption = Vector3.add(ozoneAb(this._atmosphereParams, h), mieAb(this._atmosphereParams, h));
      const extinction = Vector3.add(scattering, absorption);
      Vector3.add(sum, Vector3.scale(extinction, ds), sum);
      Vector3.add(p, Vector3.scale(lightDir, ds), p);
    }
    return new Vector3(Math.exp(-sum.x), Math.exp(-sum.y), Math.exp(-sum.z));
  }
  /** @internal */
  private _drawScattering(
    camera: Camera,
    depthTest: boolean,
    includeSunDisk: boolean,
    luminanceScale: number,
    lowerHemisphereBlack: boolean
  ) {
    const device = getDevice();
    const tLut = getTransmittanceLut();
    const skyLut = getSkyViewLut();
    //const apLut = ScatteringLut.getAerialPerspectiveLut(alpha, 8000);
    const volumetric = this._volumetricActive;
    // Volumetric mode above the cloud layer draws the procedural clouds, see _updateVolumetricClouds
    const procedural = !volumetric && this._cloudMode !== 'none';
    const program = volumetric
      ? SkyRenderer._programSkyVolumetric!
      : procedural
        ? SkyRenderer._programSky.scatter!
        : SkyRenderer._programSkyNoCloud!;
    const bindgroup = volumetric
      ? this._bindgroupSkyVolumetric.get()!
      : procedural
        ? this._bindgroupSky.scatter!.get()!
        : this._bindgroupSkyNoCloud.get()!;
    if (volumetric) {
      const cache = this._volumetricCloudCache;
      bindgroup.setTexture('cloudFrom', cache.fromMap!, fetchSampler('clamp_linear_nomip'));
      bindgroup.setTexture('cloudTo', cache.toMap!, fetchSampler('clamp_linear_nomip'));
      bindgroup.setValue('cloudBlend', new Vector4(cache.blend, cache.fromDelta, cache.toDelta, 0));
      bindgroup.setValue('cloudScale', new Vector2(1 / cache.fromScale, 1 / cache.toScale));
    }
    bindgroup.setValue(
      'flip',
      device.getFramebuffer() && device.type === 'webgpu' ? new Vector4(1, -1, 1, 1) : new Vector4(1, 1, 1, 1)
    );
    bindgroup.setValue('params', this._atmosphereParams);
    bindgroup.setValue('viewProjMatrix', camera.viewProjectionMatrix);
    bindgroup.setValue('worldMatrix', this._skyWorldMatrix);
    bindgroup.setValue('cameraPos', camera.getWorldPosition());
    bindgroup.setValue('srgbOut', device.getFramebuffer() ? 0 : 1);
    bindgroup.setValue('includeSunDisk', includeSunDisk ? (this._physicalSunDisk ? 2 : 1) : 0);
    bindgroup.setValue('lowerHemisphereBlack', lowerHemisphereBlack ? 1 : 0);
    bindgroup.setValue('luminanceScale', luminanceScale);
    bindgroup.setValue('skyViewLutScale', this._viewLutScale);
    bindgroup.setTexture('tLut', tLut, fetchSampler('clamp_linear_nomip'));
    bindgroup.setTexture('skyLut', skyLut, fetchSampler('clamp_linear_nomip'));
    bindgroup.setTexture('msLut', getMultiScatteringLut(), fetchSampler('clamp_linear_nomip'));
    if (procedural) {
      bindgroup.setValue('cloudy', this._cloudy);
      bindgroup.setValue('cloudIntensity', this._cloudIntensity);
      bindgroup.setValue('time', device.frameInfo.elapsedOverall * 0.001);
      bindgroup.setValue('velocity', this._wind);
    }
    device.setProgram(program);
    device.setBindGroup(0, bindgroup);
    device.setRenderStates(
      depthTest ? SkyRenderer._renderStatesSky : SkyRenderer._renderStatesSkyNoDepthTest
    );
    SkyRenderer._primitiveSky!.draw();
  }
  /** @internal */
  private _prepareSkyBox(device: AbstractDevice) {
    SkyRenderer._createAtmosphereLUTPrograms(device);
    if (!SkyRenderer._defaultSkyImage.get()) {
      const texture = device.createTexture2D('rgba8unorm', 1, 1, { mipmapping: false })!;
      texture.update(new Uint8Array([255, 255, 255, 255]), 0, 0, 1, 1);
      SkyRenderer._defaultSkyImage.set(texture);
    }
    if (!SkyRenderer._programDistantLight) {
      SkyRenderer._programDistantLight = device.buildRenderProgram({
        vertex(pb) {
          this.$inputs.vector = pb.vec3().attrib('position');
          pb.main(function () {
            this.$outputs.vector = this.$inputs.vector;
            this.$builtins.position = pb.vec4(0, 0, 0, 1);
            if (pb.getDevice().type !== 'webgpu') {
              this.$builtins.pointSize = 1;
            }
          });
        },
        fragment(pb) {
          this.$outputs.color = pb.vec4();
          this.skybox = pb.texCube().uniform(0);
          this.physical = pb.int().uniform(0);
          pb.main(function () {
            this.$l.sunColor = pb.vec4();
            // Height-fog in-scattering is lit by the sky hemisphere. The old full-sphere average
            // is retained verbatim in legacy mode; in physical mode, mirror lower samples into the
            // upper hemisphere so a dark ground/lower sky cannot turn the horizon into a black band.
            this.$l.sampleDirection = this.$choice(
              pb.notEqual(this.physical, 0),
              pb.vec3(this.$inputs.vector.x, pb.abs(this.$inputs.vector.y), this.$inputs.vector.z),
              this.$inputs.vector
            );
            this.$l.skyColor = pb.textureSampleLevel(this.skybox, this.sampleDirection, 0).rgb;
            this.$outputs.color = pb.vec4(pb.mul(this.skyColor, 1 / 64), 1);
          });
        }
      })!;
      SkyRenderer._programDistantLight.name = '@SkyDistantLight';
    }
    if (!this._bindgroupDistantLight!.get()) {
      this._bindgroupDistantLight!.set(
        device.createBindGroup(SkyRenderer._programDistantLight.bindGroupLayouts[0])
      );
    }
    if (!SkyRenderer._programFog) {
      SkyRenderer._programFog = SkyRenderer._createFogProgram(device, false);
    }
    if (!SkyRenderer._programFogNoDepth) {
      SkyRenderer._programFogNoDepth = SkyRenderer._createFogProgram(device, true);
    }
    if (!this._bindgroupFog!.get()) {
      this._bindgroupFog!.set(device.createBindGroup(SkyRenderer._programFog.bindGroupLayouts[0]));
    }
    if (!this._bindgroupFogNoDepth!.get()) {
      this._bindgroupFogNoDepth!.set(
        device.createBindGroup(SkyRenderer._programFogNoDepth.bindGroupLayouts[0])
      );
    }
    if (!SkyRenderer._programFogVolumetric) {
      SkyRenderer._programFogVolumetric = SkyRenderer._createFogProgram(device, false, true);
    }
    if (!this._bindgroupFogVolumetric!.get()) {
      this._bindgroupFogVolumetric!.set(
        device.createBindGroup(SkyRenderer._programFogVolumetric.bindGroupLayouts[0])
      );
    }
    if (!SkyRenderer._programSky.image) {
      SkyRenderer._programSky.image = device.buildRenderProgram({
        label: 'ImageSky',
        vertex(pb) {
          this.$inputs.pos = pb.vec2().attrib('position');
          this.$outputs.uv = pb.vec2();
          this.flip = pb.int().uniform(0);
          pb.main(function () {
            this.$builtins.position = pb.vec4(this.$inputs.pos, DEPTH_FARTHEST, 1);
            this.$outputs.uv = pb.add(pb.mul(this.$inputs.pos.xy, 0.5), pb.vec2(0.5));
            if (device.type !== 'webgpu') {
              this.$builtins.position.y = pb.neg(this.$builtins.position.y);
            }
          });
        },
        fragment(pb) {
          this.$outputs.outColor = pb.vec4();
          this.color = pb.vec4().uniform(0);
          this.texture = pb.tex2D().uniform(0);
          this.srgbOut = pb.int().uniform(0);
          this.luminanceScale = pb.float().uniform(0);
          pb.main(function () {
            this.$l.sampleColor = pb.textureSampleLevel(this.texture, this.$inputs.uv, 0);
            // luminanceScale is 1 in legacy and for the IBL bake; on screen in physical mode it
            // carries the environment intensity (lux) pre-multiplied by the camera exposure.
            this.$l.outColor = pb.mul(this.sampleColor, this.color, this.luminanceScale);
            this.$if(pb.equal(this.srgbOut, 0), function () {
              this.$outputs.outColor = pb.vec4(this.outColor.rgb, 1);
            }).$else(function () {
              this.$outputs.outColor = pb.vec4(linearToGamma(this, this.outColor.rgb), 1);
            });
          });
        }
      })!;
      SkyRenderer._programSky.image.name = '@SkyImage';
    }
    if (!this._bindgroupSky.image) {
      this._bindgroupSky.image = new DRef(
        device.createBindGroup(SkyRenderer._programSky.image.bindGroupLayouts[0])
      );
    }
    if (!SkyRenderer._programSky.scatter) {
      SkyRenderer._programSky.scatter = SkyRenderer._createScatterProgram(device, 'procedural');
    }
    if (!SkyRenderer._programSkyVolumetric) {
      SkyRenderer._programSkyVolumetric = SkyRenderer._createScatterProgram(device, 'volumetric');
    }
    if (!this._bindgroupSkyVolumetric.get()) {
      this._bindgroupSkyVolumetric.set(
        device.createBindGroup(SkyRenderer._programSkyVolumetric.bindGroupLayouts[0])
      );
    }
    if (!SkyRenderer._programSkyNoCloud) {
      SkyRenderer._programSkyNoCloud = SkyRenderer._createScatterProgram(device, 'none');
    }
    if (!this._bindgroupSkyNoCloud.get()) {
      this._bindgroupSkyNoCloud.set(
        device.createBindGroup(SkyRenderer._programSkyNoCloud.bindGroupLayouts[0])
      );
    }
    if (!this._bindgroupSky.scatter) {
      this._bindgroupSky.scatter = new DRef(
        device.createBindGroup(SkyRenderer._programSky.scatter.bindGroupLayouts[0])
      );
    }
    if (!SkyRenderer._programSky.skybox) {
      SkyRenderer._programSky.skybox = device.buildRenderProgram({
        label: 'SkyBoxSky',
        vertex(pb) {
          this.$inputs.pos = pb.vec3().attrib('position');
          this.$outputs.texCoord = pb.vec3();
          this.worldMatrix = pb.mat4().uniform(0);
          this.viewProjMatrix = pb.mat4().uniform(0);
          this.cameraPos = pb.vec3().uniform(0);
          this.flip = pb.vec4().uniform(0);
          pb.main(function () {
            this.$outputs.texCoord = this.$inputs.pos;
            this.$l.worldPos = pb.add(
              this.cameraPos,
              pb.mul(this.worldMatrix, pb.vec4(this.$inputs.pos, 0)).xyz
            );
            this.$builtins.position = pb.mul(this.viewProjMatrix, pb.vec4(this.worldPos, 1), this.flip);
            this.$builtins.position.z = ShaderHelper.farthestClipZ(this, this.$builtins.position.w);
          });
        },
        fragment(pb) {
          this.$outputs.outColor = pb.vec4();
          this.skyCubeMap = pb.texCube().uniform(0);
          this.srgbOut = pb.int().uniform(0);
          this.luminanceScale = pb.float().uniform(0);
          pb.main(function () {
            this.$l.texCoord = pb.normalize(this.$inputs.texCoord);
            // luminanceScale is 1 in legacy and for the IBL bake; on screen in physical mode it
            // carries the environment intensity (lux) pre-multiplied by the camera exposure.
            this.$l.color = pb.mul(
              pb.textureSampleLevel(this.skyCubeMap, this.texCoord, 0).rgb,
              this.luminanceScale
            );
            this.$if(pb.equal(this.srgbOut, 0), function () {
              this.$outputs.outColor = pb.vec4(this.color, 1);
            }).$else(function () {
              this.$outputs.outColor = pb.vec4(linearToGamma(this, this.color), 1);
            });
          });
        }
      })!;
      SkyRenderer._programSky.skybox.name = '@SkySkybox';
    }
    if (!this._bindgroupSky.skybox) {
      this._bindgroupSky.skybox = new DRef(
        device.createBindGroup(SkyRenderer._programSky.skybox.bindGroupLayouts[0])
      );
    }
    if (!SkyRenderer._renderStatesSky) {
      SkyRenderer._renderStatesSky = device.createRenderStateSet();
      SkyRenderer._renderStatesSky
        .useDepthState()
        .enableTest(true)
        .enableWrite(false)
        .setCompareFunc(DEPTH_COMPARE_DEFAULT);
      SkyRenderer._renderStatesSky.useRasterizerState().setCullMode('none');
    }
    if (!SkyRenderer._renderStatesSkyNoDepthTest) {
      SkyRenderer._renderStatesSkyNoDepthTest = device.createRenderStateSet();
      SkyRenderer._renderStatesSkyNoDepthTest.useDepthState().enableTest(false).enableWrite(false);
      SkyRenderer._renderStatesSkyNoDepthTest.useRasterizerState().setCullMode('none');
    }
    if (!SkyRenderer._renderStatesFog) {
      SkyRenderer._renderStatesFog = device.createRenderStateSet();
      SkyRenderer._renderStatesFog.useRasterizerState().setCullMode('none');
      // RGB composites premultiplied inscattering over the scene weighted by transmittance. Alpha is
      // left untouched: `src-alpha` applied to the alpha channel too would fold transmittance into
      // the framebuffer coverage (dstA = T + dstA * T), so dense fog drove the backbuffer alpha
      // toward 0 and the page showed through wherever the canvas alpha is composited.
      SkyRenderer._renderStatesFog
        .useBlendingState()
        .enable(true)
        .setBlendFuncRGB('one', 'src-alpha')
        .setBlendFuncAlpha('zero', 'one');
      SkyRenderer._renderStatesFog.useDepthState().enableTest(false).enableWrite(false);
    }
    if (!SkyRenderer._renderStatesFogScatter) {
      SkyRenderer._renderStatesFogScatter = device.createRenderStateSet();
      SkyRenderer._renderStatesFogScatter.useRasterizerState().setCullMode('none');
      SkyRenderer._renderStatesFogScatter
        .useBlendingState()
        .enable(true)
        .setBlendFuncRGB('one', 'src-alpha')
        .setBlendFuncAlpha('zero', 'one');
      SkyRenderer._renderStatesFogScatter
        .useDepthState()
        .enableTest(true)
        .enableWrite(false)
        .setCompareFunc(DEPTH_COMPARE_FARTHER);
    }
    if (!SkyRenderer._renderStatesDistantLight) {
      SkyRenderer._renderStatesDistantLight = device.createRenderStateSet();
      SkyRenderer._renderStatesDistantLight.useDepthState().enableTest(false).enableWrite(false);
      SkyRenderer._renderStatesDistantLight
        .useBlendingState()
        .enable(true)
        .setBlendEquation('add', 'add')
        .setBlendFuncRGB('one', 'one')
        .setBlendFuncAlpha('zero', 'one');
      SkyRenderer._renderStatesDistantLight.useRasterizerState().setCullMode('none');
    }
    if (!SkyRenderer._vertexLayout) {
      SkyRenderer._vertexLayout = device.createVertexLayout({
        vertexBuffers: [
          {
            buffer: device.createVertexBuffer(
              'position_f32x2',
              new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])
            )!
          }
        ]
      });
    }
    if (!SkyRenderer._primitiveSky) {
      SkyRenderer._primitiveSky = new BoxShape({ size: 8 });
    }
    if (!SkyRenderer._primitiveDistantLight) {
      const data = new Float32Array(uniformSphereSamples.length * 3);
      let i = 0;
      for (const v of uniformSphereSamples) {
        data[i++] = v.x;
        data[i++] = v.y;
        data[i++] = v.z;
      }
      SkyRenderer._primitiveDistantLight = new Primitive();
      SkyRenderer._primitiveDistantLight.createAndSetVertexBuffer('position_f32x3', data);
      SkyRenderer._primitiveDistantLight.indexCount = uniformSphereSamples.length;
      SkyRenderer._primitiveDistantLight.indexStart = 0;
      SkyRenderer._primitiveDistantLight.primitiveType = 'point-list';
    }
  }
  /** @internal */
  private static _createFogProgram(
    device: AbstractDevice,
    noDepth: boolean,
    volumetric = false,
    localSkyMode: Nullable<LocalFogVolumeSkyMode> = null,
    localTiled = false
  ) {
    const program = device.buildRenderProgram({
      label: 'Fog',
      vertex(pb) {
        this.rt = pb.int().uniform(0);
        this.$inputs.pos = pb.vec2().attrib('position');
        this.$outputs.uv = pb.vec2();
        pb.main(function () {
          this.$builtins.position = pb.vec4(this.$inputs.pos, DEPTH_FARTHEST, 1);
          this.$outputs.uv = pb.add(pb.mul(this.$inputs.pos.xy, 0.5), pb.vec2(0.5));
          if (device.type === 'webgpu') {
            this.$if(pb.notEqual(this.rt, 0), function () {
              this.$builtins.position.y = pb.neg(this.$builtins.position.y);
            });
          }
        });
      },
      fragment(pb) {
        const AtmosphereParams = getAtmosphereParamsStruct(pb);
        const HeightFogParams = getHeightFogParamsStruct(pb);
        if (!noDepth) {
          this.depthTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        }
        this.apLut = pb.tex2D().uniform(0);
        this.skyDistantLightLut = pb.tex2D().uniform(0);
        this.skyLightCubemap = pb.texCube().uniform(0);
        this.invProjViewMatrix = pb.mat4().uniform(0);
        this.cameraNearFar = pb.vec2().uniform(0);
        this.cameraPosition = pb.vec3().uniform(0);
        this.withAerialPerspective = pb.int().uniform(0);
        this.fogType = pb.int().uniform(0);
        this.atmosphereParams = AtmosphereParams().uniform(0);
        this.heightFogParams = HeightFogParams().uniform(0);
        this.srgbOut = pb.int().uniform(0);
        if (volumetric) {
          declareVolumetricFogUniforms(this);
        }
        if (localSkyMode) {
          declareLocalFogVolumeUniforms(this, localSkyMode === 'uniform');
          if (localSkyMode === 'shTexture' || localSkyMode === 'shBuffer') {
            declareFogSkyLight(this, localSkyMode);
          }
          if (localTiled) {
            declareLocalFogVolumeTiles(this);
          }
        }
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          this.$l.depthValue = noDepth
            ? pb.float(DEPTH_FARTHEST)
            : pb.textureSample(this.depthTex, this.$inputs.uv).r;
          this.$l.clipSpacePos = pb.vec4(
            pb.sub(pb.mul(this.$inputs.uv, 2), pb.vec2(1)),
            ShaderHelper.deviceDepthToClipZ(this, this.depthValue),
            1
          );
          this.$l.hPos = pb.mul(this.invProjViewMatrix, this.clipSpacePos);
          this.$l.worldPos = pb.div(this.$l.hPos, this.$l.hPos.w).xyz;
          this.$l.isSky = ShaderHelper.isFarthestDepth(this, this.$l.depthValue);
          if (volumetric) {
            const params = this[UNIFORM_NAME_VOLUMETRIC_FOG_PARAMS];
            this.$l.viewDepth = ShaderHelper.nonLinearDepthToLinear(
              this,
              this.depthValue,
              this.cameraNearFar
            );
            // The height fog leaves out the span the volume covers
            this.$l.excludeDistance = volumetricFogExcludeDistance(
              this,
              params[1].y,
              pb.length(pb.sub(this.worldPos, this.cameraPosition)),
              this.viewDepth
            );
          }
          if (localTiled) {
            this.$l.localTileMask = localFogVolumeTileMask(this, this.$inputs.uv);
          }
          this.$l.color = calculateFog(
            this,
            this.withAerialPerspective,
            this.fogType,
            this.atmosphereParams,
            this.heightFogParams,
            this.$inputs.uv,
            this.isSky,
            this.cameraPosition,
            this.worldPos,
            0,
            this.apLut,
            this.skyDistantLightLut,
            this.skyLightCubemap,
            volumetric ? this.excludeDistance : 0,
            localSkyMode ? localFogVolumeHeightFogClearing(localTiled ? this.localTileMask : null) : null
          );
          if (localSkyMode) {
            // In front of the height fog, behind the volumetric fog, which takes in the span of
            // the volumes it covers
            this.color = compositeLocalFogVolumes(
              this,
              localFogVolumeContribution(
                this,
                localSkyMode,
                LFV_FOG_PASS_SKY_NAMES,
                true,
                this.cameraPosition,
                this.worldPos,
                volumetric ? this.excludeDistance : 0,
                localTiled ? this.localTileMask : null
              ),
              this.color
            );
          }
          if (volumetric) {
            const params = this[UNIFORM_NAME_VOLUMETRIC_FOG_PARAMS];
            this.color = compositeVolumetricFog(
              this,
              this[UNIFORM_NAME_VOLUMETRIC_FOG],
              params[0],
              params[1],
              this.$inputs.uv,
              this.viewDepth,
              this.isSky,
              this.color
            );
          }
          this.$if(pb.equal(this.srgbOut, 0), function () {
            this.$outputs.outColor = this.color;
          }).$else(function () {
            this.$outputs.outColor = pb.vec4(linearToGamma(this, this.color.rgb), this.color.a);
          });
        });
      }
    })!;
    program.name = `${volumetric ? '@FogVolumetric' : noDepth ? '@FogNoDepth' : '@Fog'}${
      localSkyMode ? `+LocalFog_${localSkyMode}${localTiled ? '_tiled' : ''}` : ''
    }`;
    return program;
  }
  /** @internal */
  private static _getSunDir(sunLight?: Nullable<DirectionalLight>) {
    // TODO: reduce GC
    return sunLight?.directionAndCutoff.xyz().scaleBy(-1) ?? ShaderHelper.defaultSunDir;
  }
  /** @internal */
  private static _getSunColor(sunLight?: Nullable<DirectionalLight>) {
    // TODO: reduce GC
    return sunLight?.diffuseAndIntensity ?? new Vector4(1, 1, 1, 10);
  }
  private static _createAtmosphereLUTPrograms(device: AbstractDevice) {
    if (!this.transmittanceLutProgram) {
      this.transmittanceLutProgram = createTransmittanceLutProgram(device);
    }
    if (!this.multiScatteringLutProgram) {
      this.multiScatteringLutProgram = createMultiScatteringLutProgram(device);
    }
    if (!this.skyViewLutProgram) {
      this.skyViewLutProgram = createSkyViewLutProgram(device);
    }
    if (!this.APLutProgram) {
      this.APLutProgram = createAPLutProgram(device);
    }
  }
  private static _createScatterProgram(device: AbstractDevice, cloudMode: CloudMode) {
    const cloud = cloudMode === 'procedural';
    const volumetric = cloudMode === 'volumetric';
    const program = device.buildRenderProgram({
      vertex(pb) {
        this.$inputs.pos = pb.vec3().attrib('position');
        this.worldMatrix = pb.mat4().uniform(0);
        this.viewProjMatrix = pb.mat4().uniform(0);
        this.cameraPos = pb.vec3().uniform(0);
        this.flip = pb.vec4().uniform(0);
        pb.main(function () {
          this.$outputs.worldDirection = pb.mul(this.worldMatrix, pb.vec4(this.$inputs.pos, 0)).xyz;
          this.$builtins.position = pb.mul(
            this.viewProjMatrix,
            pb.vec4(pb.add(this.$outputs.worldDirection, this.cameraPos), 1),
            this.flip
          );
          this.$builtins.position.z = ShaderHelper.farthestClipZ(this, this.$builtins.position.w);
        });
      },
      fragment(pb) {
        this.$outputs.outColor = pb.vec4();
        this.tLut = pb.tex2D().uniform(0);
        this.skyLut = pb.tex2D().uniform(0);
        this.msLut = pb.tex2D().uniform(0);
        this.params = getAtmosphereParamsStruct(pb)().uniform(0);
        this.includeSunDisk = pb.int().uniform(0);
        this.lowerHemisphereBlack = pb.int().uniform(0);
        if (volumetric) {
          this.cloudFrom = pb.tex2D().uniform(0);
          this.cloudTo = pb.tex2D().uniform(0);
          // (blend, delta of cloudFrom, delta of cloudTo, 0)
          this.cloudBlend = pb.vec4().uniform(0);
          // Takes the luminance of cloudFrom and cloudTo to the bake exposure of the sky
          this.cloudScale = pb.vec2().uniform(0);
        }
        if (cloud) {
          this.cloudy = pb.float().uniform(0);
          this.cloudIntensity = pb.float().uniform(0);
          this.time = pb.float().uniform(0);
          this.velocity = pb.vec2().uniform(0);
        }
        this.srgbOut = pb.int().uniform(0);
        this.luminanceScale = pb.float().uniform(0);
        // Takes the sky view LUT to the bake exposure the rest of the sky is at
        this.skyViewLutScale = pb.float().uniform(0);
        // Six-octave fbm. `footprint` is the pixel size in p units: an octave whose features get close
        // to it is faded to its mean (0.5) instead of aliasing into speckles, e.g. seen from space.
        pb.func('noise', [pb.vec3('p'), pb.float('t'), pb.float('footprint')], function () {
          this.$l.p2 = pb.mul(this.p, 0.25);
          this.$l.freq = pb.float(0.25);
          this.$l.f = pb.float(0);
          const octaves: { mul: number; weight: number; dt: number }[] = [
            { mul: 1, weight: 0.5, dt: 0 },
            { mul: 3.02, weight: 0.25, dt: -0.02 },
            { mul: 3.03, weight: 0.125, dt: 0.01 },
            { mul: 3.02, weight: 0.0625, dt: 0 },
            { mul: 3.01, weight: 0.03125, dt: 0 },
            { mul: 3.01, weight: 0.015625, dt: 0 }
          ];
          for (const o of octaves) {
            if (o.mul !== 1) {
              this.p2 = pb.mul(this.p2, o.mul);
              this.freq = pb.mul(this.freq, o.mul);
            }
            if (o.dt !== 0) {
              this.p2.y = pb.add(this.p2.y, pb.mul(this.t, o.dt));
            }
            this.$l.fade = pb.sub(1, pb.smoothStep(0.25, 0.75, pb.mul(this.footprint, this.freq)));
            this.f = pb.add(this.f, pb.mul(pb.mix(0.5, smoothNoise3D(this, this.p2), this.fade), o.weight));
          }
          this.$return(this.f);
        });
        pb.main(function () {
          // Everything below runs in the observer's local frame (up = +Y), see skyViewReferential.
          this.$l.rayDir = pb.normalize(
            pb.mul(this.params.skyViewReferential, pb.vec4(this.$inputs.worldDirection, 0)).xyz
          );
          this.$l.sunDir = this.params.lightDir;
          // Angular size of a pixel, taken here in uniform control flow (WGSL requires it).
          this.$l.pixelAngle = pb.length(pb.fwidth(this.rayDir));
          // The sun disk's anti-aliasing wants the pixel pitch itself; the fwidth sum above runs up
          // to twice that along diagonals, which is fine for fading noise but would blur the rim.
          this.$l.sunPixelAngle = pb.max(pb.length(pb.dpdx(this.rayDir)), pb.length(pb.dpdy(this.rayDir)));
          this.$l.sunColor = pb.vec4();
          this.$l.skyColor = skyBox(
            this,
            this.params,
            this.sunColor,
            this.rayDir,
            pb.float(0.01),
            this.includeSunDisk,
            this.sunPixelAngle,
            pb.div(SKY_OUTPUT_MAX, pb.max(this.luminanceScale, 1e-8)),
            this.tLut,
            this.skyLut,
            this.msLut,
            this.skyViewLutScale
          ).rgb;

          // Procedural cloud layer: a spherical shell 3 km above the ground, so it is seen from
          // below, from above and wrapped around the planet from space. Near the world origin the
          // shell point matches the flat layer this used to be.
          if (cloud) {
            this.$l.eyePos = pb.vec3(0, pb.add(this.params.plantRadius, this.params.observerAltitude), 0);
            this.$l.cloudRadius = pb.add(this.params.plantRadius, 3000);
            this.$l.tCloud = rayIntersectSphere(this, pb.vec3(0), this.cloudRadius, this.eyePos, this.rayDir);
            this.$l.tGround = rayIntersectSphere(
              this,
              pb.vec3(0),
              this.params.plantRadius,
              this.eyePos,
              this.rayDir
            );
            // Below the shell the ray leaves through it unless the ground is in the way; above it the
            // shell is always hit before the ground.
            this.$l.hasCloud = pb.and(
              pb.greaterThan(this.tCloud, 0),
              pb.or(
                pb.greaterThanEqual(this.params.observerAltitude, 3000),
                pb.or(pb.lessThanEqual(this.tGround, 0), pb.lessThan(this.tCloud, this.tGround))
              )
            );
            this.$l.noiseValue = pb.float(0);
            this.$l.cloudColor = pb.vec3(0);
            this.$l.vfactor = pb.float(0);
            this.$if(this.hasCloud, function () {
              this.$l.hitPos = pb.add(this.eyePos, pb.mul(this.rayDir, this.tCloud));
              this.$l.hitUp = pb.normalize(this.hitPos);
              // Anchor the clouds to the planet, not to the observer: back to the world-aligned planet
              // frame (the transpose of the rotation), relative to the planet top at the world origin.
              this.$l.planetHit = pb.mul(pb.vec4(this.hitPos, 0), this.params.skyViewReferential).xyz;
              this.$l.cloudPoint = pb.sub(this.planetHit, pb.vec3(0, this.params.plantRadius, 0));
              this.speed = pb.mul(pb.vec3(this.velocity.x, 0, this.velocity.y), this.time);
              this.$l.noiseScale = pb.float(4e-4);
              this.noiseValue = this.noise(
                pb.mul(pb.add(this.cloudPoint, this.speed), this.noiseScale),
                this.time,
                pb.mul(this.tCloud, this.pixelAngle, this.noiseScale)
              );
              this.noiseValue = pb.add(this.noiseValue, this.cloudy);
              this.noiseValue = pb.smoothStep(1, pb.add(1, this.cloudy), this.noiseValue);
              // Ad hoc lighting, generalized from the flat layer: sun elevation at the cloud times
              // the viewing obliquity, lit from either side. The sun reaches the cloud through the
              // atmosphere above it (planet shadowed on the night side).
              this.$l.cosView = pb.abs(pb.dot(this.rayDir, this.hitUp));
              this.$l.sunIntensity = pb.sqrt(
                pb.max(0, pb.mul(pb.dot(this.hitUp, this.sunDir), this.cosView))
              );
              this.$l.sunAtCloud = transmittanceToSky(this, this.params, this.hitPos, this.sunDir, this.tLut);
              this.cloudColor = pb.mul(
                this.params.lightColor.rgb,
                this.sunAtCloud,
                this.sunIntensity,
                pb.mul(this.noiseValue, this.cloudIntensity)
              );
              // Fade out at grazing angles, where the layer aliases
              this.vfactor = pb.clamp(pb.div(pb.sub(this.cosView, 0.01), pb.sub(0.03, 0.01)), 0, 1);
            });
            this.$l.factor = pb.clamp(pb.mul(this.noiseValue, this.vfactor), 0, 1);
            this.$l.color = pb.mix(this.skyColor, this.cloudColor, this.factor);
          } else if (volumetric) {
            // Cached clouds: (luminance, transmittance) over the sky, blended between the two
            // latest completed maps. Below -delta a map holds no clouds.
            this.$l.color = this.skyColor;
            this.$l.elevation = pb.asin(pb.clamp(this.rayDir.y, -1, 1));
            this.$l.cFrom = pb.vec4(0, 0, 0, 1);
            this.$l.cTo = pb.vec4(0, 0, 0, 1);
            this.$if(pb.greaterThanEqual(this.elevation, pb.neg(this.cloudBlend.y)), function () {
              this.cFrom = pb.textureSampleLevel(
                this.cloudFrom,
                cloudCacheEncode(this, this.rayDir, this.cloudBlend.y),
                0
              );
            });
            this.$if(pb.greaterThanEqual(this.elevation, pb.neg(this.cloudBlend.z)), function () {
              this.cTo = pb.textureSampleLevel(
                this.cloudTo,
                cloudCacheEncode(this, this.rayDir, this.cloudBlend.z),
                0
              );
            });
            this.$l.clouds = pb.mix(
              pb.vec4(pb.mul(this.cFrom.rgb, this.cloudScale.x), this.cFrom.a),
              pb.vec4(pb.mul(this.cTo.rgb, this.cloudScale.y), this.cTo.a),
              this.cloudBlend.x
            );
            this.color = pb.add(pb.mul(this.color, this.clouds.a), this.clouds.rgb);
          } else {
            this.$l.color = this.skyColor;
          }
          this.$if(
            pb.and(pb.notEqual(this.lowerHemisphereBlack, 0), pb.lessThan(this.rayDir.y, 0)),
            function () {
              this.color = pb.vec3(0);
            }
          );
          this.color = pb.min(pb.mul(this.color, this.luminanceScale), pb.vec3(SKY_OUTPUT_MAX));
          this.$if(pb.equal(this.srgbOut, 0), function () {
            this.$outputs.outColor = pb.vec4(this.color, 1);
          }).$else(function () {
            this.$outputs.outColor = pb.vec4(linearToGamma(this, this.color), 1);
          });
        });
      }
    })!;
    program.name = cloud ? '@SkyScatterCloud' : volumetric ? '@SkyScatterVolumetricCloud' : '@SkyScatter';
    return program;
  }
}

/** Cube faces each sky step of a time-sliced rebake renders, two per frame */
const SLICE_FACES: readonly (readonly CubeFace[])[] = [
  [CubeFace.PX, CubeFace.NX],
  [CubeFace.PY, CubeFace.NY],
  [CubeFace.PZ, CubeFace.NZ]
];

/** Swaps the objects two references hold, without releasing either in between */
function swapRefs<T extends IDisposable>(a: DRef<T>, b: DRef<T>) {
  const tmp = new DRef(a.get());
  a.set(b.get());
  b.set(tmp.get());
  tmp.dispose();
}
