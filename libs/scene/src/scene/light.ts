import type { Immutable, Nullable } from '@zephyr3d/base';
import { Matrix4x4, Vector3, Vector4, DWeakRef } from '@zephyr3d/base';
import { GraphNode } from './graph_node';
import type { BoundingVolume } from '../utility/bounding_volume';
import { BoundingBox } from '../utility/bounding_volume';
import { ShadowMapper } from '../shadow/shadowmapper';
import { LIGHT_TYPE_DIRECTIONAL, LIGHT_TYPE_POINT, LIGHT_TYPE_SPOT, LIGHT_TYPE_RECT } from '../values';
import type { Scene } from './scene';

// Cutoff for auto-ranged physical lights; bounds clustered-culling radius.
const PHYSICAL_LIGHT_CUTOFF_LUX = 0.25;

/**
 * Pack a light's color and intensity into the shader's `diffuseAndIntensity` vector.
 *
 * @remarks
 * The color is stored as authored in both lighting modes, matching Filament, which keeps color and
 * intensity strictly separate. Normalizing the color by its luminance (so the photometric value
 * describes total light output regardless of hue) was tried and rejected: a saturated primary has a
 * low Rec.709 luminance, so the division inflates its channels by up to ~13.8x and pushes them out
 * of the half-float range.
 */
function makeColorIntensity(color: Vector4, intensity: number): Vector4 {
  return new Vector4(color.x, color.y, color.z, intensity);
}

/**
 * Base class for any kind of light node
 * @public
 */
export abstract class BaseLight extends GraphNode {
  /** @internal */
  protected _type: number;
  /** @internal */
  protected _intensity: number;
  /** @internal */
  protected _positionRange: Nullable<Vector4>;
  /** @internal */
  protected _directionCutoff: Nullable<Vector4>;
  /** @internal */
  protected _diffuseIntensity: Nullable<Vector4>;
  /** @internal */
  protected _extraParams: Nullable<Vector4>;
  /**
   * Creates a light node
   * @param scene - The scene to which the light node belongs
   * @param type - Type of the light node
   */
  constructor(scene: Scene, type: number) {
    super(scene);
    this._intensity = 1;
    this._type = type;
    this._positionRange = null;
    this._directionCutoff = null;
    this._diffuseIntensity = null;
    this._extraParams = null;
  }
  /** Gets the light type */
  get lightType() {
    return this._type;
  }
  /** Intensity of the light */
  get intensity() {
    return this._intensity;
  }
  set intensity(val) {
    this.setIntensity(val);
  }
  /**
   * Position and range of the light
   *
   * @remarks
   * Gets the position in world space of the light.
   * Light range is encoded into the W component.
   */
  get positionAndRange(): Immutable<Vector4> {
    if (!this._positionRange) {
      this.computeUniforms();
    }
    return this._positionRange!;
  }
  /**
   * Direction and cutoff of the light
   *
   * @remarks
   * Gets the direction in world space of the light
   * Light cutoff (for spot light only) is encoded into the W component.
   */
  get directionAndCutoff() {
    if (!this._directionCutoff) {
      this.computeUniforms();
    }
    return this._directionCutoff!;
  }
  /**
   * Color and intensity of the light
   *
   * @remarks
   * Gets the color of the light.
   * Light intensity is encoded into the W component.
   */
  get diffuseAndIntensity() {
    if (!this._diffuseIntensity) {
      this.computeUniforms();
    }
    return this._diffuseIntensity!;
  }
  /**
   * Extra parameters of the light
   *
   * @remarks
   * Custom data for advanced light types.
   */
  get extraParams() {
    if (!this._extraParams) {
      this.computeUniforms();
    }
    return this._extraParams!;
  }
  /**
   * View matrix of the light
   *
   * @remarks
   * The view matrix of the light is used to transform a point
   * from the world space to the light space.
   */
  get viewMatrix(): Immutable<Matrix4x4> {
    return this.invWorldMatrix;
  }
  /**
   * Sets the intensity of the light
   * @param val - Intensity of the light
   * @returns self
   */
  setIntensity(val: number) {
    if (this._intensity !== val) {
      this._intensity = val;
      this.invalidateUniforms();
    }
    return this;
  }
  /** @internal */
  invalidateUniforms() {
    this._positionRange = null;
    this._directionCutoff = null;
    this._diffuseIntensity = null;
    this._extraParams = null;
  }
  /** {@inheritDoc SceneNode.isLight} */
  isLight(): this is BaseLight {
    return true;
  }
  /** {@inheritDoc SceneNode.isPunctualLight} */
  isPunctualLight(): this is PunctualLight {
    return false;
  }
  /** returns true if this is a directional light */
  isDirectionLight(): this is DirectionalLight {
    return false;
  }
  /** returns true if this is a point light */
  isPointLight(): this is PointLight {
    return false;
  }
  /** returns true if this is a spot light */
  isSpotLight(): this is SpotLight {
    return false;
  }
  /** returns true if this is a rect light */
  isRectLight(): this is RectLight {
    return false;
  }
  /** @internal */
  abstract computeUniforms(): void;
}

/*
export abstract class AmbientLight extends BaseLight {
  constructor(scene: Scene, type: number) {
    super(scene, type);
  }
  isAmbientLight(): this is AmbientLight {
    return true;
  }
}
*/

/**
 * Base class for any kind of puncual light
 * @public
 */
export class PunctualLight extends BaseLight {
  /** @internal */
  protected _color!: Vector4;
  /** @internal */
  protected _castShadow!: boolean;
  /** @internal */
  protected _transmission!: boolean;
  /** @internal */
  protected _contactShadowLength!: number;
  /** @internal */
  protected _contactShadowLengthInWS!: boolean;
  /** @internal */
  protected _contactShadowCastingIntensity!: number;
  /** @internal */
  protected _volumetricScatteringIntensity!: number;
  /** @internal */
  protected _shadowMapper!: ShadowMapper;
  /**
   * Creates an instance of punctual light
   * @param scene - The scene to which the punctual light belongs
   * @param type - The light type
   */
  constructor(scene: Scene, type: number) {
    super(scene, type);
    this.ensurePunctualState();
  }
  /**
   * {@inheritDoc SceneNode.computeWorldBoundingVolume}
   *
   * @remarks
   * The local bounds are built from the range in world units, the same value
   * the shader uses, so they are placed with the world rotation and position
   * only. Scaling a light changes neither its reach nor its cone.
   *
   * @override
   */
  computeWorldBoundingVolume(localBV: Nullable<BoundingVolume>): Nullable<BoundingVolume> {
    if (!localBV) {
      return null;
    }
    const m = new Matrix4x4(this.worldMatrix as Matrix4x4);
    for (let i = 0; i < 3; i++) {
      m.setRow(i, m.getRow(i).inplaceNormalize());
    }
    return localBV.transform(m);
  }
  /** @internal */
  protected ensurePunctualState() {
    if (!this._color) {
      this._color = Vector4.one();
    }
    if (this._castShadow == null) {
      this._castShadow = false;
    }
    if (this._transmission == null) {
      this._transmission = false;
    }
    if (this._contactShadowLength == null) {
      this._contactShadowLength = 0;
    }
    if (this._contactShadowLengthInWS == null) {
      this._contactShadowLengthInWS = false;
    }
    if (this._contactShadowCastingIntensity == null) {
      this._contactShadowCastingIntensity = 1;
    }
    if (this._volumetricScatteringIntensity == null) {
      this._volumetricScatteringIntensity = 1;
    }
    if (!this._shadowMapper) {
      this._shadowMapper = new ShadowMapper(this);
    }
  }
  /** Color of the light */
  get color() {
    this.ensurePunctualState();
    return this._color.clone();
  }
  /**
   * Whether the light gives off any light: some color at some intensity. A light that does not is
   * neither shaded nor shadowed, as it would otherwise still cost every pixel within its range.
   * @internal
   */
  get emitsLight() {
    const c = this.diffuseAndIntensity;
    return Math.max(c.x, c.y, c.z) * c.w > 0;
  }
  set color(color) {
    this.setColor(color);
  }
  /**
   * Sets color of the light
   * @param color - The color to set
   * @returns self
   */
  setColor(color: Vector4 | Vector3) {
    this.ensurePunctualState();
    this._color.set(color);
    this.invalidateUniforms();
    return this;
  }
  /** Whether this light casts shadows */
  get castShadow() {
    this.ensurePunctualState();
    return this._castShadow;
  }
  set castShadow(b) {
    this.setCastShadow(b);
  }
  /**
   * Sets whether this light casts shadows
   * @param b - true if the light casts shadows
   * @returns self
   */
  setCastShadow(b: boolean): this {
    this.ensurePunctualState();
    if (this._castShadow !== !!b) {
      this._castShadow = !!b;
      if (this._castShadow && this.isDirectionLight() && !this.shadow.shadowRegion) {
        this.shadow.updateDirectionalShadowRegion(true);
      }
    }
    return this;
  }
  /** The shadow mapper for this light */
  get shadow() {
    this.ensurePunctualState();
    return this._shadowMapper;
  }
  /**
   * Whether this light contributes back-lit subsurface transmission. Off by default.
   *
   * @public
   */
  get transmission() {
    this.ensurePunctualState();
    return this._transmission;
  }
  set transmission(b) {
    this.setTransmission(b);
  }
  /**
   * Sets whether this light contributes back-lit subsurface transmission.
   * @param b - true to enable transmission for this light
   * @returns self
   */
  setTransmission(b: boolean): this {
    this.ensurePunctualState();
    this._transmission = !!b;
    return this;
  }
  /**
   * Length of the screen-space ray traced towards the light for sharp contact
   * shadows. Zero disables them.
   *
   * @public
   */
  get contactShadowLength() {
    this.ensurePunctualState();
    return this._contactShadowLength;
  }
  set contactShadowLength(val) {
    this.ensurePunctualState();
    this._contactShadowLength = Math.max(0, Number(val) || 0);
  }
  /**
   * Whether {@link PunctualLight.contactShadowLength} is in world units rather
   * than a fraction of the screen height.
   *
   * @public
   */
  get contactShadowLengthInWS() {
    this.ensurePunctualState();
    return this._contactShadowLengthInWS;
  }
  set contactShadowLengthInWS(val) {
    this.ensurePunctualState();
    this._contactShadowLengthInWS = !!val;
  }
  /**
   * Darkness of contact shadows, 0 = none, 1 = fully shadowed.
   *
   * @public
   */
  get contactShadowCastingIntensity() {
    this.ensurePunctualState();
    return this._contactShadowCastingIntensity;
  }
  set contactShadowCastingIntensity(val) {
    this.ensurePunctualState();
    this._contactShadowCastingIntensity = Math.min(1, Math.max(0, Number(val) || 0));
  }
  /**
   * How brightly the light shows in the volumetric fog, as glow and shafts, scaling what the fog
   * scatters of it; 0 leaves it out of the fog. Default 1.
   *
   * @public
   */
  get volumetricScatteringIntensity() {
    this.ensurePunctualState();
    return this._volumetricScatteringIntensity;
  }
  set volumetricScatteringIntensity(val) {
    this.ensurePunctualState();
    this._volumetricScatteringIntensity = Math.max(0, Number(val) || 0);
  }
  /**
   * {@inheritDoc BaseLight.isPunctualLight}
   * @override
   */
  isPunctualLight(): this is PunctualLight {
    return true;
  }
  /** @internal */
  protected _onTransformChanged(invalidateLocal: boolean) {
    super._onTransformChanged(invalidateLocal);
    this.invalidateUniforms();
  }
  /**
   * Enters the scene's lights (see {@link Scene.lights}). Called from the base constructor when
   * the light is made with a scene, before the fields of this class are set.
   * @internal
   */
  protected _onAttached() {
    super._onAttached();
    this.scene!._addLight(this);
  }
  /** Leaves the scene's lights. @internal */
  protected _onDetached() {
    super._onDetached();
    this.scene?._removeLight(this);
  }
  /** Disposes the punctual light node */
  protected onDispose() {
    super.onDispose();
    this._shadowMapper?.dispose();
  }
  /** @internal */
  computeUniforms() {}
}

/**
 * Directional light
 * @public
 */
export class DirectionalLight extends PunctualLight {
  private static readonly _currentSunLight: WeakMap<Scene, DWeakRef<DirectionalLight>> = new WeakMap();
  private _illuminance: number;
  private _castVolumetricShadow: boolean;
  private _castCloudShadows: boolean;
  private _cloudShadowExtent: number;
  private _cloudShadowMapResolutionScale: number;
  private _cloudShadowRaySampleCountScale: number;
  private _cloudShadowStrength: number;
  private _cloudShadowOnSurfaceStrength: number;
  private _cloudShadowOnAtmosphereStrength: number;
  private _cloudShadowDepthBias: number;
  /**
   * Creates an instance of directional light
   * @param scene - The scene to which the light belongs
   */
  constructor(scene: Scene) {
    super(scene, LIGHT_TYPE_DIRECTIONAL);
    this.intensity = 10;
    this._illuminance = 100000;
    this._castVolumetricShadow = true;
    this._castCloudShadows = false;
    this._cloudShadowExtent = 150000;
    // Half resolution keeps the trace affordable on integrated GPUs
    this._cloudShadowMapResolutionScale = 0.5;
    this._cloudShadowRaySampleCountScale = 1;
    this._cloudShadowStrength = 1;
    this._cloudShadowOnSurfaceStrength = 1;
    this._cloudShadowOnAtmosphereStrength = 1;
    this._cloudShadowDepthBias = 0;
    if (!DirectionalLight.getSunLight(scene)) {
      DirectionalLight.setSunLight(scene, this);
    }
  }
  /** Physical illuminance in lux. */
  get illuminance() {
    return this._illuminance;
  }
  set illuminance(val: number) {
    const illuminance = Math.max(0, val);
    if (illuminance !== this._illuminance) {
      this._illuminance = illuminance;
      this.invalidateUniforms();
    }
  }
  /**
   * Whether this light's shadows, and the cloud shadows when it casts them, reach into the
   * volumetric fog, as light shafts; without them it lights the fog evenly. Default true.
   *
   * @public
   */
  get castVolumetricShadow() {
    return this._castVolumetricShadow;
  }
  set castVolumetricShadow(val: boolean) {
    this._castVolumetricShadow = !!val;
  }
  /**
   * Whether the volumetric clouds shade this light, when it is the sun light. Default false.
   */
  get castCloudShadows() {
    return this._castCloudShadows;
  }
  set castCloudShadows(val: boolean) {
    this._castCloudShadows = !!val;
  }
  /**
   * Size of the area around the camera the cloud shadow map covers, in atmosphere meters: it
   * reaches twice this to each side. Smaller gives finer cloud shadows. Default 150000.
   */
  get cloudShadowExtent() {
    return this._cloudShadowExtent;
  }
  set cloudShadowExtent(val: number) {
    this._cloudShadowExtent = Math.max(1000, val);
  }
  /** Scales the cloud shadow map resolution (512 at 1, halved by its filter). Default 0.5. */
  get cloudShadowMapResolutionScale() {
    return this._cloudShadowMapResolutionScale;
  }
  set cloudShadowMapResolutionScale(val: number) {
    this._cloudShadowMapResolutionScale = Math.min(8, Math.max(0.25, val));
  }
  /** Scales the samples traced through the clouds per cloud shadow map texel. Default 1. */
  get cloudShadowRaySampleCountScale() {
    return this._cloudShadowRaySampleCountScale;
  }
  set cloudShadowRaySampleCountScale(val: number) {
    this._cloudShadowRaySampleCountScale = Math.min(8, Math.max(0.25, val));
  }
  /** Scales the cloud optical depth the shadow is computed from. Default 1. */
  get cloudShadowStrength() {
    return this._cloudShadowStrength;
  }
  set cloudShadowStrength(val: number) {
    this._cloudShadowStrength = Math.max(0, val);
  }
  /** How much of the cloud shadow reaches lit surfaces, 0 to 1. Default 1. */
  get cloudShadowOnSurfaceStrength() {
    return this._cloudShadowOnSurfaceStrength;
  }
  set cloudShadowOnSurfaceStrength(val: number) {
    this._cloudShadowOnSurfaceStrength = Math.min(1, Math.max(0, val));
  }
  /** How much of the cloud shadow reaches the atmosphere, 0 to 1. Default 1. */
  get cloudShadowOnAtmosphereStrength() {
    return this._cloudShadowOnAtmosphereStrength;
  }
  set cloudShadowOnAtmosphereStrength(val: number) {
    this._cloudShadowOnAtmosphereStrength = Math.min(1, Math.max(0, val));
  }
  /** Moves where the cloud shadow starts along the light, in meters. Default 0. */
  get cloudShadowDepthBias() {
    return this._cloudShadowDepthBias;
  }
  set cloudShadowDepthBias(val: number) {
    this._cloudShadowDepthBias = val;
  }
  static getSunLight(scene: Scene) {
    return this._currentSunLight.get(scene)?.get() ?? null;
  }
  static setSunLight(scene: Scene, light: Nullable<DirectionalLight>) {
    if (light && scene !== light.scene) {
      throw new Error('setSunLight(): Light does not belongs to scene');
    }
    const ref = this._currentSunLight.get(scene);
    if (!ref) {
      this._currentSunLight.set(scene, new DWeakRef(light));
    } else {
      ref.set(light);
    }
  }
  /**
   * true if the light was defined as sun light
   *
   * @remarks
   * Only one directional light will be marked as sun light.
   **/
  get sunLight(): boolean {
    return DirectionalLight.getSunLight(this.scene!) === this;
  }
  set sunLight(val) {
    if (val) {
      DirectionalLight.setSunLight(this.scene!, this);
    } else if (DirectionalLight.getSunLight(this.scene!) === this) {
      DirectionalLight.setSunLight(this.scene!, null);
    }
  }
  /**
   * {@inheritDoc BaseLight.isDirectionLight}
   * @override
   */
  isDirectionLight(): this is DirectionalLight {
    return true;
  }
  /** @internal */
  computeBoundingVolume() {
    return null;
  }
  /** @internal */
  computeUniforms() {
    const a = this.worldMatrix.getRow(3);
    const b = this.worldMatrix.getRow(2).scaleBy(-1);
    this._positionRange = new Vector4(a.x, a.y, a.z, -1);
    this._directionCutoff = new Vector4(b.x, b.y, b.z, 0);
    const physical = this.scene?.lightingMode === 'physical';
    this._diffuseIntensity = makeColorIntensity(this.color, physical ? this.illuminance : this.intensity);
    this._extraParams = new Vector4(0, 0, 0, this.lightType);
  }
  // adapt from DXSDK
  /*
  private _computeNearAndFar(
    frustumMin: Vector3,
    frustumMax: Vector3,
    aabbLightSpace: Vector3[]
  ): [number, number] {
    type Triangle = { pt: [Vector3, Vector3, Vector3]; culled: boolean };
    function dupTriangle(src: Triangle): Triangle {
      return {
        pt: [
          src.pt[0] ? new Vector3(src.pt[0]) : null,
          src.pt[1] ? new Vector3(src.pt[1]) : null,
          src.pt[2] ? new Vector3(src.pt[2]) : null
        ],
        culled: src.culled
      };
    }
    let nearPlane = Number.MAX_VALUE;
    let farPlane = -Number.MAX_VALUE;
    const triangleList: Triangle[] = Array.from({ length: 16 }).map((val) => ({
      pt: [null, null, null],
      culled: false
    }));
    let triangleCount = 1;
    triangleList[0].pt[0] = aabbLightSpace[0];
    triangleList[0].pt[1] = aabbLightSpace[1];
    triangleList[0].pt[2] = aabbLightSpace[2];
    const triIndices = [
      0, 1, 2, 1, 2, 3, 4, 5, 6, 5, 6, 7, 0, 2, 4, 2, 4, 6, 1, 3, 5, 3, 5, 7, 0, 1, 4, 1, 4, 5, 2, 3, 6, 3, 6,
      7
    ];
    const pointPassesCollision: number[] = [0, 0, 0];
    const minx = frustumMin.x;
    const maxx = frustumMax.x;
    const miny = frustumMin.y;
    const maxy = frustumMax.y;
    for (let i = 0; i < 12; i++) {
      triangleList[0].pt[0] = aabbLightSpace[triIndices[i * 3 + 0]];
      triangleList[0].pt[1] = aabbLightSpace[triIndices[i * 3 + 1]];
      triangleList[0].pt[2] = aabbLightSpace[triIndices[i * 3 + 2]];
      triangleList[0].culled = false;
      triangleCount = 1;
      for (let j = 0; j < 4; j++) {
        let edge: number, comp: number;
        if (j === 0) {
          edge = minx;
          comp = 0;
        } else if (j === 1) {
          edge = maxx;
          comp = 0;
        } else if (j === 2) {
          edge = miny;
          comp = 1;
        } else {
          edge = maxy;
          comp = 1;
        }
        let k = 0;
        while (k < triangleCount) {
          if (!triangleList[k].culled) {
            let insideVertCount = 0;
            let tempOrder: Vector3 = null;
            if (j === 0) {
              for (let t = 0; t < 3; t++) {
                if (triangleList[k].pt[t].x > minx) {
                  pointPassesCollision[t] = 1;
                } else {
                  pointPassesCollision[t] = 0;
                }
                insideVertCount += pointPassesCollision[t];
              }
            } else if (j === 1) {
              for (let t = 0; t < 3; t++) {
                if (triangleList[k].pt[t].x < maxx) {
                  pointPassesCollision[t] = 1;
                } else {
                  pointPassesCollision[t] = 0;
                }
                insideVertCount += pointPassesCollision[t];
              }
            } else if (j === 2) {
              for (let t = 0; t < 3; t++) {
                if (triangleList[k].pt[t].y > miny) {
                  pointPassesCollision[t] = 1;
                } else {
                  pointPassesCollision[t] = 0;
                }
                insideVertCount += pointPassesCollision[t];
              }
            } else {
              for (let t = 0; t < 3; t++) {
                if (triangleList[k].pt[t].y < maxy) {
                  pointPassesCollision[t] = 1;
                } else {
                  pointPassesCollision[t] = 0;
                }
                insideVertCount += pointPassesCollision[t];
              }
            }
            if (pointPassesCollision[1] && !pointPassesCollision[0]) {
              tempOrder = triangleList[k].pt[0];
              triangleList[k].pt[0] = triangleList[k].pt[1];
              triangleList[k].pt[1] = tempOrder;
              pointPassesCollision[0] = 1;
              pointPassesCollision[1] = 0;
            }
            if (pointPassesCollision[2] && !pointPassesCollision[1]) {
              tempOrder = triangleList[k].pt[1];
              triangleList[k].pt[1] = triangleList[k].pt[2];
              triangleList[k].pt[2] = tempOrder;
              pointPassesCollision[1] = 1;
              pointPassesCollision[2] = 0;
            }
            if (pointPassesCollision[1] && !pointPassesCollision[0]) {
              tempOrder = triangleList[k].pt[0];
              triangleList[k].pt[0] = triangleList[k].pt[1];
              triangleList[k].pt[1] = tempOrder;
              pointPassesCollision[0] = 1;
              pointPassesCollision[1] = 0;
            }
            if (insideVertCount === 0) {
              triangleList[k].culled = true;
            } else if (insideVertCount === 1) {
              triangleList[k].culled = false;
              const v0Tov1 = Vector3.sub(triangleList[k].pt[1], triangleList[k].pt[0]);
              const v0Tov2 = Vector3.sub(triangleList[k].pt[2], triangleList[k].pt[0]);
              const hitPointTimeRatio = edge - triangleList[k].pt[0][comp];
              const distanceAlongV1 = hitPointTimeRatio / v0Tov1[comp];
              const distanceAloneV2 = hitPointTimeRatio / v0Tov2[comp];
              v0Tov1.scaleBy(distanceAlongV1);
              v0Tov1.addBy(triangleList[k].pt[0]);
              v0Tov2.scaleBy(distanceAloneV2);
              v0Tov2.addBy(triangleList[k].pt[0]);
              triangleList[k].pt[1] = v0Tov2;
              triangleList[k].pt[2] = v0Tov1;
            } else if (insideVertCount === 2) {
              triangleList[triangleCount] = dupTriangle(triangleList[k + 1]);
              triangleList[k].culled = false;
              triangleList[k + 1].culled = false;
              const v2Tov0 = Vector3.sub(triangleList[k].pt[0], triangleList[k].pt[2]);
              const v2Tov1 = Vector3.sub(triangleList[k].pt[1], triangleList[k].pt[2]);
              const hitPointTime_2_0 = edge - triangleList[k].pt[2][comp];
              const distanceAloneVec_2_0 = hitPointTime_2_0 / v2Tov0[comp];
              v2Tov0.scaleBy(distanceAloneVec_2_0);
              v2Tov0.addBy(triangleList[k].pt[2]);
              triangleList[k + 1].pt[0] = new Vector3(triangleList[k].pt[0]);
              triangleList[k + 1].pt[1] = new Vector3(triangleList[k].pt[1]);
              triangleList[k + 1].pt[2] = v2Tov0;
              const hitPointTime_2_1 = edge - triangleList[k].pt[2][comp];
              const distanceAloneVec_2_1 = hitPointTime_2_1 / v2Tov1[comp];
              v2Tov1.scaleBy(distanceAloneVec_2_1);
              v2Tov1.addBy(triangleList[k].pt[2]);
              triangleList[k].pt[0] = new Vector3(triangleList[k + 1].pt[1]);
              triangleList[k].pt[1] = new Vector3(triangleList[k + 1].pt[2]);
              triangleList[k].pt[2] = v2Tov1;
              triangleCount++;
              k++;
            } else {
              triangleList[k].culled = false;
            }
          }
          k++;
        }
      }
      for (let index = 0; index < triangleCount; index++) {
        if (!triangleList[index].culled) {
          for (let v = 0; v < 3; v++) {
            const z = triangleList[index].pt[v].z;
            if (nearPlane > z) {
              nearPlane = z;
            }
            if (farPlane < z) {
              farPlane = z;
            }
          }
        }
      }
    }
    return [nearPlane, farPlane];
  }
  */
}

/**
 * Point light
 * @public
 */
export class PointLight extends PunctualLight {
  /** @internal */
  protected _range: number;
  /** @internal */
  protected _diffuseScale: number;
  /** @internal */
  protected _specularScale: number;
  /** @internal */
  protected _sourceRadius: number;
  /** @internal Physical luminous intensity in candela. */
  protected _luminousIntensity: number;
  /**
   * Creates an instance of point light
   * @param scene - The scene to which the light belongs
   */
  constructor(scene: Scene) {
    super(scene, LIGHT_TYPE_POINT);
    this._range = 0;
    this._diffuseScale = 1;
    this._specularScale = 1;
    this._sourceRadius = 0;
    this._luminousIntensity = 100;
    this.invalidateBoundingVolume();
  }
  /** The range of the light */
  get range() {
    return this._range;
  }
  set range(val: number) {
    this.setRange(val);
  }
  /** Diffuse scale of the point light */
  get diffuseScale() {
    return this._diffuseScale;
  }
  set diffuseScale(val: number) {
    this.setDiffuseScale(val);
  }
  /** Specular scale of the point light */
  get specularScale() {
    return this._specularScale;
  }
  set specularScale(val: number) {
    this.setSpecularScale(val);
  }
  /** Source radius of the point light */
  get sourceRadius() {
    return this._sourceRadius;
  }
  set sourceRadius(val: number) {
    this.setSourceRadius(val);
  }
  /** Physical luminous intensity in candela. */
  get luminousIntensity() {
    return this._luminousIntensity;
  }
  set luminousIntensity(val: number) {
    const intensity = Math.max(0, val);
    if (intensity !== this._luminousIntensity) {
      this._luminousIntensity = intensity;
      this.invalidateUniforms();
      // computeUniforms caps a set range by the derived one too, so the bounds follow either way.
      this.invalidateBoundingVolume();
    }
  }
  /**
   * One-sided luminous flux in lumen.
   *
   * @remarks
   * Derived from {@link luminousIntensity} with Filament's point-light conversion, `Φ = 4π·I`.
   */
  get luminousPower() {
    return this._luminousIntensity * 4 * Math.PI;
  }
  set luminousPower(val: number) {
    this.luminousIntensity = Math.max(0, val) / (4 * Math.PI);
  }
  /**
   * Sets the range of the light
   * @param val - The value to set
   * @returns self
   */
  setRange(val: number) {
    val = val < 0 ? 0 : val;
    if (this._range !== val) {
      this._range = val;
      this.invalidateUniforms();
      this.invalidateBoundingVolume();
    }
    return this;
  }
  /**
   * {@inheritDoc BaseLight.setIntensity}
   * @override
   */
  setIntensity(val: number) {
    const changed = val !== this._intensity;
    super.setIntensity(val);
    // The range is capped by the one the intensity gives, and with it the culling bounds.
    if (changed) {
      this.invalidateBoundingVolume();
    }
    return this;
  }
  /**
   * Sets the diffuse scale of the light
   * @param val - The value to set
   * @returns self
   */
  setDiffuseScale(val: number) {
    val = val < 0 ? 0 : val;
    if (this._diffuseScale !== val) {
      this._diffuseScale = val;
      this.invalidateUniforms();
      this.invalidateBoundingVolume();
    }
    return this;
  }
  /**
   * Sets the specular scale of the light
   * @param val - The value to set
   * @returns self
   */
  setSpecularScale(val: number) {
    val = val < 0 ? 0 : val;
    if (this._specularScale !== val) {
      this._specularScale = val;
      this.invalidateUniforms();
      this.invalidateBoundingVolume();
    }
    return this;
  }
  /**
   * Sets the source radius of the light
   * @param val - The value to set
   * @returns self
   */
  setSourceRadius(val: number) {
    val = val < 0 ? 0 : val;
    if (this._sourceRadius !== val) {
      this._sourceRadius = val;
      this.invalidateUniforms();
    }
    return this;
  }
  /**
   * {@inheritDoc BaseLight.isPointLight}
   * @override
   */
  isPointLight(): this is PointLight {
    return true;
  }
  /** @internal */
  computeBoundingVolume() {
    const range = this.positionAndRange.w;
    const bbox = new BoundingBox();
    bbox.minPoint = new Vector3(-range, -range, -range);
    bbox.maxPoint = new Vector3(range, range, range);
    return bbox;
  }
  /** @internal */
  computeUniforms() {
    const a = this.worldMatrix.getRow(3);
    const b = this.worldMatrix.getRow(2);
    const physical = this.scene?.lightingMode === 'physical';
    const metersPerUnit = this.scene?.metersPerUnit ?? 1;
    // diffuse/specular scales still multiply the shaded result, so the auto-derived influence
    // radius has to account for them. SpotLight has no equivalent scales, hence no such factor.
    const physicalScale = Math.max(this._diffuseScale, this._specularScale);
    const calculatedRange = physical
      ? Math.sqrt(Math.max(0, this.luminousIntensity * physicalScale) / PHYSICAL_LIGHT_CUTOFF_LUX) /
        metersPerUnit
      : 32 * Math.sqrt(Math.max(0.0001, this.intensity * physicalScale));
    // An authored range is the light's reach, as for spot and rect lights; the cutoff only stands
    // in when there is none. Capping it by the cutoff cut a dim light (an oil lantern) off where
    // it still lights a night scene: 0.25 lux is full moonlight. Legacy keeps its cap.
    const range =
      this.range <= 0 ? calculatedRange : physical ? this.range : Math.min(this.range, calculatedRange);
    const resolvedIntensity = physical
      ? this.luminousIntensity / (metersPerUnit * metersPerUnit)
      : this.intensity;
    this._positionRange = new Vector4(a.x, a.y, a.z, range);
    this._directionCutoff = new Vector4(b.x, b.y, b.z, -1);
    this._diffuseIntensity = makeColorIntensity(this.color, resolvedIntensity);
    this._extraParams = new Vector4(
      this._diffuseScale,
      this._specularScale,
      this._sourceRadius,
      this.lightType
    );
  }
}

/**
 * Spot light
 * @public
 */
export class SpotLight extends PunctualLight {
  /** @internal Smallest cone half-angle, matching Filament's 0.5 degree clamp. */
  private static readonly MIN_CONE_ANGLE = (0.5 * Math.PI) / 180;
  /** @internal */
  protected _range: number;
  /** @internal */
  protected _cutoff: number;
  /** @internal Physical luminous intensity in candela. */
  protected _luminousIntensity: number;
  /** @internal Physical inner cone half-angle in radians. */
  protected _innerConeAngle: number;
  /** @internal Physical outer cone half-angle in radians. */
  protected _outerConeAngle: number;
  /**
   * Creates an instance of spot light
   * @param scene - The scene to which the light belongs
   */
  constructor(scene: Scene) {
    super(scene, LIGHT_TYPE_SPOT);
    this._range = 0;
    this._cutoff = Math.cos(Math.PI / 4);
    this._luminousIntensity = 1000;
    this._innerConeAngle = Math.PI / 8;
    this._outerConeAngle = Math.PI / 4;
    this.invalidateBoundingVolume();
  }
  /** The range of the light */
  get range() {
    return this._range;
  }
  set range(val: number) {
    this.setRange(val);
  }
  /**
   * Sets the range of the light
   * @param val - The value to set
   * @returns self
   */
  setRange(val: number) {
    val = val < 0 ? 0 : val;
    if (this._range !== val) {
      this._range = val;
      this.invalidateUniforms();
      this.invalidateBoundingVolume();
    }
    return this;
  }
  /**
   * {@inheritDoc BaseLight.setIntensity}
   * @override
   */
  setIntensity(val: number) {
    const changed = val !== this._intensity;
    super.setIntensity(val);
    // The automatic range follows the intensity, and with it the culling bounds.
    if (changed && this._range <= 0) {
      this.invalidateBoundingVolume();
    }
    return this;
  }
  /** The cutoff of the light */
  get cutoff() {
    return this._cutoff;
  }
  set cutoff(val: number) {
    this.setCutoff(val);
  }
  /** Physical luminous intensity in candela. */
  get luminousIntensity() {
    return this._luminousIntensity;
  }
  set luminousIntensity(val: number) {
    const intensity = Math.max(0, val);
    if (intensity !== this._luminousIntensity) {
      this._luminousIntensity = intensity;
      this.invalidateUniforms();
      if (this._range <= 0) {
        this.invalidateBoundingVolume();
      }
    }
  }
  /**
   * One-sided luminous flux in lumen.
   *
   * @remarks
   * Derived from {@link luminousIntensity} with Filament's focused-spot conversion,
   * `Φ = I · 2π(1 - cos(θouter))`, so authoring in either unit stays consistent.
   */
  get luminousPower() {
    return this._luminousIntensity * SpotLight.luminousPowerPerIntensity(this._outerConeAngle);
  }
  set luminousPower(val: number) {
    this.luminousIntensity = Math.max(0, val) / SpotLight.luminousPowerPerIntensity(this._outerConeAngle);
  }
  /** @internal Filament focused-spot conversion factor: 2π(1 - cos(θouter)). */
  private static luminousPowerPerIntensity(outerConeAngle: number) {
    return Math.max(2 * Math.PI * (1 - Math.cos(outerConeAngle)), 1e-6);
  }
  /** Physical inner cone half-angle in radians. */
  get innerConeAngle() {
    return this._innerConeAngle;
  }
  set innerConeAngle(val: number) {
    // Filament clamps to [0.5 degrees, outer]; the shader's scale/offset also guards inner == outer.
    const angle = Math.max(SpotLight.MIN_CONE_ANGLE, Math.min(Math.abs(val), this._outerConeAngle));
    if (angle !== this._innerConeAngle) {
      this._innerConeAngle = angle;
      this.invalidateUniforms();
    }
  }
  /** Physical outer cone half-angle in radians. */
  get outerConeAngle() {
    return this._outerConeAngle;
  }
  set outerConeAngle(val: number) {
    // Filament clamps both cone half-angles to [0.5 degrees, 90 degrees].
    const angle = Math.max(SpotLight.MIN_CONE_ANGLE, Math.min(Math.abs(val), Math.PI * 0.5));
    if (angle !== this._outerConeAngle) {
      this._outerConeAngle = angle;
      this._innerConeAngle = Math.min(this._innerConeAngle, angle);
      this.invalidateUniforms();
      this.invalidateBoundingVolume();
    }
  }
  /**
   * @internal
   *
   * Cone angle attenuation packed as `(scale, offset)` so the shader evaluates
   * `saturate(cos(theta) * scale + offset)^2`, matching Filament's `getAngleAttenuation`.
   * The `1/1024` floor keeps a degenerate `inner == outer` cone finite instead of dividing by zero.
   */
  private getAngleScaleOffset(): [number, number] {
    const cosOuter = Math.cos(this._outerConeAngle);
    const cosInner = Math.cos(Math.min(this._innerConeAngle, this._outerConeAngle));
    const scale = 1 / Math.max(1 / 1024, cosInner - cosOuter);
    return [scale, -cosOuter * scale];
  }
  /**
   * Sets the cutoff of the light
   * @param val - The value to set
   * @returns self
   */
  setCutoff(val: number) {
    val = val < 0 ? 0 : val;
    if (this._cutoff !== val) {
      this._cutoff = val;
      this.invalidateUniforms();
      this.invalidateBoundingVolume();
    }
    return this;
  }
  /**
   * {@inheritDoc BaseLight.isSpotLight}
   * @override
   */
  isSpotLight(): this is SpotLight {
    return true;
  }
  /** @internal */
  computeBoundingVolume() {
    const bbox = new BoundingBox();
    // In legacy mode `_cutoff` already stores the cosine of the cone half-angle (see the
    // constructor default and computeUniforms), so it must be used as-is. Physical mode keeps the
    // half-angle in radians instead, hence the conversion there.
    // Both setters keep the half-angle within 90 degrees, so the cosine is never negative.
    const cosCutoff = Math.min(
      1,
      Math.max(0, this.scene?.lightingMode === 'physical' ? Math.cos(this._outerConeAngle) : this._cutoff)
    );
    const range = this.positionAndRange.w;
    // The lit region is the cone intersected with the range sphere. The light shines down its
    // local -Z (computeUniforms negates the Z row), so that is the side the bounds extend into.
    const r = range * Math.sqrt(1 - cosCutoff * cosCutoff);
    bbox.minPoint = new Vector3(-r, -r, -range);
    bbox.maxPoint = new Vector3(r, r, 0);
    return bbox;
  }
  /** @internal */
  computeUniforms() {
    const a = this.worldMatrix.getRow(3);
    const b = this.worldMatrix.getRow(2).scaleBy(-1);
    const physical = this.scene?.lightingMode === 'physical';
    const metersPerUnit = this.scene?.metersPerUnit ?? 1;
    const range =
      this.range <= 0
        ? physical
          ? Math.sqrt(Math.max(0, this.luminousIntensity) / PHYSICAL_LIGHT_CUTOFF_LUX) / metersPerUnit
          : 32 * Math.sqrt(Math.max(0.0001, this.intensity))
        : this.range;
    const resolvedIntensity = physical
      ? this.luminousIntensity / (metersPerUnit * metersPerUnit)
      : this.intensity;
    this._positionRange = new Vector4(a.x, a.y, a.z, range);
    this._directionCutoff = new Vector4(
      b.x,
      b.y,
      b.z,
      physical ? Math.cos(this.outerConeAngle) : this.cutoff
    );
    this._diffuseIntensity = makeColorIntensity(this.color, resolvedIntensity);
    const [angleScale, angleOffset] = physical ? this.getAngleScaleOffset() : [0, 0];
    this._extraParams = new Vector4(angleScale, angleOffset, 0, this.lightType);
  }
}

/**
 * Rectangular area light
 *
 * @remarks
 * Shadows render a cube map from the light's centre. Only the `pcss` shadow
 * mode softens them by the light's size - the penumbra follows the panel's
 * area and the blocker and receiver distances, hardening towards contact. The
 * other modes filter with a fixed kernel that ignores the light's size.
 *
 * @public
 */
export class RectLight extends PunctualLight {
  /** @internal */
  protected _range: number;
  /** @internal */
  protected _width: number;
  /** @internal */
  protected _height: number;
  /** @internal Physical luminance in cd/m². */
  protected _luminance: number;
  /**
   * Creates an instance of rect light
   * @param scene - The scene to which the light belongs
   */
  constructor(scene: Scene) {
    super(scene, LIGHT_TYPE_RECT);
    this._range = 10;
    this._width = 1;
    this._height = 1;
    this._luminance = 100;
    this.invalidateBoundingVolume();
  }
  /**
   * The range of the light, in world units.
   *
   * @remarks
   * 0 derives it from the light's output, as for point lights: the distance at
   * which the rect, seen as a point of intensity `luminance * area`, falls to
   * the same illuminance cutoff. It is never shorter than the rect's diagonal,
   * so a large dim panel still lights its own surroundings.
   */
  get range() {
    return this._range;
  }
  set range(val: number) {
    this.setRange(val);
  }
  /**
   * Sets the range of the light
   * @param val - The value to set
   * @returns self
   */
  setRange(val: number) {
    val = val < 0 ? 0 : val;
    if (this._range !== val) {
      this._range = val;
      this.invalidateUniforms();
      this.invalidateBoundingVolume();
    }
    return this;
  }
  /** The width of the light */
  get width() {
    return this._width;
  }
  set width(val: number) {
    this.setWidth(val);
  }
  /**
   * Sets the width of the light
   * @param val - The value to set
   * @returns self
   */
  setWidth(val: number) {
    val = val < 0 ? 0 : val;
    if (this._width !== val) {
      this._width = val;
      this.invalidateUniforms();
      this.invalidateBoundingVolume();
    }
    return this;
  }
  /** The height of the light */
  get height() {
    return this._height;
  }
  set height(val: number) {
    this.setHeight(val);
  }
  /** Physical luminance in cd/m² (nit). */
  get luminance() {
    return this._luminance;
  }
  set luminance(val: number) {
    const luminance = Math.max(0, val);
    if (luminance !== this._luminance) {
      this._luminance = luminance;
      this.invalidateUniforms();
      if (this._range <= 0) {
        this.invalidateBoundingVolume();
      }
    }
  }
  /**
   * One-sided Lambertian luminous flux in lumen.
   *
   * @remarks
   * Derived from {@link luminance}: `phi = L * pi * area`. Named `luminousFlux` rather than
   * `luminousPower` because an area light is authored by its luminance, with flux as the derived
   * convenience; point and spot lights are the other way round.
   */
  get luminousFlux() {
    const metersPerUnit = this.scene?.metersPerUnit ?? 1;
    return this.luminance * Math.PI * this.width * this.height * metersPerUnit * metersPerUnit;
  }
  set luminousFlux(val: number) {
    const metersPerUnit = this.scene?.metersPerUnit ?? 1;
    const area = this.width * this.height * metersPerUnit * metersPerUnit;
    this.luminance = area > 0 ? Math.max(0, val) / (Math.PI * area) : 0;
  }
  /**
   * Sets the height of the light
   * @param val - The value to set
   * @returns self
   */
  setHeight(val: number) {
    val = val < 0 ? 0 : val;
    if (this._height !== val) {
      this._height = val;
      this.invalidateUniforms();
      this.invalidateBoundingVolume();
    }
    return this;
  }
  /**
   * {@inheritDoc BaseLight.setIntensity}
   * @override
   */
  setIntensity(val: number) {
    const changed = val !== this._intensity;
    super.setIntensity(val);
    // The automatic range follows the intensity, and with it the culling bounds.
    if (changed && this._range <= 0) {
      this.invalidateBoundingVolume();
    }
    return this;
  }
  /**
   * {@inheritDoc BaseLight.isRectLight}
   * @override
   */
  isRectLight(): this is RectLight {
    return true;
  }
  /**
   * The range actually applied: {@link range}, or the automatic one when that
   * is 0.
   * @internal
   */
  protected resolveRange() {
    if (this._range > 0) {
      return this._range;
    }
    const physical = this.scene?.lightingMode === 'physical';
    const metersPerUnit = this.scene?.metersPerUnit ?? 1;
    // Far from the rect its irradiance is luminance * area / d^2 - an isotropic
    // point of intensity luminance * area - so the point light's cutoff applies.
    const range = physical
      ? Math.sqrt(
          Math.max(0, this._luminance * this._width * this._height * metersPerUnit * metersPerUnit) /
            PHYSICAL_LIGHT_CUTOFF_LUX
        ) / metersPerUnit
      : 32 * Math.sqrt(Math.max(0.0001, this.intensity * this._width * this._height));
    return Math.max(range, Math.hypot(this._width, this._height));
  }
  /**
   * Rect light supports shadow in current pipeline
   */
  /** @internal */
  computeBoundingVolume() {
    const bbox = new BoundingBox();
    const r = this.positionAndRange.w;
    bbox.minPoint = new Vector3(-r, -r, -r);
    bbox.maxPoint = new Vector3(r, r, r);
    return bbox;
  }
  /** @internal */
  computeUniforms() {
    const pos = this.worldMatrix.getRow(3);
    const axisX = this.worldMatrix
      .getRow(0)
      .inplaceNormalize()
      .scaleBy(this._width * 0.5);
    const axisY = this.worldMatrix
      .getRow(1)
      .inplaceNormalize()
      .scaleBy(this._height * 0.5);
    this._positionRange = new Vector4(pos.x, pos.y, pos.z, this.resolveRange());
    this._directionCutoff = new Vector4(axisX.x, axisX.y, axisX.z, 0);
    const physical = this.scene?.lightingMode === 'physical';
    this._diffuseIntensity = makeColorIntensity(this.color, physical ? this.luminance : this.intensity);
    this._extraParams = new Vector4(axisY.x, axisY.y, axisY.z, this.lightType);
  }
}
