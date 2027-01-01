import type { Nullable, RequireOptionals } from '@zephyr3d/base';
import {
  ASSERT,
  DRef,
  DWeakRef,
  randomUUID,
  type GenericConstructor,
  type TypedArray,
  type VFS
} from '@zephyr3d/base';
import type {
  PropertyAccessor,
  PropertyType,
  PropertyValue,
  SceneFileOptions,
  SerializableClass
} from './types';
import { getAuthoredPropertyValue, setAuthoredPropertyValue } from './driven';
import { getAABBClass } from './scene/misc';
import { getScenePhysicsSettingsClass } from './scene/physics';
import {
  getCharacterControllerClass,
  getColliderClass,
  getJointClass,
  getNodePhysicsClass,
  getRigidBodyClass,
  getVehicleClass,
  getWheelClass
} from './scene/node_physics';
import { getGraphNodeClass, getSceneNodeClass } from './scene/node';
import { getGPUClothComponentClass } from './scene/cloth';
import { getBatchGroupClass } from './scene/batch';
import { getCameraClass, getPerspectiveCameraClass, getOrthoCameraClass } from './scene/camera';
import {
  getPunctualLightClass,
  getShadowCasterNodeClass,
  getDirectionalLightClass,
  getSpotLightClass,
  getPointLightClass,
  getRectLightClass
} from './scene/light';
import {
  getMeshMaterialClass,
  getSubsurfaceProfileClass,
  getSSSProfileClass,
  getUnlitMaterialClass,
  getMToonMaterialClass,
  getLambertMaterialClass,
  getBlinnMaterialClass,
  getHairMaterialClass,
  getSkinMaterialClass,
  getEyeMaterialClass,
  getOpenPBRMaterialClass,
  getPBRMetallicRoughnessMaterialClass,
  getPBRSpecularGlossinessMaterialClass,
  getParticleMaterialClass,
  getPBRBluePrintMaterialClass,
  getPBRBluePrintMaterialInstanceClass,
  getSpriteMaterialClass,
  getSpriteBlueprintMaterialClass,
  getStandardSpriteMaterialClass
} from './scene/material';
import { getMeshClass } from './scene/mesh';
import { getParticleNodeClass } from './scene/particle';
import {
  getParticleBurstClass,
  getParticleEmitterClass,
  getParticleGradientClass,
  getParticleSpriteMaterialClass
} from './scene/particle_emitter';
import {
  getBoxShapeClass,
  getBoxFrameShapeClass,
  getCapsuleShapeClass,
  getSphereShapeClass,
  getTorusShapeClass,
  getCylinderShapeClass,
  getPlaneShapeClass,
  getTetrahedronShapeClass
} from './scene/primitive';
import { getGrassDisturberClass, getSceneClass, getSceneUIFileClass } from './scene/scene';
import { getTerrainClass } from './scene/terrain';
import { getFoliageLayerClass, getFoliageSystemClass } from './scene/foliage';
import { getRoadControlPointClass, getRoadSplineClass } from './scene/road';
import { getRiverClass, getRiverControlPointClass, getRiverSplineClass } from './scene/river';
import {
  getWaterClass,
  getFFTWaveGeneratorClass,
  getFBMWaveGeneratorClass,
  getGerstnerWaveGeneratorClass,
  getGerstnerWaveClass,
  getWaterInteractionClass,
  getWaterDisturberClass
} from './scene/water';
import { getHairNodeClass } from './scene/hair';
import { getLocalFogVolumeClass } from './scene/local_fog_volume';
import { getNavAgentClass, getNavAreaCostClass } from './scene/nav_agent';
import { getNavAreaVolumeClass } from './scene/nav_area_volume';
import { getNavLinkClass } from './scene/nav_link';
import { getNavMeshVolumeClass } from './scene/navmesh_volume';
import { getSoundEmitterClass } from './scene/sound_emitter';
import { getMSDFTextClass, getMSDFTextSpriteClass, getTextSpriteClass } from './scene/text';
import {
  getAnimationClass,
  getFixedGeometryCacheTrackClass,
  getInterpolatorClass,
  getJointDynamicsModifierClass,
  getSpringModifierClass,
  getMorphTrackClass,
  getMorphTargetGroupTrackClass,
  getPCAGeometryCacheTrackClass,
  getNodeEulerRotationTrackClass,
  getNodeRotationTrackClass,
  getNodeScaleTrackClass,
  getNodeTranslationTrackClass,
  getPropTrackClass,
  getSkeletonClass,
  getSkeletonRigClass,
  getSkinBindingClass,
  getInterpolatorScalarClass
} from './scene/animation';
import type { Scene } from '../../scene';
import { SceneNode } from '../../scene';
import type { PropertyTrack } from '../../animation';
import type { BaseFetchOptions, ModelFetchOptions, ModelLoader, TextureFetchOptions } from '../../asset';
import { AssetManager } from '../../asset';
import type { BaseTexture, SamplerOptions, Texture2D, Texture2DArray, TextureCube } from '@zephyr3d/device';
import {
  getJSONBoolClass,
  getJSONObjectClass,
  getJSONNumberClass,
  getJSONPropClass,
  getJSONStringClass,
  getJSONArrayClass
} from './json';
import { getUIClasses } from './ui';
import { getEngine } from '../../app/api';
import type { UIDocument } from '../../ui/document';
import type { UIElement } from '../../ui/element';
import { UICanvas } from '../../ui/panels';
import { registerScriptElements } from '../../ui/script_element';
import type { UITheme } from '../../ui/theme';
import type { NavMeshData } from '../../navigation/navmesh_data';
import { readZnav } from '../../asset/znav_binary';
import { getScriptAttachmentClass } from './scene/script';
import {
  ConstantBooleanNode,
  ConstantBVec2Node,
  ConstantBVec3Node,
  ConstantBVec4Node,
  ConstantScalarNode,
  ConstantVec2Node,
  ConstantVec3Node,
  ConstantVec4Node
} from '../blueprint/common/constants';
import {
  ChannelSDFMaskNode,
  MorphBlurNode,
  ConstantTexture2DArrayNode,
  ConstantTexture2DNode,
  ConstantTextureCubeNode,
  PannerNode,
  TexturePropertyNode,
  TextureSampleNode
} from '../blueprint/material/texture';
import {
  AbsNode,
  ArccosineHNode,
  ArcCosNode,
  ArcsineHNode,
  ArcSinNode,
  ArcTan2Node,
  ArctangentHNode,
  ArcTanNode,
  CeilNode,
  ClampNode,
  CompAddNode,
  CompDivNode,
  CompMulNode,
  CompSubNode,
  CosHNode,
  CosNode,
  CrossProductNode,
  DDXNode,
  DDYNode,
  Degrees2RadiansNode,
  DistanceNode,
  DotProductNode,
  Exp2Node,
  ExpNode,
  FaceForwardNode,
  FloorNode,
  FmaNode,
  FractNode,
  FWidthNode,
  PerlinNoise2DNode,
  InvSqrtNode,
  LengthNode,
  Log2Node,
  LogNode,
  MakeVectorNode,
  MaxNode,
  MinNode,
  MixNode,
  ModNode,
  NormalizeNode,
  PowNode,
  Radians2DegreesNode,
  ReflectNode,
  RefractNode,
  RotateAboutAxisNode,
  SaturateNode,
  SignNode,
  SimplexNoise2DNode,
  SinHNode,
  SinNode,
  SqrtNode,
  StepNode,
  TanHNode,
  TanNode,
  TransformNode,
  Hash1Node,
  Hash2Node,
  Hash3Node,
  SwizzleNode,
  CompComparisonNode,
  AnyConditionNode,
  AllConditionNode,
  SelectionNode,
  EqualNode,
  NotEqualNode,
  LogicallyAndNode,
  LogicallyOrNode,
  SmoothStepNode
} from '../blueprint/common/math';
import {
  BillboardMatrixNode,
  CameraNearFarNode,
  CameraPositionNode,
  CameraVectorNode,
  ElapsedTimeNode,
  InstanceIndexNode,
  InvProjMatrixNode,
  InvViewProjMatrixNode,
  PixelNormalNode,
  PixelWorldPositionNode,
  ProjectionMatrixNode,
  ResolveVertexNormalNode,
  ResolveVertexPositionNode,
  ResolveVertexTangentNode,
  SkyEnvTextureNode,
  VertexBinormalNode,
  VertexColorNode,
  VertexIndexNode,
  VertexNormalNode,
  VertexOutputNode,
  VertexPositionNode,
  VertexTangentNode,
  VertexUVNode,
  ViewMatrixNode,
  ViewProjMatrixNode
} from '../blueprint/material/inputs';
import { PBRBlockNode, SpriteBlockNode, VertexBlockNode } from '../blueprint/material/pbr';
import type { BlueprintDAG, GraphStructure, IGraphNode, NodeConnection } from '../blueprint/node';
import { Material, PBRBluePrintMaterial } from '../../material';
import type { MeshMaterial } from '../../material';
import type { Primitive } from '../../render';
import { FunctionCallNode, FunctionInputNode, FunctionOutputNode } from '../blueprint/material/func';
import { getSpriteClass } from './scene/sprite';
import type { FontAssetFetchOptions } from '../../asset';

/** Whether a property is saved even when it has the default value, or has none to compare with */
function isAlwaysSaved(prop: PropertyAccessor<any>) {
  return !!prop.isSet || (prop.default === undefined && !prop.getDefaultValue);
}

const defaultValues: Record<PropertyType, any> = {
  bool: false,
  float: 0,
  int: 0,
  int2: [0, 0],
  int3: [0, 0, 0],
  int4: [0, 0, 0, 0],
  object: null,
  object_array: [],
  embedded: '',
  rgb: [0, 0, 0],
  rgba: [0, 0, 0, 0],
  string: '',
  vec2: [0, 0],
  vec3: [0, 0, 0],
  vec4: [0, 0, 0, 0],
  command: null
};

/**
 * Manages serialization and deserialization of engine objects to/from JSON,
 * including asset resolution via a virtual file system (VFS) and asset manager.
 *
 * @remarks
 * - Keeps a registry of serializable classes and their properties.
 * - Converts object graphs to JSON using per-class metadata and property accessors.
 * - Supports async asset embedding/export and lazy deserialization via phases.
 * - Maps loaded assets/objects back to their source IDs for caching and deduplication.
 *
 * Typical workflow:
 * 1. Construct with a `VFS`.
 * 2. Optionally `registerClass` for custom types.
 * 3. Use `serializeObject` and `deserializeObject` to convert between runtime objects and JSON.
 * 4. Use `saveScene` / `loadScene` for scene I/O.
 *
 * Caching:
 * - `getAssetId` returns the known source ID for an allocated asset when available.
 *
 * Threading:
 * - Methods returning Promises perform async I/O using the provided `VFS`/AssetManager.
 *
 * @public
 */
export class ResourceManager {
  private readonly _classMap: Map<GenericConstructor, SerializableClass>;
  private _vfs: VFS;
  private _propMap: Record<string, PropertyAccessor>;
  private readonly _propNameMap: Map<PropertyAccessor, string>;
  private readonly _clsPropMap: Map<SerializableClass, PropertyAccessor[]>;
  private readonly _assetManager: AssetManager;
  private readonly _editorMode: boolean;
  private _allocated: WeakMap<any, string>;
  private readonly _fontSources = new WeakMap<object, VFS>();
  private _materialsByAssetId: Map<string, Set<DWeakRef<Material>>>;
  private _prefabContentCache: Map<string, Promise<Nullable<{ type: string; data: object }>>> | null;
  private _embeddedDir: Nullable<string> = null;
  /** Themes by the JSON data they were made of */
  private readonly _uiThemes: WeakMap<object, Promise<UITheme>> = new WeakMap();
  /** The nav meshes of files, by the content they were made from */
  private readonly _navMeshes: WeakMap<ArrayBuffer, NavMeshData> = new WeakMap();
  /**
   * Create a ResourceManager bound to a virtual file system.
   *
   * @param vfs - Virtual file system used for reading/writing assets and scenes.
   */
  constructor(vfs: VFS, editorMode = false) {
    this._vfs = vfs;
    this._editorMode = editorMode;
    this._allocated = new WeakMap();
    this._materialsByAssetId = new Map();
    this._prefabContentCache = null;
    this._assetManager = new AssetManager(this);
    this._propMap = {};
    this._propNameMap = new Map();
    this._clsPropMap = new Map();
    this._classMap = new Map<GenericConstructor, SerializableClass>(
      [
        getJSONPropClass(),
        getJSONNumberClass(),
        getJSONStringClass(),
        getJSONBoolClass(),
        getJSONObjectClass(),
        getJSONArrayClass(),
        getScriptAttachmentClass(),
        getAABBClass(),
        getScenePhysicsSettingsClass(),
        getNodePhysicsClass(),
        getNavAgentClass(),
        getNavAreaCostClass(),
        getRigidBodyClass(),
        getColliderClass(),
        getJointClass(),
        getCharacterControllerClass(),
        getVehicleClass(),
        getWheelClass(),
        getInterpolatorClass(),
        getInterpolatorScalarClass(),
        getSkeletonClass(),
        getSkeletonRigClass(),
        getSkinBindingClass(),
        getJointDynamicsModifierClass(),
        getSpringModifierClass(),
        getGPUClothComponentClass(),
        getAnimationClass(this),
        getPropTrackClass(this),
        getNodeRotationTrackClass(),
        getNodeScaleTrackClass(),
        getNodeTranslationTrackClass(),
        getNodeEulerRotationTrackClass(),
        getFixedGeometryCacheTrackClass(),
        getPCAGeometryCacheTrackClass(),
        getMorphTrackClass(),
        getMorphTargetGroupTrackClass(),
        getSceneNodeClass(this),
        getGraphNodeClass(),
        getMeshClass(this),
        getSpriteClass(),
        getTextSpriteClass(),
        getMSDFTextSpriteClass(),
        getMSDFTextClass(),
        getWaterClass(this),
        getHairNodeClass(),
        getTerrainClass(this),
        getFoliageSystemClass(this),
        getFoliageLayerClass(),
        getRoadSplineClass(this),
        getRoadControlPointClass(),
        getRiverClass(this),
        getRiverSplineClass(),
        getRiverControlPointClass(),
        getFFTWaveGeneratorClass(),
        getFBMWaveGeneratorClass(),
        getGerstnerWaveGeneratorClass(),
        getGerstnerWaveClass(),
        getWaterInteractionClass(),
        getWaterDisturberClass(),
        getParticleNodeClass(),
        getParticleEmitterClass(),
        getParticleBurstClass(),
        getParticleGradientClass(),
        getShadowCasterNodeClass(),
        getPunctualLightClass(),
        getDirectionalLightClass(),
        getSpotLightClass(),
        getPointLightClass(),
        getRectLightClass(),
        getLocalFogVolumeClass(),
        getNavMeshVolumeClass(),
        getNavAreaVolumeClass(),
        getNavLinkClass(),
        getSoundEmitterClass(),
        getCameraClass(),
        getPerspectiveCameraClass(),
        getOrthoCameraClass(),
        getBatchGroupClass(),
        getSceneClass(this),
        getSceneUIFileClass(),
        getGrassDisturberClass(),
        ...getUIClasses(),
        getSubsurfaceProfileClass(),
        getSSSProfileClass(),
        ...getMeshMaterialClass(),
        ...getPBRBluePrintMaterialClass(),
        ...getPBRBluePrintMaterialInstanceClass(),
        ...getSpriteBlueprintMaterialClass(),
        ...getUnlitMaterialClass(this),
        ...getMToonMaterialClass(this),
        ...getLambertMaterialClass(this),
        ...getBlinnMaterialClass(this),
        ...getHairMaterialClass(this),
        ...getSkinMaterialClass(this),
        ...getEyeMaterialClass(this),
        ...getOpenPBRMaterialClass(this),
        ...getPBRMetallicRoughnessMaterialClass(this),
        ...getPBRSpecularGlossinessMaterialClass(this),
        ...getParticleMaterialClass(this),
        ...getParticleSpriteMaterialClass(this),
        ...getSpriteMaterialClass(this),
        ...getStandardSpriteMaterialClass(this),

        getBoxShapeClass(),
        getBoxFrameShapeClass(),
        getCapsuleShapeClass(),
        getSphereShapeClass(),
        getTorusShapeClass(),
        getCylinderShapeClass(),
        getPlaneShapeClass(),
        getTetrahedronShapeClass(),
        ConstantScalarNode.getSerializationCls(),
        ConstantVec2Node.getSerializationCls(),
        ConstantVec3Node.getSerializationCls(),
        ConstantVec4Node.getSerializationCls(),
        ConstantBooleanNode.getSerializationCls(),
        ConstantBVec2Node.getSerializationCls(),
        ConstantBVec3Node.getSerializationCls(),
        ConstantBVec4Node.getSerializationCls(),
        ConstantTexture2DNode.getSerializationCls(),
        ConstantTexture2DArrayNode.getSerializationCls(),
        ConstantTextureCubeNode.getSerializationCls(),
        MakeVectorNode.getSerializationCls(),
        SwizzleNode.getSerializationCls(),
        EqualNode.getSerializationCls(),
        NotEqualNode.getSerializationCls(),
        LogicallyAndNode.getSerializationCls(),
        LogicallyOrNode.getSerializationCls(),
        CompComparisonNode.getSerializationCls(),
        AnyConditionNode.getSerializationCls(),
        AllConditionNode.getSerializationCls(),
        SelectionNode.getSerializationCls(),
        Degrees2RadiansNode.getSerializationCls(),
        Radians2DegreesNode.getSerializationCls(),
        SinNode.getSerializationCls(),
        CosNode.getSerializationCls(),
        TanNode.getSerializationCls(),
        ArcSinNode.getSerializationCls(),
        ArcCosNode.getSerializationCls(),
        ArcTanNode.getSerializationCls(),
        ArcTan2Node.getSerializationCls(),
        SinHNode.getSerializationCls(),
        CosHNode.getSerializationCls(),
        TanHNode.getSerializationCls(),
        ArcsineHNode.getSerializationCls(),
        ArccosineHNode.getSerializationCls(),
        ArctangentHNode.getSerializationCls(),
        ExpNode.getSerializationCls(),
        Exp2Node.getSerializationCls(),
        LogNode.getSerializationCls(),
        Log2Node.getSerializationCls(),
        SqrtNode.getSerializationCls(),
        InvSqrtNode.getSerializationCls(),
        AbsNode.getSerializationCls(),
        SignNode.getSerializationCls(),
        FloorNode.getSerializationCls(),
        CeilNode.getSerializationCls(),
        FractNode.getSerializationCls(),
        DDXNode.getSerializationCls(),
        DDYNode.getSerializationCls(),
        FWidthNode.getSerializationCls(),
        CompAddNode.getSerializationCls(),
        CompSubNode.getSerializationCls(),
        CompMulNode.getSerializationCls(),
        CompDivNode.getSerializationCls(),
        ModNode.getSerializationCls(),
        MinNode.getSerializationCls(),
        MaxNode.getSerializationCls(),
        PowNode.getSerializationCls(),
        StepNode.getSerializationCls(),
        SmoothStepNode.getSerializationCls(),
        FmaNode.getSerializationCls(),
        ClampNode.getSerializationCls(),
        SaturateNode.getSerializationCls(),
        MixNode.getSerializationCls(),
        NormalizeNode.getSerializationCls(),
        TransformNode.getSerializationCls(),
        RotateAboutAxisNode.getSerializationCls(),
        FaceForwardNode.getSerializationCls(),
        ReflectNode.getSerializationCls(),
        RefractNode.getSerializationCls(),
        LengthNode.getSerializationCls(),
        DistanceNode.getSerializationCls(),
        DotProductNode.getSerializationCls(),
        CrossProductNode.getSerializationCls(),
        Hash1Node.getSerializationCls(),
        Hash2Node.getSerializationCls(),
        Hash3Node.getSerializationCls(),
        SimplexNoise2DNode.getSerializationCls(),
        PerlinNoise2DNode.getSerializationCls(),
        VertexColorNode.getSerializationCls(),
        VertexUVNode.getSerializationCls(),
        VertexPositionNode.getSerializationCls(),
        PixelWorldPositionNode.getSerializationCls(),
        VertexNormalNode.getSerializationCls(),
        PixelNormalNode.getSerializationCls(),
        VertexTangentNode.getSerializationCls(),
        VertexBinormalNode.getSerializationCls(),
        ViewMatrixNode.getSerializationCls(),
        ProjectionMatrixNode.getSerializationCls(),
        ViewProjMatrixNode.getSerializationCls(),
        InvProjMatrixNode.getSerializationCls(),
        InvViewProjMatrixNode.getSerializationCls(),
        BillboardMatrixNode.getSerializationCls(),
        CameraPositionNode.getSerializationCls(),
        CameraVectorNode.getSerializationCls(),
        CameraNearFarNode.getSerializationCls(),
        SkyEnvTextureNode.getSerializationCls(),
        ElapsedTimeNode.getSerializationCls(),
        PBRBlockNode.getSerializationCls(),
        SpriteBlockNode.getSerializationCls(),
        VertexBlockNode.getSerializationCls(),
        ResolveVertexPositionNode.getSerializationCls(),
        ResolveVertexTangentNode.getSerializationCls(),
        ResolveVertexNormalNode.getSerializationCls(),
        FunctionInputNode.getSerializationCls(),
        FunctionOutputNode.getSerializationCls(),
        FunctionCallNode.getSerializationCls(this),
        ChannelSDFMaskNode.getSerializationCls(),
        MorphBlurNode.getSerializationCls(),
        PannerNode.getSerializationCls(),
        VertexOutputNode.getSerializationCls(),
        VertexIndexNode.getSerializationCls(),
        InstanceIndexNode.getSerializationCls(),
        TexturePropertyNode.getSerializationCls(),
        TextureSampleNode.getSerializationCls()
      ].map((val) => [val.ctor, val])
    );
    for (const k of this._classMap) {
      this.registerProps(k[1]);
    }
    this._vfs.on('changed', this.handleVFSChanged, this);
  }
  /**
   * The virtual file system used by this manager.
   *
   * @remarks
   * Used by asset fetchers and scene save/load operations.
   */
  get VFS() {
    return this._vfs;
  }
  set VFS(vfs: VFS) {
    if (vfs !== this._vfs) {
      this._vfs?.off('changed', this.handleVFSChanged, this);
      this._vfs = vfs;
      this.clearCache();
      this._vfs?.on('changed', this.handleVFSChanged, this);
    }
  }
  /**
   * Wethether editor mode is enabled
   *
   * @remarks
   * In editor mode, some properties will be disabled
   */
  get editorMode() {
    return this._editorMode;
  }
  /**
   * AssetManager
   */
  get assetManager() {
    return this._assetManager;
  }
  /**
   * Get the list of all registered serializable classes.
   *
   * @remarks
   * Includes built-in classes registered during construction and any custom classes
   * registered via `registerClass`.
   *
   * @returns An array of `SerializableClass` metadata.
   */
  getClasses(): SerializableClass[] {
    return [...this._classMap.values()];
  }
  /**
   * Get serialization metadata by a constructor function.
   *
   * @param ctor - The class constructor to look up.
   *
   * @returns The `SerializableClass` metadata, or `null` if not found.
   */
  getClassByConstructor(ctor: GenericConstructor) {
    return this._classMap.get(ctor) ?? null;
  }
  /**
   * Get serialization metadata by an object instance.
   *
   * @param obj - The object whose constructor will be used for the lookup.
   *
   * @returns The `SerializableClass` metadata, or `null` if not found.
   */
  getClassByObject(obj: object) {
    return this.getClassByConstructor(obj.constructor as GenericConstructor);
  }
  /**
   * Get serialization metadata by class name.
   *
   * @param className - Fully qualified class name as stored in JSON.
   *
   * @returns The `SerializableClass` metadata, or `null` if not found.
   */
  getClassByName(className: string) {
    for (const val of this._classMap) {
      if (val[0].name === className) {
        return val[1];
      }
    }
    return null;
  }
  /**
   * Find the class that owns a given property accessor.
   *
   * @param prop - Property accessor to search for.
   *
   * @returns The `SerializableClass` that declares the property, or `null` if unknown.
   */
  getClassByProperty(prop: PropertyAccessor): Nullable<SerializableClass> {
    for (const k of this._clsPropMap) {
      if (k[1].indexOf(prop) >= 0) {
        return k[0];
      }
    }
    return null;
  }
  /**
   * Get the properties declared on a given class.
   *
   * @param cls - Serializable class metadata.
   *
   * @returns An array of `PropertyAccessor` entries, or `null` if none.
   */
  getPropertiesByClass(cls: SerializableClass) {
    return this._clsPropMap.get(cls) ?? null;
  }
  /**
   * Get all properties declared on a class, including inherited serializable properties.
   */
  getAllPropertiesByClass(cls: Nullable<SerializableClass>) {
    const props: PropertyAccessor[] = [];
    let current = cls;
    while (current) {
      props.unshift(...(this.getPropertiesByClass(current) ?? []));
      current = current.parent ? this.getClassByConstructor(current.parent) : null;
    }
    return props;
  }
  /**
   * Get a property accessor by class and property name.
   *
   * @param cls - Serializable class metadata.
   * @param name - Property name to search for.
   *
   * @returns The `PropertyAccessor`, or `null` if not found.
   */
  getPropertyByClass(cls: SerializableClass, name: string) {
    return this.getPropertiesByClass(cls)?.find((value) => value.name === name) ?? null;
  }
  /**
   * Get a property accessor by its canonical path.
   *
   * @remarks
   * The canonical path format is `/ClassName/propName`.
   *
   * @param name - Canonical property path.
   *
   * @returns The `PropertyAccessor`, or `null` if not found.
   */
  getPropertyByName(name: string) {
    return this._propMap[name] ?? null;
  }
  /**
   * Get the canonical path for a property accessor.
   *
   * @remarks
   * Returns a string like `/ClassName/propName` if the property is registered.
   *
   * @param prop - Property accessor.
   *
   * @returns The canonical path, or `null` if unknown.
   */
  getPropertyName(prop: PropertyAccessor) {
    return this._propNameMap.get(prop) ?? null;
  }
  /**
   * Register a serializable class and its properties.
   *
   * @remarks
   * - No effect if the class is already registered.
   * - Also registers the class's properties with canonical paths.
   *
   * @param cls - Serializable class metadata to register.
   */
  registerClass(cls: SerializableClass) {
    if (!this._classMap.has(cls.ctor)) {
      this._classMap.set(cls.ctor, cls);
      this.registerProps(cls);
    }
  }
  /**
   * Forget a class registered with {@link ResourceManager.registerClass}, for a class made by a
   * script that was built again.
   *
   * @param ctor - The class
   */
  unregisterClass(ctor: GenericConstructor) {
    const cls = this._classMap.get(ctor);
    if (cls) {
      for (const prop of this._clsPropMap.get(cls) ?? []) {
        const path = this._propNameMap.get(prop);
        if (path) {
          delete this._propMap[path];
          this._propNameMap.delete(prop);
        }
      }
      this._clsPropMap.delete(cls);
      this._classMap.delete(ctor);
    }
  }
  /**
   * Get the known asset ID previously associated with a loaded/allocated asset.
   *
   * @remarks
   * Returns `null` if the asset was not loaded or tracked by this manager.
   *
   * @param asset - Asset instance (e.g., texture, model group) to look up.
   *
   * @returns The asset ID string, or `null` if unknown.
   */
  getAssetId(asset: unknown) {
    const id = this._allocated.get(asset) ?? null;
    // A moved asset is known by where it is now
    return id?.startsWith('/') ? this._vfs.resolvePath(id) : id;
  }
  /**
   * Associate an asset ID to a loaded/allocated asset.
   *
   * @param asset - Asset instance (e.g., texture, model group) to set Id.
   * @param id - Asset ID to associated to this asset.
   *
   */
  setAssetId(asset: unknown, id?: Nullable<string>) {
    if (asset) {
      const material = asset instanceof Material ? asset : null;
      const prevId = material ? this.getAssetId(material) : null;
      if (material && prevId && prevId !== id) {
        this.unregisterMaterialReference(prevId, material);
      }
      if (id) {
        this._allocated.set(asset, id);
        if (material) {
          this.registerMaterialReference(id, material);
        }
      } else {
        this._allocated.delete(asset);
      }
    }
  }
  getMaterialRefsByAssetId(id: string) {
    return this._materialsByAssetId.get(id) ?? null;
  }
  /** @internal */
  getTrackedMaterialAssetIds() {
    const ids: string[] = [];
    for (const [id, refs] of this._materialsByAssetId) {
      for (const ref of [...refs]) {
        const material = ref.get();
        if (!material || material.disposed) {
          ref.dispose();
          refs.delete(ref);
        }
      }
      if (refs.size === 0) {
        this._materialsByAssetId.delete(id);
      } else {
        ids.push(id);
      }
    }
    return ids;
  }
  syncMaterialReferences(source: Material) {
    const id = this.getAssetId(source);
    if (!id) {
      return;
    }
    const refs = this._materialsByAssetId.get(id);
    if (!refs) {
      return;
    }
    for (const ref of [...refs]) {
      const material = ref.get();
      if (!material || material.disposed) {
        ref.dispose();
        refs.delete(ref);
      } else if (material !== source && material.constructor === source.constructor) {
        const instance = material as Material & {
          $isInstance?: boolean;
          coreMaterial?: Material;
          getInstancedUniforms?: () => Array<{ prop: string }>;
        };
        if (instance.$isInstance && instance.getInstancedUniforms) {
          const coreMaterial = instance.coreMaterial;
          if (coreMaterial && coreMaterial !== source && coreMaterial.constructor === source.constructor) {
            coreMaterial.copyFrom(source as typeof coreMaterial);
          }
          for (const { prop } of instance.getInstancedUniforms()) {
            (instance as any)[prop] = (source as any)[prop];
          }
        } else {
          material.copyFrom(source as typeof material);
        }
      }
    }
    if (refs.size === 0) {
      this._materialsByAssetId.delete(id);
    }
  }
  syncMaterialUniformReferences(source: PBRBluePrintMaterial) {
    const id = this.getAssetId(source);
    if (!id) {
      return;
    }
    const refs = this._materialsByAssetId.get(id);
    if (!refs) {
      return;
    }
    const synced = new Set<Material>();
    for (const ref of [...refs]) {
      const material = ref.get();
      if (!material || material.disposed) {
        ref.dispose();
        refs.delete(ref);
        continue;
      }
      const runtimeInstance = material as Material & {
        $isInstance?: boolean;
        coreMaterial?: Material;
      };
      const target = runtimeInstance.$isInstance ? runtimeInstance.coreMaterial : material;
      if (
        !target ||
        target === source ||
        synced.has(target) ||
        !(target instanceof PBRBluePrintMaterial) ||
        target.constructor !== source.constructor
      ) {
        continue;
      }
      synced.add(target);
      const targetWithOverrides = target as PBRBluePrintMaterial & {
        setOverrides?: (
          uniformValues: PBRBluePrintMaterial['uniformValues'],
          uniformTextures: PBRBluePrintMaterial['uniformTextures']
        ) => void;
      };
      if (targetWithOverrides.setOverrides) {
        targetWithOverrides.setOverrides(source.uniformValues, source.uniformTextures);
      } else {
        target.uniformValues = source.uniformValues;
        target.uniformTextures = source.uniformTextures;
      }
      target.uniformChanged();
    }
    if (refs.size === 0) {
      this._materialsByAssetId.delete(id);
    }
  }
  async syncMaterialPropertyReferences(source: Material, prop: PropertyAccessor) {
    const id = this.getAssetId(source);
    const refs = id ? this._materialsByAssetId.get(id) : null;
    if (!refs || !prop.get || !prop.set) {
      return;
    }
    const sourceValue: RequireOptionals<PropertyValue> = {
      num: [0, 0, 0, 0],
      str: [''],
      bool: [false],
      object: [null]
    };
    (prop as PropertyAccessor<any, 'DUMMY'>).get.call(source, sourceValue);
    const tasks: Promise<void>[] = [];
    for (const ref of [...refs]) {
      const material = ref.get();
      if (!material || material.disposed) {
        ref.dispose();
        refs.delete(ref);
        continue;
      }
      if (material === source || material.constructor !== source.constructor) {
        continue;
      }
      const instance = material as Material & {
        $isInstance?: boolean;
        coreMaterial?: Material;
        getInstancedUniforms?: () => Array<{ name: string }>;
      };
      const isInstanceUniform =
        !!instance.$isInstance &&
        !!instance.getInstancedUniforms?.().some((uniform) => uniform.name === prop.name);
      const target = instance.$isInstance && !isInstanceUniform ? instance.coreMaterial : material;
      if (!target || target === source || target.constructor !== source.constructor) {
        continue;
      }
      const value: RequireOptionals<PropertyValue> = {
        num: [...sourceValue.num],
        str: [...sourceValue.str],
        bool: [...sourceValue.bool],
        object: [...sourceValue.object]
      };
      tasks.push(Promise.resolve((prop as PropertyAccessor<any, 'DUMMY'>).set!.call(target, value)));
    }
    await Promise.all(tasks);
    if (refs.size === 0) {
      this._materialsByAssetId.delete(id!);
    }
  }
  trackMaterialReference(material: Nullable<Material>, id?: Nullable<string>) {
    if (!material || !id) {
      return;
    }
    this.setAssetId(material, id);
  }
  private registerMaterialReference(id: string, material: Material) {
    let refs = this._materialsByAssetId.get(id);
    if (!refs) {
      refs = new Set();
      this._materialsByAssetId.set(id, refs);
    }
    for (const ref of [...refs]) {
      const obj = ref.get();
      if (!obj) {
        ref.dispose();
        refs.delete(ref);
      } else if (obj === material) {
        return;
      }
    }
    refs.add(new DWeakRef(material));
  }
  private unregisterMaterialReference(id: string, material: Material) {
    const refs = this._materialsByAssetId.get(id);
    if (!refs) {
      return;
    }
    for (const ref of [...refs]) {
      const obj = ref.get();
      if (!obj || obj === material) {
        ref.dispose();
        refs.delete(ref);
      }
    }
    if (refs.size === 0) {
      this._materialsByAssetId.delete(id);
    }
  }
  /**
   * Fetch a binary asset by ID via the asset manager.
   *
   * @remarks
   * - Associates the returned data with the given ID for future reverse lookup.
   * - The ID is typically a VFS path or locator.
   *
   * @param path - VFS path.
   * @param options - Optional fetch options
   *
   * @returns A Promise that resolves to the binary content, or `null` if not found.
   */
  async fetchBinary(path: string, options?: BaseFetchOptions) {
    const data = await this._assetManager.fetchBinaryData(path, null, null, options);
    if (data) {
      this._allocated.set(data, path);
    }
    return data;
  }
  /**
   * Fetch a JSON resource via VFS.
   *
   * - Parses as JSON after text load.
   * - Cached per resolved URL. Post-process is applied only on the first load for a given cache key.
   *
   * @param path - Resource URL or VFS path.
   * @param options - Optional fetch options
   *
   * @returns A promise that resolves to the loaded JSON value.
   */
  async fetchJsonData<T = any>(path: string, options?: BaseFetchOptions): Promise<T> {
    const data = await this._assetManager.fetchJsonData(path, null, null, options);
    if (data) {
      this._allocated.set(data, path);
    }
    return data;
  }
  /**
   * Serialize an object to a JSON structure using registered class metadata.
   *
   * @remarks
   * - Throws if the object's class is not registered.
   * - Populates `asyncTasks` with pending I/O tasks for embedded resources.
   *
   * @param obj - The object to serialize.
   * @param json - Optional existing JSON object to fill.
   * @param asyncTasks - Optional list to collect async tasks for embedded asset export.
   *
   * @returns The serialized JSON structure.
   */
  async serializeObject(obj: any, json?: any, asyncTasks?: Nullable<Promise<unknown>[]>) {
    if (obj === null || obj === undefined) {
      return obj;
    }
    const cls = this.getClasses();
    const index = cls.findIndex((val) => val.ctor === obj.constructor);
    if (index < 0) {
      throw new Error('Serialize object failed: Cannot found serialization meta data');
    }
    let info = cls[index];
    const flags = { saveProps: true };
    const initParams = await info?.getInitParams?.(obj, flags);
    json = json ?? {};
    json.ClassName = info.name;
    json.Object = {};
    if (initParams !== undefined && initParams !== null) {
      json.Init = initParams;
    }
    if (flags.saveProps) {
      await this.serializeObjectProps(obj, json.Object, asyncTasks, info);
    }
    return json;
  }
  /**
   * Serialize object properties into a JSON structure.
   *
   * @param obj - The target object to serialize.
   * @param json - The JSON structure to populate.
   * @param asyncTasks - Optional list to collect async tasks for embedded asset export.
   * @param info - Optional serialization metadata for the object's class.
   * @returns A Promise that resolves when serialization is complete.
   */
  async serializeObjectProps(
    obj: any,
    json?: any,
    asyncTasks?: Nullable<Promise<unknown>[]>,
    info?: SerializableClass
  ) {
    if (!info) {
      const cls = this.getClasses();
      const index = cls.findIndex((val) => val.ctor === obj.constructor);
      if (index < 0) {
        throw new Error('Serialize object properties failed: Cannot found serialization meta data');
      }
      info = cls[index];
    }
    json = json ?? {};
    while (info) {
      await this.serializeObjectPropsForCls(obj, info, json, asyncTasks);
      info = this.getClassByConstructor(info.parent!)!;
    }
    return json;
  }
  /**
   * Deserialize a JSON structure into an object instance.
   *
   * @remarks
   * - Uses the `ClassName` field to locate the registered class.
   * - Supports custom `createFunc` and phased property loading.
   *
   * @param ctx - Context object passed to custom constructors/resolvers.
   * @param json - The serialized JSON structure.
   *
   * @returns A Promise resolving to the reconstructed object instance, or `null` on failure.
   */
  async deserializeObject<T extends object>(ctx: any, json: Record<string, unknown>): Promise<Nullable<T>> {
    const cls = this.getClasses();
    const className = json['ClassName'];
    const index = cls.findIndex((val) => val.name === className);
    if (index < 0) {
      throw new Error(
        `Deserialize object failed: Cannot found serialization meta data for class "${String(className)}"`
      );
    }
    let info = cls[index];
    const initParams = json['Init'] as { asset?: string };
    json = json['Object'] as Record<string, unknown>;
    let p: T | Promise<T>;
    let loadProps = true;
    if (info.createFunc) {
      let result = info.createFunc(ctx, initParams);
      if (result instanceof Promise) {
        result = await result;
      }
      p = result.obj;
      loadProps = result.loadProps ?? true;
    } else {
      p = new info.ctor() as T;
    }
    //const p: T | Promise<T> = info.createFunc ? info.createFunc(ctx, initParams) : new info.ctor();
    if (!p) {
      return null;
    }
    const obj = p instanceof Promise ? await p : p;
    if (loadProps) {
      await this.deserializeObjectProps(obj, json, info);
    }
    return obj;
  }
  /**
   * Deserialize object properties from JSON into an existing object instance.
   *
   * @param obj - The target object to populate.
   * @param json - The JSON structure containing serialized properties.
   * @param info - Optional serialization metadata for the object's class.
   */
  async deserializeObjectProps(obj: any, json: any, info?: SerializableClass) {
    if (!info) {
      const cls = this.getClasses();
      const index = cls.findIndex((val) => val.ctor === obj.constructor);
      if (index < 0) {
        throw new Error('Deserialize object properties failed: Cannot found serialization meta data');
      }
      info = cls[index];
    }
    while (info) {
      await this.deserializeObjectPropsForCls(obj, info, json);
      info = this.getClassByConstructor(info!.parent!)!;
    }
  }
  /**
   * Load a model by ID and track the allocation for reverse lookup.
   *
   * @param id - Model identifier or path.
   * @param scene - Scene into which the model is loaded.
   * @param options - Optional model fetch options.
   *
   * @returns A Promise resolving to the loaded model object, or `null` if failed.
   */
  async fetchModel(path: string, scene: Scene, options?: ModelFetchOptions) {
    const id = this.VFS.resolvePath(path);
    const model = await this._assetManager.fetchModel(scene, id, options);
    if (model) {
      model.prefabId = id;
      this._allocated.set(model, id);
    }
    return model;
  }
  /**
   * Load a texture directly from an ArrayBuffer or typed array.
   *
   * - Chooses an appropriate loader based on the provided MIME type.
   * - Can upload into an existing texture if `texture` is specified.
   *
   * @typeParam T - Expected concrete texture type.
   * @param arrayBuffer - Raw texture data buffer.
   * @param mimeType - MIME type of the texture (must be supported by a registered loader).
   * @param srgb - If true, treat image as sRGB; otherwise linear.
   * @param samplerOptions - Optional sampler options passed to the loader path.
   * @param texture - Optional destination texture to populate.
   * @returns A promise that resolves to the created or populated texture.
   */
  async loadTextureFromBuffer<T extends BaseTexture>(
    arrayBuffer: ArrayBuffer | TypedArray,
    mimeType: string,
    srgb?: boolean,
    samplerOptions?: SamplerOptions,
    texture?: BaseTexture
  ): Promise<T> {
    return this._assetManager.loadTextureFromBuffer(arrayBuffer, mimeType, srgb, samplerOptions, texture);
  }
  /**
   * Load a texture by ID and track the allocation for reverse lookup.
   *
   * @param id - Texture identifier or path.
   * @param options - Optional texture fetch options.
   *
   * @returns A Promise resolving to the loaded texture, or `null` if failed.
   */
  async fetchTexture<T extends Texture2D | TextureCube | Texture2DArray>(
    id: string,
    options?: TextureFetchOptions<T>
  ) {
    const texture = await this._assetManager.fetchTexture(id, options);
    if (texture) {
      this._allocated.set(texture, id);
    }
    return texture;
  }
  /**
   * Load an image atlas, a `.zatlas` file.
   *
   * @param path - Path of the file
   * @returns The atlas. Its image is a texture to be fetched on its own.
   * @throws If the file can not be read or is not an image atlas
   */
  async fetchImageAtlas(path: string, options?: BaseFetchOptions) {
    return this._assetManager.fetchImageAtlas(path, options);
  }
  /**
   * Load a nav mesh, a `.znav` file.
   *
   * @param path - Path of the file
   * @returns The nav mesh, the same one for the same file
   * @throws If the file can not be read or is not a nav mesh
   */
  async fetchNavMesh(path: string, options?: BaseFetchOptions): Promise<NavMeshData> {
    const data = await this._assetManager.fetchBinaryData(path, null, null, options);
    if (!data) {
      throw new Error(`Nav mesh not found: ${path}`);
    }
    let navMesh = this._navMeshes.get(data);
    if (!navMesh) {
      navMesh = readZnav(data);
      this._navMeshes.set(data, navMesh);
      this._allocated.set(navMesh, path);
    }
    return navMesh;
  }
  /**
   * Load a theme for user interfaces, a `.ztheme` file.
   *
   * @param path - Path of the file
   * @returns The theme, the same one for the same file. It must not be changed.
   * @throws If the file can not be read or is not a theme
   */
  async fetchUITheme(path: string): Promise<UITheme> {
    const json = await this._assetManager.fetchJsonData<Record<string, unknown>>(path);
    let theme = this._uiThemes.get(json);
    if (!theme) {
      theme = this.loadUITheme(json);
      this._uiThemes.set(json, theme);
    }
    return theme;
  }
  private async loadUITheme(json: Record<string, unknown>) {
    const data = getUIData(json, 'UITheme', 'theme');
    await registerScriptElements(data, getEngine());
    return (await this.deserializeObject<UITheme>(null, data))!;
  }
  /**
   * Load what is in a user interface, a `.zui` file, to be shown as a part of another one.
   *
   * @param path - Path of the file
   * @returns The elements, made anew each time, and a document with nothing but the properties of the file
   * @throws If the file can not be read or is not a user interface
   */
  async fetchUIContent(path: string): Promise<{ document: UIDocument; root: UIElement }> {
    const text = await this._assetManager.fetchTextData(path);
    const data = getUIData(JSON.parse(text), 'UIDocument', 'user interface');
    await registerScriptElements(data, getEngine());
    const { Root: root, ...settings } = data.Object as Record<string, unknown>;
    const document = await this.deserializeObject<UIDocument>(
      { designMode: true },
      { ...data, Object: settings }
    );
    const element = root
      ? await this.deserializeObject<UIElement>(null, root as Record<string, unknown>)
      : new UICanvas();
    return { document: document!, root: element! };
  }
  /**
   * Load a material by ID and track the allocation for reverse lookup.
   *
   * @param id - Material identifier or path.
   *
   * @returns A Promise resolving to the loaded material, or `null` if failed.
   */
  async fetchMaterial<T extends Material = MeshMaterial>(id: string, options?: { overrideVFS?: VFS }) {
    const material = await this._assetManager.fetchMaterial<T>(id, options);
    if (material) {
      this.setAssetId(material, id);
    }
    return material;
  }
  /**
   * Remove one material from the asset cache.
   *
   * @param id - Material identifier or path.
   */
  invalidateMaterial(id: string, options?: BaseFetchOptions) {
    this._assetManager.invalidateMaterial(id, options);
  }
  /**
   * Reload specific blue print materials
   *
   * @param filter - Determine whether a blue print material should reload.
   *
   */
  async reloadBluePrintMaterials(filter?: (m: PBRBluePrintMaterial) => boolean) {
    await this._assetManager.reloadBluePrintMaterials(filter);
  }
  /**
   * Mark specific blue print as changed
   * @param path - BluePrint file path
   */
  invalidateBluePrint(path: string, options?: BaseFetchOptions) {
    this._assetManager.invalidateBluePrint(path, options);
  }
  /**
   * Register a model loader by MIME type.
   */
  setModelLoader(mimeType: string, loader: ModelLoader) {
    this._assetManager.setModelLoader(mimeType, loader);
  }
  /**
   * Load a primitive by ID and track the allocation for reverse lookup.
   *
   * @param id - Primitive identifier or path.
   *
   * @returns A Promise resolving to the loaded primitive, or `null` if failed.
   */
  async fetchPrimitive<T extends Primitive = Primitive>(id: string, options?: { overrideVFS?: VFS }) {
    const primitive = await this._assetManager.fetchPrimitive<T>(id, options);
    if (primitive) {
      this._allocated.set(primitive, id);
    }
    return primitive;
  }
  /**
   * Load a font asset by path and track the allocation for reverse lookup.
   */
  async fetchFontAsset(path: string, options?: FontAssetFetchOptions) {
    const vfs = options?.overrideVFS ?? this.VFS;
    const id = vfs.normalizePath(path);
    const fontAsset = await this._assetManager.fetchFontAsset(id, options);
    if (fontAsset) {
      this._allocated.set(fontAsset, id);
      this._fontSources.set(fontAsset, vfs);
    }
    return fontAsset;
  }
  /**
   * Returns the cached font asset if it is already loaded.
   */
  getFontAsset(path: string, options?: BaseFetchOptions) {
    return this._assetManager.getFontAsset((options?.overrideVFS ?? this.VFS).normalizePath(path), options);
  }
  /**
   * Releases a cached font asset.
   */
  releaseFontAsset(asset: unknown, options?: BaseFetchOptions) {
    if (typeof asset === 'string') {
      const path = (options?.overrideVFS ?? this.VFS).normalizePath(asset);
      return this._assetManager.releaseFontAsset(path, options);
    }
    const path = this.getAssetId(asset);
    if (!path || !asset || typeof asset !== 'object') {
      return false;
    }
    const source = { overrideVFS: this._fontSources.get(asset) ?? options?.overrideVFS };
    // A caller may still own a font that was replaced after invalidation.
    return (
      this._assetManager.getFontAsset(path, source) === asset &&
      this._assetManager.releaseFontAsset(path, source)
    );
  }
  /**
   * Load a prefab content.
   * @param path - Path to the prefab JSON file in VFS.
   * @returns A Promise resolving to the prefab json object, or `null` on failure.
   */
  async loadPrefabContent(path: string): Promise<Nullable<{ type: string; data: object }>> {
    const normalizedPath = this._vfs.resolvePath(path);
    const cached = this._prefabContentCache?.get(normalizedPath);
    if (cached) {
      return cached;
    }
    const loadTask = (async () => {
      try {
        // Through the asset manager, so it is recorded for preloading and found in its cache
        // when preloaded; parsed for each caller, which may change what it gets
        const content = await this._assetManager.fetchTextData(normalizedPath);
        const json = JSON.parse(content) as { type: string; data: object };
        return json;
      } catch (err) {
        console.error(`Failed to load prefab from ${normalizedPath}:`, err);
        return null;
      }
    })();
    this._prefabContentCache?.set(normalizedPath, loadTask);
    return loadTask;
  }
  /**
   * Instantiate a prefab from a JSON file via VFS.
   * @param parent - Parent node to attach the instantiated prefab to.
   * @param path - Path to the prefab JSON file in VFS.
   * @returns A Promise resolving to the instantiated `SceneNode`, or `null` on failure.
   */
  async instantiatePrefab(parent: SceneNode, path: string): Promise<Nullable<SceneNode>> {
    try {
      const json = await this.loadPrefabContent(path);
      ASSERT(json?.type === 'SceneNode', 'Invalid prefab format');
      const tmpNode = new DRef(new SceneNode(parent.scene));
      tmpNode.get()!.remove();
      tmpNode.get()!.prefabId = this._vfs.resolvePath(path);
      const node = (await this.deserializeObject<SceneNode>(
        tmpNode.get(),
        json['data'] as Record<string, unknown>
      ))!;
      node.prefabId = tmpNode.get()!.prefabId;
      node.parent = parent;
      node.persistentId = randomUUID();
      tmpNode.dispose();
      return node;
    } catch (err) {
      console.error(`Failed to instantiate prefab from ${path}:`, err);
      return null;
    }
  }
  /**
   * Load a scene from a JSON file via VFS.
   *
   * @remarks
   * - Deserializes the scene graph.
   * - Waits for the assets nodes load for themselves once read, such as those of foliage
   *   layers (see {@link Scene.whenAssetsLoaded}), so they are fetched while the scene loads.
   * - Attaches scripts referenced by nodes after load (asynchronous).
   *
   * @param filename - Path to the scene JSON file in VFS.
   *
   * @returns A Promise resolving to the loaded `Scene`.
   */
  async loadScene(filename: string, options?: SceneFileOptions): Promise<Nullable<Scene>> {
    const content = (await this._vfs.readFile(filename, { encoding: 'utf8' })) as string;
    const json = JSON.parse(content);
    const previousEmbeddedDir = this._embeddedDir;
    this._embeddedDir = options?.embeddedDir || previousEmbeddedDir;
    try {
      const scene = await this.deserializeObject<Scene>(null, json);
      await scene?.whenAssetsLoaded();
      return scene;
    } finally {
      this._embeddedDir = previousEmbeddedDir;
    }
  }
  /**
   * Where the embedded file the scene names `path` is actually read and written.
   *
   * @remarks
   * The scene always records the object's own path. Only while a scene is saved or loaded with
   * {@link SceneFileOptions.embeddedDir} does the file live elsewhere, so the objects loaded from it
   * keep their own paths and a later regular save writes where it always did.
   *
   * @param path - Path of the embedded file as the scene records it.
   */
  resolveEmbeddedPath(path: string) {
    if (!this._embeddedDir) {
      return path;
    }
    return `${this._embeddedDir.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
  }
  /**
   * Read an embedded file the scene names `path`, from where {@link resolveEmbeddedPath} puts it.
   *
   * @param path - Path of the embedded file as the scene records it.
   */
  async readEmbeddedFile(path: string) {
    return (await this._vfs.readFile(this.resolveEmbeddedPath(path), { encoding: 'binary' })) as ArrayBuffer;
  }
  /**
   * Save a scene to a JSON file via VFS.
   *
   * @remarks
   * - Collects async export tasks for embedded resources and awaits them.
   * - Writes a UTF-8 JSON representation to VFS.
   *
   * @param scene - Scene to serialize and save.
   * @param filename - Destination path in VFS.
   * @param options - Where the embedded files go, if not to their own paths.
   */
  async saveScene(scene: Scene, filename: string, options?: SceneFileOptions): Promise<void> {
    const asyncTasks: Promise<unknown>[] = [];
    const previousPrefabContentCache = this._prefabContentCache;
    if (!previousPrefabContentCache) {
      this._prefabContentCache = new Map();
    }
    const previousEmbeddedDir = this._embeddedDir;
    this._embeddedDir = options?.embeddedDir || previousEmbeddedDir;
    try {
      const content = await this.serializeObject(scene, null, asyncTasks);
      await Promise.all(asyncTasks);
      await this._vfs.writeFile(filename, JSON.stringify(content, null, 2), {
        encoding: 'utf8',
        create: true
      });
    } finally {
      this._prefabContentCache = previousPrefabContentCache;
      this._embeddedDir = previousEmbeddedDir;
    }
  }
  private rebuildGraphStructure(
    nodes: Record<number, IGraphNode>,
    links: { startNodeId: number; startSlotId: number; endNodeId: number; endSlotId: number }[]
  ): GraphStructure {
    const gs: GraphStructure = {
      outgoing: {},
      incoming: {}
    };
    // Initialize adjacency lists
    for (const nodeId in nodes) {
      gs.outgoing[nodeId] = [];
      gs.incoming[nodeId] = [];
    }
    // Fill with links
    for (const link of links) {
      const outConnection: NodeConnection = {
        targetNodeId: link.endNodeId,
        startSlotId: link.startSlotId,
        endSlotId: link.endSlotId
      };

      const inConnection: NodeConnection = {
        targetNodeId: link.startNodeId,
        startSlotId: link.startSlotId,
        endSlotId: link.endSlotId
      };

      gs.outgoing[link.startNodeId]?.push(outConnection);
      gs.incoming[link.endNodeId]?.push(inConnection);
    }
    return gs;
  }
  private collectReachableBackward(
    gs: GraphStructure,
    nodes: Record<number, IGraphNode>,
    roots: number[]
  ): Set<number> {
    const reachable = new Set<number>();
    const q: number[] = [];

    for (const r of roots) {
      if (nodes[r]) {
        reachable.add(r);
        q.push(r);
      }
    }
    while (q.length > 0) {
      const u = q.shift()!;
      const ins = gs.incoming[u] || [];
      for (const conn of ins) {
        const v = conn.targetNodeId; // 前驱
        if (!reachable.has(v)) {
          reachable.add(v);
          q.push(v);
        }
      }
    }
    return reachable;
  }
  private getReverseTopologicalOrderFromRoots(
    gs: GraphStructure,
    nodes: Record<number, IGraphNode>,
    roots: number[]
  ): Nullable<{
    order: number[];
    levels: number[][];
  }> {
    if (!roots || roots.length === 0) {
      return { order: [], levels: [] };
    }
    const sub = this.collectReachableBackward(gs, nodes, roots);
    if (sub.size === 0) {
      return { order: [], levels: [] };
    }
    const outDegree = new Map<number, number>();
    for (const id of sub) {
      const outs = (gs.outgoing[id] || []).filter((c) => sub.has(c.targetNodeId));
      outDegree.set(id, outs.length);
    }
    let currentLevel = Array.from(outDegree.entries())
      .filter(([, deg]) => deg === 0)
      .map(([id]) => id);
    const result: number[] = [];
    const levels: number[][] = [];
    while (currentLevel.length > 0) {
      levels.push([...currentLevel]);
      result.push(...currentLevel);
      const nextLevel: number[] = [];
      for (const u of currentLevel) {
        const ins = gs.incoming[u] || [];
        for (const conn of ins) {
          const v = conn.targetNodeId; // 前驱
          if (!sub.has(v)) {
            continue;
          }
          const deg = outDegree.get(v)! - 1;
          outDegree.set(v, deg);
          if (deg === 0) {
            nextLevel.push(v);
          }
        }
      }
      currentLevel = nextLevel;
    }
    if (result.length !== sub.size) {
      console.warn('Subgraph contains cycles (from given roots).');
      return null;
    }
    return { order: result, levels };
  }
  createBluePrintDAG(
    nodeMap: Record<number, IGraphNode>,
    roots: number[],
    links: { startNodeId: number; startSlotId: number; endNodeId: number; endSlotId: number }[]
  ): BlueprintDAG {
    const gs = this.rebuildGraphStructure(nodeMap, links);
    for (const k in gs.incoming) {
      const node = nodeMap[k];
      for (const conn of gs.incoming[k]) {
        const input = node.inputs.find((input) => input.id === conn.endSlotId)!;
        input.inputNode = nodeMap[conn.targetNodeId];
        input.inputId = conn.startSlotId;
      }
    }
    return {
      graph: gs,
      nodeMap,
      roots,
      order: this.getReverseTopologicalOrderFromRoots(gs, nodeMap, roots)!.order.reverse()
    };
  }
  async loadBluePrint(path: string) {
    return this._assetManager.loadBluePrint(path);
  }
  /**
   * Clear cached allocations and asset-manager caches.
   *
   * @remarks
   * Useful when reloading content or changing VFS mounts.
   */
  clearCache() {
    this._allocated = new WeakMap();
    this._prefabContentCache?.clear();
    this._assetManager.clearCache();
  }
  /** Files the tracked materials under where their assets are now, as getAssetId() names them */
  private followMovedMaterials() {
    for (const [id, refs] of [...this._materialsByAssetId]) {
      const current = id.startsWith('/') ? this._vfs.resolvePath(id) : id;
      if (current !== id) {
        this._materialsByAssetId.delete(id);
        const existing = this._materialsByAssetId.get(current);
        if (existing) {
          refs.forEach((ref) => existing.add(ref));
        } else {
          this._materialsByAssetId.set(current, refs);
        }
      }
    }
  }
  private handleVFSChanged(
    type: 'created' | 'deleted' | 'moved' | 'modified',
    path: string,
    itemType: 'file' | 'directory',
    oldPath?: string
  ) {
    if (type === 'moved') {
      if (!oldPath) {
        this._prefabContentCache?.clear();
        this._assetManager.clearCache();
        return;
      }
      this.followMovedMaterials();
      const normalizedOldPath = this._vfs.normalizePath(oldPath);
      const normalizedPath = this._vfs.normalizePath(path);
      const recursive = itemType === 'directory';
      this._assetManager.invalidateAsset(normalizedOldPath, recursive);
      this._assetManager.invalidateAsset(normalizedPath, recursive);
      this.invalidatePrefabContent(normalizedOldPath, recursive);
      this.invalidatePrefabContent(normalizedPath, recursive);
      return;
    }
    const normalizedPath = this._vfs.normalizePath(path);
    const recursive = itemType === 'directory';
    this._assetManager.invalidateAsset(normalizedPath, recursive);
    this.invalidatePrefabContent(normalizedPath, recursive);
  }
  private invalidatePrefabContent(path: string, recursive: boolean) {
    if (!this._prefabContentCache) {
      return;
    }
    if (recursive) {
      const prefix = path.endsWith('/') ? path : `${path}/`;
      for (const key of [...this._prefabContentCache.keys()]) {
        if (key === path || key.startsWith(prefix)) {
          this._prefabContentCache.delete(key);
        }
      }
    } else {
      this._prefabContentCache.delete(path);
    }
  }
  private static readonly _pathPattern = /^([^\][]+)(?:\[(\d+)\])?$/;
  private static parsePropertyPath(str: string) {
    const match = str.match(this._pathPattern);
    if (match) {
      return {
        original: match[0],
        prefix: match[1],
        index: match[2] || null,
        indexValue: match[2] ? parseInt(match[2], 10) : null,
        hasIndex: !!match[2]
      };
    }
    return null;
  }
  /**
   * Find the object targeted by an animation track starting from a node.
   *
   * @remarks
   * - Parses a target path like `prop/subprop[0]/child` where indexed entries
   *   require `object_array` type and non-indexed entries require `object` type.
   * - Returns `null` if any segment cannot be resolved through registered metadata.
   *
   * @param node - Root node used as the starting point.
   * @param track - Property track containing a target path.
   *
   * @returns The resolved target object, or `null` if not found.
   */
  findAnimationTarget(node: SceneNode, track: PropertyTrack) {
    const target = track.target ?? '';
    const value: RequireOptionals<PropertyValue> = { num: [], bool: [], str: [], object: [] };
    const parts = target.split('/').filter((val) => !!val);
    let targetObj: Nullable<object> = node;
    while (parts.length > 0) {
      const propName = parts.shift()!;
      const info = ResourceManager.parsePropertyPath(propName);
      if (!info) {
        return null;
      }
      const cls = this.getClassByConstructor(targetObj.constructor as GenericConstructor);
      if (!cls) {
        return null;
      }
      const prop = this.getPropertyByClass(cls, info.prefix);
      if (!prop) {
        return null;
      }
      if (info.hasIndex) {
        if (prop.type !== 'object_array') {
          return null;
        }
        prop.get.call(targetObj, value);
        targetObj = value.object?.[info.indexValue!] ?? null;
      } else {
        if (prop.type !== 'object') {
          return null;
        }
        prop.get.call(targetObj, value);
        targetObj = value.object?.[0] ?? null;
      }
      if (!targetObj) {
        return null;
      }
    }
    return targetObj;
  }
  /** @internal */
  private registerProps(cls: SerializableClass) {
    if (!this._clsPropMap.get(cls)) {
      const props = cls.getProps() ?? [];
      this._clsPropMap.set(cls, props);
      for (const prop of props) {
        const path = `/${cls.name}/${prop.name}`;
        if (this._propMap[path]) {
          throw new Error(`Cannot register property ${path}: property name already exists`);
        }
        this._propMap[path] = prop;
        this._propNameMap.set(prop, path);
      }
    }
  }
  private getDefaultValue<T>(obj: T, prop: PropertyAccessor<T>) {
    let v = prop.getDefaultValue?.call(obj) ?? prop.default;
    if (v === undefined) {
      v = defaultValues[prop.type];
    }
    return v;
  }
  private isSerializedObjectEnvelope(v: unknown): v is Record<string, unknown> {
    return (
      !!v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      typeof (v as Record<string, unknown>).ClassName === 'string'
    );
  }
  private async deserializeObjectPropsForCls<T extends object>(
    obj: T,
    cls: SerializableClass,
    json: Record<string, unknown>
  ) {
    // Sorted on a copy: the registered list keeps its declared order, which the editor shows
    const props = [...(this.getPropertiesByClass(cls) ?? [])].sort((a, b) => (a.phase ?? 0) - (b.phase ?? 0));
    let currentPhase: number | undefined = undefined;
    const promises: Promise<void>[] = [];
    for (const prop of props) {
      const phase = prop.phase ?? 0;
      if (phase !== currentPhase) {
        currentPhase = phase;
        if (promises.length > 0) {
          await Promise.all(promises);
        }
      }
      if (prop.type === 'command') {
        continue;
      }
      if (!prop.set) {
        continue;
      }
      if (prop.isValid && !prop.isValid.call(obj)) {
        continue;
      }
      const persistent = prop.isPersistent?.call(obj) ?? true;
      if (!persistent) {
        continue;
      }
      const k = prop.name;
      if (prop.isSet && json[k] === undefined) {
        continue;
      }
      promises.push(
        (async () => {
          try {
            const v = json[k] ?? this.getDefaultValue(obj, prop);
            const tmpVal: RequireOptionals<PropertyValue> = {
              num: [0, 0, 0, 0],
              str: [''],
              bool: [false],
              object: [null]
            };
            switch (prop.type) {
              case 'object':
                if (typeof v === 'string' && v) {
                  tmpVal.str[0] = v;
                } else {
                  tmpVal.object[0] = v
                    ? Array.isArray(v)
                      ? v
                      : this.isSerializedObjectEnvelope(v)
                        ? ((await this.deserializeObject<any>(obj, v)) ?? null)
                        : v
                    : null;
                }
                break;
              case 'object_array':
                tmpVal.object = [];
                if (Array.isArray(v)) {
                  const values = await Promise.all(
                    v.map(async (p) =>
                      typeof p === 'string' && p
                        ? { kind: 'ref' as const, ref: p }
                        : {
                            kind: 'value' as const,
                            value: p
                              ? this.isSerializedObjectEnvelope(p)
                                ? ((await this.deserializeObject<any>(obj, p)) ?? null)
                                : p
                              : null
                          }
                    )
                  );
                  for (const value of values) {
                    if (value.kind === 'ref') {
                      tmpVal.str[0] = value.ref;
                    } else {
                      tmpVal.object.push(value.value);
                    }
                  }
                }
                break;
              case 'embedded':
                if (typeof v === 'string' && v) {
                  tmpVal.str[0] = v;
                }
                break;
              case 'float':
              case 'int':
                tmpVal.num[0] = v;
                break;
              case 'string':
                tmpVal.str[0] = v;
                break;
              case 'bool':
                tmpVal.bool[0] = v;
                break;
              case 'vec2':
              case 'int2':
                tmpVal.num[0] = v[0];
                tmpVal.num[1] = v[1];
                break;
              case 'vec3':
              case 'int3':
              case 'rgb':
                tmpVal.num[0] = v[0];
                tmpVal.num[1] = v[1];
                tmpVal.num[2] = v[2];
                break;
              case 'vec4':
              case 'int4':
              case 'rgba':
                tmpVal.num[0] = v[0];
                tmpVal.num[1] = v[1];
                tmpVal.num[2] = v[2];
                tmpVal.num[3] = v[3];
                break;
            }
            if (prop.set) {
              // Loading into a driven property changes what it is authored as, too
              setAuthoredPropertyValue(obj, k, tmpVal.num);
              await Promise.resolve(prop.set.call(obj, tmpVal, -1));
            }
          } catch (err) {
            console.warn(
              `Deserialize property failed: ${cls.name}.${k} on ${obj?.constructor?.name ?? 'UnknownObject'}: ${String(err)}`
            );
          }
        })()
      );
    }
    if (promises.length > 0) {
      await Promise.all(promises);
    }
  }
  private async serializeObjectPropsForCls<T extends object>(
    obj: T,
    cls: SerializableClass,
    json: Record<string, unknown>,
    asyncTasks?: Nullable<Promise<unknown>[]>
  ) {
    const props = this.getPropertiesByClass(cls) ?? [];
    for (const prop of props) {
      if (prop.isValid && !prop.isValid.call(obj)) {
        continue;
      }
      if (prop.type === 'command') {
        continue;
      }
      const persistent = prop.isPersistent?.call(obj) ?? true;
      if (!persistent || (prop.isSet && !prop.isSet.call(obj))) {
        continue;
      }
      const tmpVal: RequireOptionals<PropertyValue> = {
        num: [0, 0, 0, 0],
        str: [''],
        bool: [false],
        object: [null]
      };
      const k = prop.name;
      prop.get.call(obj, tmpVal);
      // A driven property is saved as authored, not as what its driver wrote last
      const authored = getAuthoredPropertyValue(obj, k);
      if (authored) {
        for (let i = 0; i < authored.length; i++) {
          tmpVal.num[i] = authored[i];
        }
      }
      switch (prop.type) {
        case 'object': {
          const value =
            typeof tmpVal.str[0] === 'string' && tmpVal.str[0]
              ? tmpVal.str[0]
              : tmpVal.object[0]
                ? Array.isArray(tmpVal.object[0])
                  ? tmpVal.object[0]
                  : await this.serializeObject(tmpVal.object[0], {}, asyncTasks)
                : null;
          if (value) {
            json[k] = value;
          } else if (prop.isSet) {
            // Set to nothing, which is not the same as what an unset one follows
            json[k] = '';
          }
          break;
        }
        case 'object_array':
          if (tmpVal.object.length > 0) {
            const arr: unknown[] = [];
            for (const p of tmpVal.object) {
              arr.push(await this.serializeObject(p, {}, asyncTasks));
            }
            json[k] = arr;
          }
          break;
        case 'embedded': {
          // No path: nothing embedded, and nothing to read back on load. isPersistent cannot say
          // so, it is also asked of the fresh object when loading.
          if (!tmpVal.str[0]) {
            break;
          }
          const relativePath = tmpVal.str[0].startsWith('/') ? tmpVal.str[0].slice(1) : tmpVal.str[0];
          json[k] = relativePath;
          if (asyncTasks) {
            const resource = tmpVal.object[0];
            const filePath = this.resolveEmbeddedPath(relativePath);
            asyncTasks.push(
              (async () => {
                const buffer = (await resource) as ArrayBuffer;
                await this.VFS.writeFile(filePath, buffer, {
                  encoding: 'binary',
                  create: true
                });
              })()
            );
          }
          break;
        }
        case 'float':
        case 'int':
          if (isAlwaysSaved(prop) || this.getDefaultValue(obj, prop) !== tmpVal.num[0]) {
            json[k] = tmpVal.num[0];
          }
          break;
        case 'string':
          if (isAlwaysSaved(prop) || this.getDefaultValue(obj, prop) !== tmpVal.str[0]) {
            json[k] = tmpVal.str[0];
          }
          break;
        case 'bool':
          if (isAlwaysSaved(prop) || this.getDefaultValue(obj, prop) !== tmpVal.bool[0]) {
            json[k] = tmpVal.bool[0];
          }
          break;
        case 'vec2':
        case 'int2':
          if (!isAlwaysSaved(prop)) {
            const v = this.getDefaultValue(obj, prop);
            if (v[0] === tmpVal.num[0] && v[1] === tmpVal.num[1]) {
              break;
            }
          }
          json[k] = [tmpVal.num[0], tmpVal.num[1]];
          break;
        case 'vec3':
        case 'int3':
        case 'rgb':
          if (!isAlwaysSaved(prop)) {
            const v = this.getDefaultValue(obj, prop);
            if (v[0] === tmpVal.num[0] && v[1] === tmpVal.num[1] && v[2] === tmpVal.num[2]) {
              break;
            }
          }
          json[k] = [tmpVal.num[0], tmpVal.num[1], tmpVal.num[2]];
          break;
        case 'vec4':
        case 'int4':
        case 'rgba':
          if (!isAlwaysSaved(prop)) {
            const v = this.getDefaultValue(obj, prop);
            if (
              v[0] === tmpVal.num[0] &&
              v[1] === tmpVal.num[1] &&
              v[2] === tmpVal.num[2] &&
              v[3] === tmpVal.num[3]
            ) {
              break;
            }
          }
          json[k] = [tmpVal.num[0], tmpVal.num[1], tmpVal.num[2], tmpVal.num[3]];
          break;
      }
    }
  }
}

/** The data in a user interface file of some type */
function getUIData(json: Record<string, unknown>, type: string, what: string) {
  if (json?.type !== type || !json.data) {
    throw new Error(`this is not a ${what}`);
  }
  return json.data as Record<string, unknown>;
}
