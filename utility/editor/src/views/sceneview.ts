import { ImGui } from '@zephyr3d/imgui';
import type { SceneModel } from '../models/scenemodel';
import { PostGizmoRenderer } from './gizmo/postgizmo';
import type { LineGizmo, ShapeGizmo, TransformSpace } from './gizmo/postgizmo';
import { PropertyEditor } from '../components/grid';
import type {
  Camera,
  Compositor,
  PickResult,
  PropertyAccessor,
  PropertyTrack,
  MeshMaterial,
  BoundingBox,
  Primitive,
  PropertyValue
} from '@zephyr3d/scene';
import {
  Mesh,
  ParticleSystem,
  ParticleEmitter,
  ParticleGradient,
  PointLight,
  RectLight,
  Scene,
  SpotLight,
  Water,
  LocalFogVolume,
  NavAreaVolume,
  NavLink,
  NavMeshVolume,
  SoundEmitter,
  ClipmapTerrain,
  FoliageSystem,
  River,
  RoadSpline,
  PerspectiveCamera,
  //OrthoCamera,
  getDevice,
  getEngine,
  Sprite,
  TextSprite,
  MSDFTextSprite,
  MSDFText,
  JointDynamicsModifier,
  SphereShape,
  CapsuleShape,
  RenderGraphExecutor,
  PIPELINE_CACHE_FILE
} from '@zephyr3d/scene';
import type { RGProfileResult, RGProfileScopeResult } from '@zephyr3d/scene';
import { renderSceneSDFView, SceneNode } from '@zephyr3d/scene';
import type { SceneSDFViewMode } from '@zephyr3d/scene';
import { DirectionalLight } from '@zephyr3d/scene';
import { eventBus } from '../core/eventbus';
import { ToolBar } from '../components/toolbar';
import type { ToolBarItem } from '../components/toolbar';
import { FontGlyph } from '../core/fontglyph';
import type { GenericConstructor, Nullable } from '@zephyr3d/base';
import { AABB, Interpolator, mimeTypeOf, Vector4 } from '@zephyr3d/base';
import { DRef, HttpFS, PathUtils } from '@zephyr3d/base';
import { ASSERT, Matrix4x4, Quaternion, Vector3 } from '@zephyr3d/base';
import type { TRS } from '../types';
import { Dialog } from './dlg/dlg';
import { isDesktopApp } from '../core/services/desktop';
import { renderTextureViewer } from '../components/textureviewer';
import { MenubarView } from '../components/menubar';
import type { MenuBarOptions } from '../components/menubar';
import { StatusBar } from '../components/statusbar';
import { BaseView } from './baseview';
import { CommandManager, CompositeCommand, type Command } from '../core/command';
import {
  AddAssetCommand,
  AddHairCommand,
  createHairNodeFromAsset,
  AddMeshCommand,
  BUILTIN_LAMBERT_MATERIAL_PATH,
  AddChildCommand,
  AddPrefabCommand,
  AddShapeCommand,
  BatchNodeDeleteCommand,
  PropertyEditCommand,
  NodeCloneCommand,
  NodeDeleteCommand,
  NodeReparentCommand,
  NodeTransformCommand,
  CustomCommand
} from '../commands/scenecommands';
import {
  ApplyPhysicsPresetCommand,
  RemovePhysicsCommand,
  type PhysicsPreset
} from '../commands/physicscommands';
import { drawPhysicsPresetItems } from './physicsmenu';
import { DlgCollisionLayers } from './dlg/collisionlayersdlg';
import { ColliderGizmo } from './gizmo/collidergizmo';
import { NavMeshGizmo } from './gizmo/navmeshgizmo';
import { NavMeshService } from '../core/services/navmeshes';
import { buildNavMeshes, describeNavLink, describeNavMesh } from '../helpers/navmeshbuild';
import { SoundEmitterGizmo } from './gizmo/soundemittergizmo';
import { NodeProxy } from '../helpers/proxy';
import { ExposureAssistant } from './exposureassistant';
import { clearScriptPropertyAccessorCache } from '../helpers/scriptprops';
import { getMorphTargetGroupPropertyAccessors } from '../helpers/morphtargetprops';
import { shapePrimitivePaths, type ShapePrimitiveType } from '../helpers/shapeprimitives';
import {
  ensureNodeDefaultName,
  getDefaultNodeNameFromAssetPath,
  getDefaultNodeNameFromCtor,
  getDefaultShapeNodeName
} from '../helpers/defaultnodename';
import type { EditTool, EditToolContext } from './edittools/edittool';
import { createEditTool, isObjectEditable } from './edittools/edittool';
import { calcHierarchyBoundingBoxWorld } from '../helpers/misc';
import { DialogRenderer } from '../components/modal';
import { DlgEditColorTrack } from './dlg/editcolortrackdlg';
import { DlgCurveEditor } from './dlg/curveeditordlg';
import { BottomView } from '../components/bottomview';
import type {
  VFSRendererAssetPickerPayload,
  VFSRendererSceneNodeDropPayload
} from '../components/vfsrenderer';
import { ProjectService } from '../core/services/project';
import { LanguageSessions } from '../core/services/languagesessions';
import {
  isPipelineWarmupCamera,
  readPipelineCache,
  RECORD_PROFILE_PARAM,
  setPipelineWarmupCamera
} from '../core/services/pipelinecache';
import type { DeviceProfile } from '@zephyr3d/device';
import type { SceneController } from '../controllers/scenecontroller';
import { EditorCameraController } from '../helpers/editorcontroller';
import { ensureDependencies } from '../core/build/dep';
import { SceneHierarchy } from '../components/scenehierarchy';
import type { SceneHierarchyEditState, SceneHierarchyNodePickerPayload } from '../components/scenehierarchy';
import { DockPannel, ResizeDirection } from '../components/dockpanel';
import { ScriptPanel } from '../components/scriptpanel';
import { DlgSaveFile } from './dlg/savefiledlg';
import { ResourceService } from '../core/services/resource';
import { DlgMessage } from './dlg/messagedlg';
import type { RuntimeEditorMenuContext, RuntimeEditorSceneContext } from '../core/plugin';
import type { RuntimeEditorMenuItem } from '../core/plugin';
import { currentAssetPath } from '../core/services/assetfiles';
import type { EditorCommands, EditorProxy } from '../core/pluginapi';

type MultiTransformItem = {
  node: SceneNode;
  startWorld: Matrix4x4;
  startTransform: TRS;
};
type PropertySnapshot = {
  num: number[];
  str: string[];
  bool: boolean[];
  object: object[];
};
type SyncedPropertyRecord = {
  oldValue: PropertySnapshot;
  newValue: PropertySnapshot;
};

/**
 * A linear RGB curve the gradient dialog can edit: white for none, otherwise the first three
 * channels of the curve at its keys
 */
function toRGBCurve(curve: Nullable<Interpolator>) {
  const keys = curve && curve.inputs.length > 0 ? Array.from(curve.inputs) : [0, 1];
  const outputs = new Float32Array(keys.length * 3).fill(1);
  if (curve) {
    const value = new Float32Array(curve.stride);
    keys.forEach((t, i) => {
      curve.interpolate(t, value);
      for (let j = 0; j < 3; j++) {
        outputs[i * 3 + j] = value[Math.min(j, value.length - 1)];
      }
    });
  }
  return new Interpolator('linear', 'vec3', new Float32Array(keys), outputs);
}

/** The alpha of an RGBA curve at its keys, or null if it has no alpha channel */
function alphaOfCurve(curve: Nullable<Interpolator>) {
  if (!curve || curve.stride < 4 || curve.inputs.length === 0) {
    return null;
  }
  const keys = Array.from(curve.inputs);
  const value = new Float32Array(curve.stride);
  const outputs = new Float32Array(keys.length);
  keys.forEach((t, i) => {
    curve.interpolate(t, value);
    outputs[i] = value[3];
  });
  return new Interpolator('linear', 'number', new Float32Array(keys), outputs);
}

export class SceneView extends BaseView<SceneModel, SceneController> {
  private readonly _cmdManager: CommandManager;
  private _postGizmoRenderer: Nullable<PostGizmoRenderer>;
  private _rightDockPanel: DockPannel;
  private readonly _propGrid: PropertyEditor;
  private readonly _scriptPanel: ScriptPanel;
  private readonly _toolbar: ToolBar;
  private _leftDockPanel: Nullable<DockPannel>;
  private _sceneHierarchy: Nullable<SceneHierarchy>;
  private readonly _menubar: MenubarView;
  private _assetView: Nullable<BottomView>;
  private readonly _statusbar: StatusBar;
  private readonly _transformNode: DRef<SceneNode>;
  private _oldTransform: Nullable<TRS>;
  private _workspaceDragging: boolean;
  private _renderDropZone: boolean;
  /** Preview windows of the desktop app open: the viewport is not drawn meanwhile */
  private _previewWindowsOpen = 0;
  private readonly _nodeToBePlaced: DRef<SceneNode>;
  private _typeToBePlaced: 'shape' | 'asset' | 'mesh' | 'prefab' | 'node' | 'hair' | 'none';
  private _ctorToBePlaced: Nullable<{ new (scene: Scene): SceneNode }>;
  private _descToBePlaced: Nullable<string>;
  /** Name of the node to be placed, empty for that of its class, and what sets it up */
  private _nameToBePlaced: string;
  private _initToBePlaced: Nullable<(node: SceneNode) => void>;
  private _assetToBeAdded: Nullable<string>;
  private _shapeToBeAdded: Nullable<{ cls: string }>;
  private _mousePosX: number;
  private _mousePosY: number;
  private _pickResult: Nullable<PickResult>;
  private _postGizmoCaptured: boolean;
  private _showTextureViewer: boolean;
  private _wireframe: boolean;
  private _lodColoration: boolean;
  private _shadowCacheView: boolean;
  private _sdfView: Nullable<SceneSDFViewMode>;
  private _sdfViewExposure: number;
  private _showColliders: boolean;
  private _colliderGizmo: Nullable<ColliderGizmo>;
  private _showNavMeshes: boolean;
  private _navMeshGizmo: Nullable<NavMeshGizmo>;
  private _soundEmitterGizmo: Nullable<SoundEmitterGizmo>;
  /** Whether the gizmo renderer was added to the compositor for the frame being drawn. */
  private _gizmoEffectAppended: boolean;
  /** Called once per frame after the viewport is drawn, each until it returns true */
  private _frameRenderHooks: (() => boolean)[];
  private _showDeviceInfo: boolean;
  /** GPU objects alive at the last Mark of the device information window */
  private _gpuObjectMark: Set<number> | null = null;
  private _showProfiler: boolean;
  /** Measures the view and helps set a manual exposure, see View > Exposure Assistant. */
  private readonly _exposureAssistant: ExposureAssistant;
  /** Latest resolved render graph GPU profile, shown in the Profiler window. */
  private _profileResult: Nullable<RGProfileResult>;
  /** Guards against issuing a new profile resolve while one is still pending. */
  private _profilePending: boolean;
  /** Timestamp (ms, device clock) of the last profile sample; throttled to ~1 Hz. */
  private _profileLastSampleTime: number;
  private readonly _clipBoardData: DRef<SceneNode>;
  private _clipBoardNodes: SceneNode[];
  private _proxy: Nullable<NodeProxy>;
  private readonly _currentEditTool: DRef<EditTool>;
  private readonly _cameraAnimationEyeFrom: Vector3;
  private readonly _cameraAnimationTargetFrom: Vector3;
  private readonly _cameraAnimationEyeTo: Vector3;
  private readonly _cameraAnimationTargetTo: Vector3;
  private _cameraAnimationTime: number;
  private readonly _cameraAnimationDuration: number;
  private _animatedCamera: Nullable<Camera>;
  private readonly _editingProps: Map<object, Map<PropertyAccessor, { id: string; value: number[] }>>;
  /** Curves and gradients being edited, with their dialog ids */
  private readonly _editingCurves: Map<Interpolator | ParticleGradient, string>;
  private _trackId: number;
  private _lastDuplicateTarget: 'scene' | 'asset';
  private _multiTransformItems: MultiTransformItem[];
  private _multiTransformMasterStartWorld: Nullable<Matrix4x4>;
  private _multiTransformPivot: Nullable<SceneNode>;
  private _preferredTransformSpace: TransformSpace;
  private _suspendMultiPropertySync: boolean;
  private _syncedPropertySessions: Map<string, Map<SceneNode, SyncedPropertyRecord>>;
  private readonly _editToolContext: EditToolContext;
  /** Scene context shared by the scene hierarchy's per-row edit checks within one ImGui frame */
  private _hierarchyEditContext: Nullable<RuntimeEditorSceneContext>;
  private _hierarchyEditContextFrame: number;
  private _activePluginContributionShortcuts: boolean;
  private _springBoneGizmo: LineGizmo;
  private _springBoneColliderGizmo: ShapeGizmo;
  private _springBone: JointDynamicsModifier;
  private _propGridScrollTopFrames: number;
  private _assetPlacementLoadingCount: number;
  private _busyTaskCount: number;
  private _busyStatusText: string;
  constructor(controller: SceneController) {
    super(controller);
    window.zephyrEditorDesktop?.preview?.onStateChanged?.((state) => {
      this._previewWindowsOpen = state.open;
    });
    this._cmdManager = new CommandManager();
    this._transformNode = new DRef();
    this._oldTransform = null;
    this._workspaceDragging = false;
    this._renderDropZone = false;
    this._nodeToBePlaced = new DRef();
    this._typeToBePlaced = 'none';
    this._ctorToBePlaced = null;
    this._descToBePlaced = null;
    this._nameToBePlaced = '';
    this._initToBePlaced = null;
    this._assetToBeAdded = null;
    this._shapeToBeAdded = null;
    this._clipBoardData = new DRef();
    this._mousePosX = -1;
    this._mousePosY = -1;
    this._pickResult = null;
    this._postGizmoCaptured = false;
    this._showTextureViewer = false;
    this._wireframe = false;
    this._lodColoration = false;
    this._shadowCacheView = false;
    this._sdfView = null;
    this._sdfViewExposure = 1;
    this._showColliders = false;
    this._colliderGizmo = null;
    this._showNavMeshes = false;
    this._navMeshGizmo = null;
    this._soundEmitterGizmo = null;
    this._gizmoEffectAppended = false;
    this._frameRenderHooks = [];
    this._showDeviceInfo = false;
    this._showProfiler = false;
    this._profileResult = null;
    this._profilePending = false;
    this._profileLastSampleTime = 0;
    this._exposureAssistant = new ExposureAssistant({
      getScene: () => this.controller.model?.scene ?? null,
      getCamera: () => this.controller.model?.scene?.mainCamera ?? null,
      executeCommand: async (command) => {
        await this._cmdManager.execute(command);
        // Switching the exposure mode shows other camera properties
        this._propGrid.refresh();
        eventBus.dispatchEvent('scene_changed');
      }
    });
    this._clipBoardNodes = [];
    this._proxy = null;
    this._springBoneGizmo = null;
    this._springBoneColliderGizmo = null;
    this._springBone = null;
    this._propGridScrollTopFrames = 0;
    this._assetPlacementLoadingCount = 0;
    this._busyTaskCount = 0;
    this._busyStatusText = '';
    this._currentEditTool = new DRef();
    this._hierarchyEditContext = null;
    this._hierarchyEditContextFrame = -1;
    this._cameraAnimationEyeFrom = new Vector3();
    this._cameraAnimationTargetFrom = new Vector3();
    this._cameraAnimationEyeTo = new Vector3();
    this._cameraAnimationTargetTo = new Vector3();
    this._cameraAnimationTime = 0;
    this._cameraAnimationDuration = 100;
    this._animatedCamera = null;
    this._editingProps = new Map();
    this._editingCurves = new Map();
    this._trackId = 0;
    this._lastDuplicateTarget = 'scene';
    this._multiTransformItems = [];
    this._multiTransformMasterStartWorld = null;
    this._multiTransformPivot = null;
    this._preferredTransformSpace = 'world';
    this._suspendMultiPropertySync = false;
    this._syncedPropertySessions = new Map();
    this._activePluginContributionShortcuts = false;
    this._editToolContext = {
      executeCommand: (command) => this._cmdManager.execute(command),
      notifySceneChanged: () => eventBus.dispatchEvent('scene_changed'),
      refreshProperties: () => this._propGrid.refresh(),
      getCamera: () => this.controller.model.scene.mainCamera ?? null,
      getViewportRect: () => {
        const viewport = this.controller.model.scene.mainCamera?.viewport;
        if (!viewport) {
          return null;
        }
        return [
          viewport[0],
          getDevice().canvas.clientHeight - viewport[1] - viewport[3],
          viewport[2],
          viewport[3]
        ];
      }
    };
    this._statusbar = new StatusBar();
    this._menubar = new MenubarView(this.createMenuOptions());
    this._toolbar = new ToolBar(
      'MainToolBar',
      this.createToolbarItems(),
      0,
      this._menubar.height,
      -1,
      30,
      16,
      16,
      10
    );
    this._rightDockPanel = new DockPannel(0, 0, 400, 0, 8, 200, 600, ResizeDirection.Left);
    this._propGrid = new PropertyEditor(0.4);
    this._scriptPanel = new ScriptPanel({
      onPropertyChanged: (object, prop) => this.handleObjectPropertyChanged(object, prop),
      onPropertyEditFinished: (object, prop, oldValue, newValue) =>
        void this.handleObjectPropertyEditFinished(object, prop, oldValue, newValue),
      onSceneChanged: () => eventBus.dispatchEvent('scene_changed'),
      onRefreshMainProperties: () => this._propGrid.refresh(),
      getScriptInspectorAccessors: (context) => this.editor.plugins.getScriptInspectorAccessors(context)
    });
    this._propGrid.setExtraPropertiesProvider('morph-target-groups', (object) =>
      getMorphTargetGroupPropertyAccessors(object)
    );
    this._propGrid.setExtraPropertiesProvider('plugin-contributions', (object) =>
      this.editor.plugins.getPropertyAccessors(object)
    );
    this._propGrid.setExtraPropertiesProvider('collision-layers', (object) =>
      this.getCollisionLayerAccessors(object)
    );
    this._propGrid.setExtraPropertiesProvider(
      'nav-mesh',
      (object) => this.getNavMeshAccessors(object),
      'class'
    );
    this._propGrid.setExtraPropertiesProvider(
      'nav-link',
      (object) => this.getNavLinkAccessors(object),
      'class'
    );
    this._postGizmoRenderer = null;
    this._leftDockPanel = null;
    this._sceneHierarchy = null;
    this._assetView = null;
  }
  get editor() {
    return this.controller.editor;
  }
  get toolbar() {
    return this._toolbar;
  }
  get cmdManager() {
    return this._cmdManager;
  }
  get busy() {
    return this._cmdManager.busy || this._assetPlacementLoadingCount > 0 || this._busyTaskCount > 0;
  }
  beginBusyTask(statusText: string) {
    this._busyTaskCount++;
    this._busyStatusText = statusText?.trim() ?? '';
    this._statusbar.setStatus(this._busyStatusText);
  }
  /** Replaces the status text of the running busy tasks */
  updateBusyTask(statusText: string) {
    if (this._busyTaskCount > 0) {
      this._busyStatusText = statusText?.trim() ?? '';
      this._statusbar.setStatus(this._busyStatusText);
    }
  }
  endBusyTask(statusText?: string) {
    this._busyTaskCount = Math.max(0, this._busyTaskCount - 1);
    if (this._busyTaskCount === 0) {
      this._busyStatusText = '';
    } else if (statusText !== undefined) {
      this._busyStatusText = statusText?.trim() ?? this._busyStatusText;
    }
    this._statusbar.setStatus(this._busyStatusText);
  }
  get editToolContext() {
    return this._editToolContext;
  }
  /** The distance field debug view drawn over the scene, null for none; see View > Distance Field and the GI views. */
  get sdfView(): Nullable<SceneSDFViewMode> {
    return this._sdfView;
  }
  set sdfView(val: Nullable<SceneSDFViewMode>) {
    this._sdfView = val ?? null;
  }
  /** Exposure of the radiance and irradiance debug views. */
  get sdfViewExposure() {
    return this._sdfViewExposure;
  }
  set sdfViewExposure(val: number) {
    this._sdfViewExposure = Math.max(0, val);
  }
  private createMenuOptions(): MenuBarOptions {
    const menuOptions: MenuBarOptions = {
      items: [
        {
          label: 'Project',
          id: 'project',
          subMenus: [
            {
              label: 'New Project...',
              action: () => {
                eventBus.dispatchEvent('action', 'NEW_PROJECT');
                return true;
              }
            },
            {
              label: 'Open Project...',
              action: () => {
                eventBus.dispatchEvent('action', 'OPEN_PROJECT');
                return true;
              }
            },
            {
              label: 'Close Project',
              action: () => {
                eventBus.dispatchEvent('action', 'CLOSE_PROJECT');
                return true;
              }
            },
            {
              label: 'Export Project',
              action: () => {
                eventBus.dispatchEvent('action', 'EXPORT_PROJECT');
                return true;
              }
            },
            {
              label: 'Delete Project',
              action: () => {
                eventBus.dispatchEvent('action', 'DELETE_PROJECT');
                return true;
              }
            },
            {
              label: '-'
            },
            {
              label: 'Project Settings...',
              action: () => {
                eventBus.dispatchEvent('action', 'PROJECT_SETTINGS');
                return true;
              }
            },
            {
              label: 'Languages...',
              action: () => {
                eventBus.dispatchEvent('edit_languages');
                return true;
              }
            },
            {
              label: 'Sync Asset References',
              action: () => {
                eventBus.dispatchEvent('action', 'SYNC_ASSET_REFERENCES');
                return true;
              }
            },
            {
              label: 'Check Asset Links',
              action: () => {
                eventBus.dispatchEvent('action', 'CHECK_ASSET_LINKS');
                return true;
              }
            },
            {
              label: 'Build Project',
              action: () => {
                eventBus.dispatchEvent('action', 'BUILD_PROJECT');
                return true;
              }
            },
            {
              label: 'Clear Pipeline Cache...',
              action: () => {
                void this.clearPipelineCache();
                return true;
              }
            },
            {
              label: '-'
            },
            {
              label: 'Plugin Manager...',
              action: () => {
                eventBus.dispatchEvent('action', 'SYSTEM_PLUGINS');
                return true;
              }
            }
          ]
        },
        {
          label: 'Scene',
          id: 'scene',
          subMenus: [
            {
              label: 'New Scene',
              shortCut: 'Ctrl+N',
              action: () => {
                eventBus.dispatchEvent('action', 'NEW_DOC');
                return true;
              }
            },
            {
              label: 'Create Example Scene...',
              action: () => {
                eventBus.dispatchEvent('action', 'NEW_EXAMPLE_DOC');
                return true;
              }
            },
            {
              label: 'Open Scene...',
              shortCut: 'Ctrl+O',
              action: () => {
                eventBus.dispatchEvent('action', 'OPEN_DOC');
                return true;
              }
            },
            {
              label: 'Save Scene',
              shortCut: 'Ctrl+S',
              action: () => {
                eventBus.dispatchEvent('action', 'SAVE_DOC');
                return true;
              }
            },
            {
              label: 'Save Scene As...',
              shortCut: 'Ctrl+Alt+S',
              action: () => {
                eventBus.dispatchEvent('action', 'SAVE_DOC_AS');
                return true;
              }
            }
          ]
        },
        {
          label: 'Edit',
          id: 'edit',
          subMenus: [
            {
              label: 'Undo',
              shortCut: 'Ctrl+Z',
              action: () => {
                this._cmdManager.undo();
                return true;
              }
            },
            {
              label: 'Redo',
              shortCut: 'Ctrl+Y',
              action: () => {
                this._cmdManager.redo();
                return true;
              }
            },
            {
              label: 'Copy',
              shortCut: 'Ctrl+C',
              action: () => {
                this.handleCopySelectedNodes();
                return true;
              }
            },
            {
              label: 'Paste',
              shortCut: 'Ctrl+V',
              action: () => {
                this.handlePasteNode();
                return true;
              }
            }
          ]
        },
        {
          label: 'Add',
          id: 'add',
          subMenus: [
            {
              label: 'Mesh',
              subMenus: [
                {
                  label: 'Box',
                  action: () => {
                    this.handleAddShape('/assets/@builtins/primitives/box.zmsh');
                    return true;
                  }
                },
                {
                  label: 'Sphere',
                  action: () => {
                    this.handleAddShape('/assets/@builtins/primitives/sphere.zmsh');
                    return true;
                  }
                },
                {
                  label: 'Plane',
                  action: () => {
                    this.handleAddShape('/assets/@builtins/primitives/plane.zmsh');
                    return true;
                  }
                },
                {
                  label: 'Cylinder',
                  action: () => {
                    this.handleAddShape('/assets/@builtins/primitives/cylinder.zmsh');
                    return true;
                  }
                },
                {
                  label: 'Torus',
                  action: () => {
                    this.handleAddShape('/assets/@builtins/primitives/torus.zmsh');
                    return true;
                  }
                },
                {
                  label: 'Tetrahedron',
                  action: () => {
                    this.handleAddShape('/assets/@builtins/primitives/tetrahedron.zmsh');
                    return true;
                  }
                }
              ]
            },
            {
              label: 'Light',
              subMenus: [
                {
                  label: 'Directional Light',
                  action: () => {
                    this.handleAddNode(DirectionalLight, 'Add directional light');
                    return true;
                  }
                },
                {
                  label: 'Point Light',
                  action: () => {
                    this.handleAddNode(PointLight, 'Add point light');
                    return true;
                  }
                },
                {
                  label: 'Spot Light',
                  action: () => {
                    this.handleAddNode(SpotLight, 'Add spot light');
                    return true;
                  }
                },
                {
                  label: 'Rect Light',
                  action: () => {
                    this.handleAddNode(RectLight, 'Add rect light');
                    return true;
                  }
                }
              ]
            },
            {
              label: 'Camera',
              subMenus: [
                {
                  label: 'Perspective Camera',
                  action: () => {
                    this.handleAddNode(PerspectiveCamera, 'Add perspective camera');
                    return true;
                  }
                }
                /*
                {
                  label: 'Orthogonal Camera',
                  action: () => this.handleAddNode(OrthoCamera, 'Add orthogonal camera')
                }
                */
              ]
            },
            {
              label: 'Text',
              subMenus: [
                {
                  label: 'TextSprite',
                  action: () => {
                    this.handleAddNode(TextSprite, 'Add TextSprite');
                    return true;
                  }
                },
                {
                  label: 'MSDFText',
                  action: () => {
                    this.handleAddNode(MSDFText, 'Add MSDFText');
                    return true;
                  }
                },
                {
                  label: 'MSDFTextSprite',
                  action: () => {
                    this.handleAddNode(MSDFTextSprite, 'Add MSDFTextSprite');
                    return true;
                  }
                }
              ]
            },
            {
              label: 'Sprite',
              action: () => {
                this.handleAddNode(Sprite, 'Add Sprite');
                return true;
              }
            },
            {
              label: 'Particle Emitter',
              action: () => {
                this.handleAddNode(ParticleEmitter, 'Add particle emitter');
                return true;
              }
            },
            {
              label: 'Particle System (Legacy)',
              action: () => {
                this.handleAddNode(ParticleSystem, 'Add particle system');
                return true;
              }
            },
            {
              label: 'Water',
              action: () => {
                this.handleAddNode(Water, 'Add water');
                return true;
              }
            },
            {
              label: 'Local Fog Volume',
              action: () => {
                this.handleAddNode(LocalFogVolume, 'Add local fog volume');
                return true;
              }
            },
            {
              label: 'Fog Clearing Volume',
              action: () => {
                this.handleAddNode(
                  LocalFogVolume,
                  'Add fog clearing volume',
                  'Fog Clearing Volume',
                  (node) => {
                    node.mode = 'clear';
                  }
                );
                return true;
              }
            },
            {
              label: 'Nav Mesh Volume',
              action: () => {
                this.handleAddNode(NavMeshVolume, 'Add nav mesh volume');
                return true;
              }
            },
            {
              label: 'Nav Area Volume',
              action: () => {
                this.handleAddNode(NavAreaVolume, 'Add nav area volume');
                return true;
              }
            },
            {
              label: 'Nav Link',
              action: () => {
                this.handleAddNode(NavLink, 'Add nav link');
                return true;
              }
            },
            {
              label: 'Sound Emitter',
              action: () => {
                this.handleAddNode(SoundEmitter, 'Add sound emitter');
                return true;
              }
            },
            {
              label: 'Terrain',
              action: () => {
                this.handleAddNode(ClipmapTerrain, 'Add terrain');
                return true;
              }
            },
            {
              label: 'Foliage',
              action: () => {
                this.handleAddNode(FoliageSystem, 'Add foliage');
                return true;
              }
            },
            {
              label: 'Road',
              action: () => {
                this.handleAddNode(RoadSpline, 'Add road');
                return true;
              }
            },
            {
              label: 'River',
              action: () => {
                this.handleAddNode(River, 'Add river');
                return true;
              }
            }
          ]
        },
        {
          label: 'View',
          id: 'view',
          subMenus: [
            {
              label: 'Grid',
              action: () => {
                this._postGizmoRenderer!.drawGrid = !this._postGizmoRenderer!.drawGrid;
                return true;
              },
              checked: () => !!this._postGizmoRenderer!.drawGrid
            },
            {
              label: 'Wireframe',
              action: () => {
                this._wireframe = !this._wireframe;
                return true;
              },
              checked: () => this._wireframe
            },
            {
              label: 'LOD Coloration',
              action: () => {
                this._lodColoration = !this._lodColoration;
                return true;
              },
              checked: () => this._lodColoration
            },
            {
              label: 'Shadow Cache',
              action: () => {
                this._shadowCacheView = !this._shadowCacheView;
                return true;
              },
              checked: () => this._shadowCacheView
            },
            {
              label: 'Distance Field',
              action: () => {
                this._sdfView = this._sdfView === 'distance' ? null : 'distance';
                return true;
              },
              checked: () => this._sdfView === 'distance'
            },
            {
              label: 'Voxel Albedo',
              action: () => {
                this._sdfView = this._sdfView === 'albedo' ? null : 'albedo';
                return true;
              },
              checked: () => this._sdfView === 'albedo'
            },
            {
              label: 'Voxel Emissive',
              action: () => {
                this._sdfView = this._sdfView === 'emissive' ? null : 'emissive';
                return true;
              },
              checked: () => this._sdfView === 'emissive'
            },
            {
              label: 'Voxel Radiance',
              action: () => {
                this._sdfView = this._sdfView === 'radiance' ? null : 'radiance';
                return true;
              },
              checked: () => this._sdfView === 'radiance'
            },
            {
              label: 'GI Sky Occlusion',
              action: () => {
                this._sdfView = this._sdfView === 'skyVisibility' ? null : 'skyVisibility';
                return true;
              },
              checked: () => this._sdfView === 'skyVisibility'
            },
            {
              label: 'GI Irradiance',
              action: () => {
                this._sdfView = this._sdfView === 'irradiance' ? null : 'irradiance';
                return true;
              },
              checked: () => this._sdfView === 'irradiance'
            },
            {
              label: 'Show Colliders',
              action: () => {
                this._showColliders = !this._showColliders;
                return true;
              },
              checked: () => this._showColliders
            },
            {
              label: 'Show Nav Meshes',
              action: () => {
                this._showNavMeshes = !this._showNavMeshes;
                return true;
              },
              checked: () => this._showNavMeshes
            },
            {
              label: 'Show Local Fog Volumes',
              action: () => {
                if (this._proxy) {
                  this._proxy.fogVolumesVisible = !this._proxy.fogVolumesVisible;
                }
                return true;
              },
              checked: () => this._proxy?.fogVolumesVisible ?? true
            },
            {
              label: 'Show Sound Emitters',
              action: () => {
                if (this._proxy) {
                  this._proxy.soundEmittersVisible = !this._proxy.soundEmittersVisible;
                }
                return true;
              },
              checked: () => this._proxy?.soundEmittersVisible ?? true
            },
            {
              label: 'Texture viewer',
              id: 'SHOW_TEXTURE_VIEWER',
              action: () => {
                this._showTextureViewer = !this._showTextureViewer;
                return true;
              },
              checked: () => this._showTextureViewer
            },
            {
              label: 'Device Information',
              id: 'SHOW_DEVICE_INFO',
              action: () => {
                this._showDeviceInfo = !this._showDeviceInfo;
                return true;
              },
              checked: () => this._showDeviceInfo
            },
            {
              label: 'Exposure Assistant',
              id: 'SHOW_EXPOSURE_ASSISTANT',
              action: () => {
                this._exposureAssistant.open = !this._exposureAssistant.open;
                return true;
              },
              checked: () => this._exposureAssistant.open
            },
            {
              label: 'Profiler',
              id: 'SHOW_PROFILER',
              action: () => {
                this._showProfiler = !this._showProfiler;
                if (this._showProfiler) {
                  RenderGraphExecutor.setDefaultProfilingOptions({
                    enabled: true,
                    graph: true,
                    pass: true,
                    subpass: true,
                    includePendingUploads: true,
                    maxPendingFrames: 3,
                    label: 'RenderGraph'
                  });
                } else {
                  RenderGraphExecutor.setDefaultProfilingOptions(false);
                }
                return true;
              }
            }
          ]
        },
        {
          label: 'Help',
          id: 'help',
          subMenus: [
            {
              label: 'About...',
              action: () => {
                eventBus.dispatchEvent('action', 'HELP_ABOUT');
                return true;
              }
            },
            ...(isDesktopApp()
              ? [
                  {
                    label: 'Editor Settings...',
                    action: () => {
                      eventBus.dispatchEvent('action', 'EDITOR_SETTINGS');
                      return true;
                    }
                  },
                  {
                    label: 'Toggle DevTools',
                    shortCut: 'F12',
                    action: () => {
                      eventBus.dispatchEvent('action', 'TOGGLE_DEVTOOLS');
                      return true;
                    }
                  }
                ]
              : [])
          ]
        }
      ]
    };
    this.editor.plugins.applyMainMenuContributions(menuOptions.items, {
      location: 'main',
      scene: this.createSceneContext()
    });
    return menuOptions;
  }
  private createToolbarItems(): ToolBarItem[] {
    return (
      [
        {
          label: FontGlyph.glyphs['mouse-pointer'],
          shortcut: 'Q',
          tooltip: () => 'Select node',
          selected: () => {
            return this._postGizmoRenderer!.mode === 'select';
          },
          action: () => {
            // 检查是否正在处理摄像机移动
            const cameraController = this.controller.model.scene.mainCamera
              ?.controller as EditorCameraController;
            if (cameraController && cameraController.isRightMouseDown()) {
              return false; // 如果正在处理摄像机移动，不激活选择工具
            }
            this._postGizmoRenderer!.mode = 'select';
            return true;
          }
        },
        {
          label: FontGlyph.glyphs['move'],
          shortcut: 'W',
          tooltip: () => 'Move selected node',
          selected: () => {
            return this._postGizmoRenderer!.mode === 'translation';
          },
          action: () => {
            // 检查是否正在处理摄像机移动
            const cameraController = this.controller.model.scene.mainCamera
              ?.controller as EditorCameraController;
            if (cameraController && cameraController.isRightMouseDown()) {
              return false; // 如果正在处理摄像机移动，不激活选择工具
            }
            this._postGizmoRenderer!.mode = 'translation';
            return true;
          }
        },
        {
          label: FontGlyph.glyphs['arrows-cw'],
          shortcut: 'E',
          tooltip: () => 'Rotate selected node',
          selected: () => {
            return this._postGizmoRenderer!.mode === 'rotation';
          },
          action: () => {
            // 检查是否正在处理摄像机移动
            const cameraController = this.controller.model.scene.mainCamera
              ?.controller as EditorCameraController;
            if (cameraController && cameraController.isRightMouseDown()) {
              return false; // 如果正在处理摄像机移动，不激活选择工具
            }
            this._postGizmoRenderer!.mode = 'rotation';
            return true;
          }
        },
        {
          label: FontGlyph.glyphs['resize-vertical'],
          shortcut: 'R',
          tooltip: () => 'Scale selected node',
          selected: () => {
            return this._postGizmoRenderer!.mode === 'scaling';
          },
          action: () => {
            // 检查是否正在处理摄像机移动
            const cameraController = this.controller.model.scene.mainCamera
              ?.controller as EditorCameraController;
            if (cameraController && cameraController.isRightMouseDown()) {
              return false; // 如果正在处理摄像机移动，不激活选择工具
            }
            this._postGizmoRenderer!.mode = 'scaling';
            return true;
          }
        },
        {
          label: FontGlyph.glyphs['th-thumb-empty'],
          visible: () => {
            return (
              this.controller.model.scene.mainCamera.isOrtho() &&
              !!this._sceneHierarchy!.selectedNode?.isSprite()
            );
          },
          selected: () => {
            return this._postGizmoRenderer!.mode === 'edit-rect';
          },
          action: () => {
            this._postGizmoRenderer!.mode = 'edit-rect';
            return true;
          }
        },
        {
          label: FontGlyph.glyphs['cancel'],
          shortcut: 'Delete',
          tooltip: () => 'Delete selected node',
          selected: () => {
            return (this._sceneHierarchy?.selectedNodes.size ?? 0) > 0;
          },
          action: () => {
            this.handleDeleteSelectedNodes();
            return true;
          }
        },
        {
          label: '-'
        },
        {
          label: '',
          tooltip: () =>
            this.isTransformSpaceForcedWorld()
              ? 'Transform space (multi-selection uses World): click to set preferred space'
              : 'Transform space for move/rotate/scale',
          visible: () => this.isTransformModeActive(),
          selected: () => this._preferredTransformSpace === 'local',
          render: () => ImGui.Button(this._preferredTransformSpace === 'local' ? 'Local' : 'World'),
          action: () => {
            this._preferredTransformSpace = this._preferredTransformSpace === 'local' ? 'world' : 'local';
            this.updateGizmoTransformSpace();
            return true;
          }
        },
        {
          label: '-',
          visible: () => this.isTransformModeActive()
        },
        {
          label: '',
          tooltip: () => 'Snap to grid when moving node (0 for no snap)',
          visible: () => {
            return this._postGizmoRenderer!.mode === 'translation';
          },
          selected: () => true,
          render: () => {
            const snapping = [this._postGizmoRenderer!.snapping] as [number];
            ImGui.SetNextItemWidth(50);
            if (ImGui.DragFloat('Snap', snapping, 0.1, 10, ImGui.InputTextFlags.EnterReturnsTrue)) {
              this._postGizmoRenderer!.snapping = Math.max(0, snapping[0]);
            }
            return false;
          }
        },
        {
          label: '-',
          visible: () => {
            return this._postGizmoRenderer!.mode === 'translation';
          }
        },
        {
          label: FontGlyph.glyphs['link'],
          shortcut: 'Ctrl+D',
          tooltip: () => 'Creates an instance of current node',
          selected: () => {
            return (this._sceneHierarchy?.selectedNodes.size ?? 0) > 0;
          },
          action: () => {
            this.handleCloneSelectedNodes();
            return true;
          }
        },
        {
          label: FontGlyph.glyphs['eye'],
          shortcut: 'F',
          tooltip: () => 'Focus on selected node',
          selected: () => {
            return !!this._sceneHierarchy!.selectedNode;
          },
          action: () => {
            const node = this._sceneHierarchy!.selectedNode;
            if (node) {
              this.lookAt(this.controller.model.scene.mainCamera!, node);
              return true;
            }
            return false;
          }
        },
        {
          label: FontGlyph.glyphs['pencil'],
          tooltip: () => 'Edit selected node',
          visible: () =>
            !!this._currentEditTool.get() ||
            (!this._currentEditTool.get() &&
              isObjectEditable(
                this.editor,
                this._sceneHierarchy!.selectedNode,
                this._editToolContext,
                this.createSceneContext()
              )),
          selected: () => {
            return !!this._currentEditTool.get();
          },
          action: () => {
            const selectedNode = this._sceneHierarchy!.selectedNode;
            if (selectedNode) {
              this.handleEditNode(selectedNode);
              return true;
            }
            return false;
          }
        },
        {
          label: '-'
        },
        {
          label: FontGlyph.glyphs['clone'],
          shortcut: 'Ctrl+C',
          tooltip: () => 'Copy',
          selected: () => {
            return (this._sceneHierarchy?.selectedNodes.size ?? 0) > 0;
          },
          action: () => {
            if ((this._sceneHierarchy?.selectedNodes.size ?? 0) > 0) {
              this.handleCopySelectedNodes();
              return true;
            }
            return false;
          }
        },
        {
          label: FontGlyph.glyphs['paste'],
          shortcut: 'Ctrl+V',
          tooltip: () => 'Paste',
          selected: () => {
            return this._clipBoardNodes.length > 0 || !!this._clipBoardData.get();
          },
          action: () => {
            if (this._clipBoardNodes.length > 0 || !!this._clipBoardData.get()) {
              this.handlePasteNode();
              return true;
            }
            return false;
          }
        },
        {
          label: '-'
        },
        {
          label: FontGlyph.glyphs['ccw'],
          shortcut: 'Ctrl+Z',
          selected: () => {
            return !!this._cmdManager.getUndoCommand();
          },
          tooltip: () => {
            const cmd = this._cmdManager.getUndoCommand();
            return cmd ? `Undo ${cmd.getDesc()}` : 'Undo';
          },
          action: () => {
            this._cmdManager.undo();
            return true;
          }
        },
        {
          label: FontGlyph.glyphs['cw'],
          shortcut: 'Ctrl+Y',
          id: 'REDO',
          selected: () => {
            return !!this._cmdManager.getRedoCommand();
          },
          tooltip: () => {
            const cmd = this._cmdManager.getRedoCommand();
            return cmd ? `Redo ${cmd.getDesc()}` : 'Redo';
          },
          action: () => {
            this._cmdManager.redo();
            return true;
          }
        },
        {
          label: '-'
        },
        {
          label: FontGlyph.glyphs['play'],
          id: 'PLAY',
          selected: () => true,
          tooltip: () => {
            return 'Play current project in new tab';
          },
          action: () => {
            this.play();
            return true;
          }
        },
        {
          label: FontGlyph.glyphs['eye'],
          id: 'PLAY_CURRENT_SCENE',
          selected: () => true,
          tooltip: () => {
            return 'Preview current scene in new tab';
          },
          action: () => {
            this.playCurrentScene();
            return true;
          }
        },
        {
          label: FontGlyph.glyphs['video'],
          id: 'RECORD_PIPELINES',
          selected: () => true,
          tooltip: () => {
            return 'Play current project in new tab, recording the pipelines it uses so builds compile them ahead of time';
          },
          action: () => {
            this.play(true);
            return true;
          }
        }
      ] as ToolBarItem[]
    ).concat(this.editor.plugins.getToolbarItems({ scene: this.createSceneContext() }));
  }
  private refreshPluginContributions() {
    if (this._activePluginContributionShortcuts) {
      this._menubar.unregisterShortcuts(this);
      this._toolbar.unregisterShortcuts(this);
    }
    this._menubar.options = this.createMenuOptions();
    this._toolbar.tools = this.createToolbarItems();
    if (this._activePluginContributionShortcuts) {
      this._menubar.registerShortcuts(this);
      this._toolbar.registerShortcuts(this);
      this.registerCoreShortcuts();
    }
    this._propGrid.refresh();
    if (this.controller.model.scene) {
      this.syncNodeProxyTree(this.controller.model.scene.rootNode);
    }
  }
  private registerCoreShortcuts() {
    this.registerShortcut('Ctrl+D', () => {
      return this.handleDuplicateShortcut();
    });
    this.registerShortcut('F2', () => {
      return this.handleAssetRenameShortcut();
    });
  }
  private unregisterCoreShortcuts() {
    this.unregisterShortcut('Ctrl+D');
    this.unregisterShortcut('F2');
  }
  private renderPluginDockPanels(location: 'left' | 'right') {
    const panels = this.editor.plugins.getPanels(location);
    for (const panel of panels) {
      if (panel.visible && !panel.visible()) {
        continue;
      }
      if (ImGui.BeginTabItem(`${panel.title}##${panel.id}`)) {
        panel.render();
        ImGui.EndTabItem();
      }
    }
  }

  public handleRefreshProperties() {
    this._propGrid.refresh();
    this._scriptPanel.notifyScriptStructureChanged();
  }

  public createEditorCommands(): EditorCommands {
    return {
      addChildNode: async <T extends SceneNode = SceneNode>(
        parent: SceneNode,
        ctor: { new (scene: Scene): T },
        position?: Vector3
      ) => {
        const node = await this._cmdManager.execute(new AddChildCommand(parent, ctor, position));
        if (!node) {
          console.error('Failed to add child node');
          return null;
        }
        eventBus.dispatchEvent('scene_changed');
        return node;
      },
      addShapeNode: async <T extends ShapePrimitiveType>(
        scene: Scene,
        type: T,
        position?: Vector3,
        parent?: SceneNode
      ) => {
        const node = await this._cmdManager.execute(
          new AddShapeCommand(scene, shapePrimitivePaths[type], position ?? new Vector3(), parent)
        );
        if (!node) {
          console.error(`Failed to add shape node: ${type}`);
          return null;
        }
        eventBus.dispatchEvent('scene_changed');
        return node;
      },
      instantiatePrefab: async (scene: Scene, prefabPath: string, position?: Vector3) => {
        const node = await this._cmdManager.execute(
          new AddPrefabCommand(scene, prefabPath, position ?? new Vector3())
        );
        if (!node) {
          console.error(`Failed to instantiate prefab '${prefabPath}'`);
          return null;
        }
        eventBus.dispatchEvent('scene_changed');
        return node;
      },
      deleteNode: async (node: SceneNode) => {
        const command = this.prepareDeleteNodeCommand(node);
        if (!command) {
          console.error('Cannot delete node');
          return;
        }
        await this._cmdManager.execute(command);
        eventBus.dispatchEvent('scene_changed');
      },
      reparentNode: async (node: SceneNode, newParent: SceneNode) => {
        await this._cmdManager.execute(new NodeReparentCommand(node, newParent));
        eventBus.dispatchEvent('scene_changed');
      },
      cloneNode: async (node: SceneNode) => {
        const cloned = await this._cmdManager.execute(new NodeCloneCommand(node));
        if (!cloned) {
          console.error('Failed to clone node');
          return null;
        }
        eventBus.dispatchEvent('scene_changed');
        return cloned;
      },
      executeCommand: <T>(command: unknown) => this._cmdManager.execute(command as Command<T>),
      executeUserCallback: <T>(execute: () => T | Promise<T>, undo: () => void | Promise<void>) =>
        this._cmdManager.execute(new CustomCommand(execute, undo)),
      selectNode: (node) => this._sceneHierarchy.selectNode(node),
      activateEditTool: (node) => {
        this._sceneHierarchy.selectNode(node);
        return this.handleEditNode(node, false);
      },
      deactivateEditTool: () => this.deactivateEditTool()
    };
  }

  public createEditorProxy(): EditorProxy {
    return {
      createProxy: (node) => this._proxy.createProxy(node),
      updateProxy: (proxy) => this._proxy.updateProxy(proxy),
      createLinePrimitive: (vertices: number[], indices: number[], bbox: BoundingBox) =>
        NodeProxy.createLinePrimitive(vertices, indices, bbox)
    };
  }

  /** The scene, selection and commands as plugins see them */
  public createSceneContext(): RuntimeEditorSceneContext {
    return {
      editor: this.editor,
      scene: this.controller.model.scene,
      selectedNodes: this.getSelectedSceneNodes(),
      activeNode: this._sceneHierarchy?.selectedNode ?? null,
      commands: this.createEditorCommands(),
      proxy: this.createEditorProxy(),
      commandManager: this._cmdManager,
      executeCommand: (command) => this._cmdManager.execute(command),
      notifySceneChanged: () => eventBus.dispatchEvent('scene_changed'),
      refreshProperties: () => this.handleRefreshProperties(),
      getCamera: () => this.controller.model.scene?.mainCamera ?? null,
      getViewportRect: () => this._editToolContext.getViewportRect()
    };
  }
  private renderContextMenuItems(items: readonly RuntimeEditorMenuItem[], ctx: RuntimeEditorMenuContext) {
    this.editor.plugins.renderMenuItems(items, ctx);
  }
  reset() {
    this.sceneFinialize();
    this._cmdManager.clear();
    this._propGrid.object = null;
    this._transformNode.dispose();
    this._oldTransform = null;
    this._workspaceDragging = false;
    this._nodeToBePlaced.dispose();
    this._postGizmoCaptured = false;
    this._showTextureViewer = false;
    this._showDeviceInfo = false;
    this._showProfiler = false;
    this._profileResult = null;
    this._profilePending = false;
    this._exposureAssistant.reset();
    RenderGraphExecutor.setDefaultProfilingOptions(false);
    this._animatedCamera = null;
    this._currentEditTool?.dispose();
    this.sceneSetup();
  }
  render() {
    const displaySize = ImGui.GetIO().DisplaySize;
    this._rightDockPanel.left = displaySize.x - this._rightDockPanel.width;
    this._rightDockPanel.top = this._menubar.height + this._toolbar.height;
    this._rightDockPanel.height =
      displaySize.y - this._menubar.height - this._toolbar.height - this._statusbar.height;
    this._assetView!.panel.top = displaySize.y - this._statusbar.height - this._assetView!.panel.height;
    this._assetView!.panel.width = Math.max(0, displaySize.x - this._rightDockPanel.width);
    this._leftDockPanel!.height =
      displaySize.y -
      this._menubar.height -
      this._toolbar.height -
      this._statusbar.height -
      this._assetView!.panel.height;

    this._menubar.render(this.controller.editor.currentProject?.name ?? '');

    if (
      this._leftDockPanel!.begin(
        '##SceneHierarchyPanel'
        //this._sceneHierarchy.draggingItem ? ImGui.WindowFlags.NoScrollbar : 0
      )
    ) {
      if (ImGui.BeginTabBar('##LeftDockPanels')) {
        if (ImGui.BeginTabItem('Scene Hierarchy##SceneHierarchyPanel')) {
          this._sceneHierarchy!.render(this.controller.editor.sceneChanged);
          ImGui.EndTabItem();
        }
        this.renderPluginDockPanels('left');
        ImGui.EndTabBar();
      }
    }
    this._leftDockPanel!.end();

    if (this._rightDockPanel.begin('##PropertyGridPanel')) {
      if (ImGui.BeginTabBar('##RightDockPanels')) {
        if (ImGui.BeginTabItem('Inspector##PropertyGridPanel')) {
          if (ImGui.BeginChild('##PropGridRegion', new ImGui.ImVec2(-1, 0), false)) {
            if (this._propGrid.scrollToTopRequested) {
              this._propGridScrollTopFrames = 3;
            }
            if (this._propGridScrollTopFrames > 0) {
              ImGui.SetScrollY(0);
            }
            this._propGrid.render();
            this.renderAddPhysicsButton();
            ImGui.Separator();
            this._scriptPanel.render();
            if (this._propGridScrollTopFrames > 0) {
              ImGui.SetScrollY(0);
              this._propGridScrollTopFrames--;
            }
          }
          ImGui.EndChild();
          ImGui.EndTabItem();
        }
        this.renderPluginDockPanels('right');
        ImGui.EndTabBar();
      }
    }
    this._rightDockPanel.end();

    this._toolbar.render();
    this._assetView!.render();

    const camera = this.controller.model.scene.mainCamera;

    const viewportWidth = displaySize.x - this._leftDockPanel!.width - this._rightDockPanel.width;
    const viewportHeight =
      displaySize.y -
      this._statusbar.height -
      this._menubar.height -
      this._toolbar.height -
      this._assetView!.panel.height;
    if (viewportWidth > 0 && viewportHeight > 0) {
      camera.screenViewport = [
        this._leftDockPanel!.width,
        this._statusbar.height + this._assetView!.panel.height,
        viewportWidth,
        viewportHeight
      ];
      camera.viewport = camera.screenViewport;
      camera.scissor = camera.screenViewport;
      // Whichever camera views the scene shows the editor's wireframe setting
      camera.wireframe = this._wireframe;
      camera.lodColoration = this._lodColoration;
      camera.shadowCacheView = this._shadowCacheView;
      if (this._previewWindowsOpen > 0) {
        // A preview window draws the scene meanwhile: drawing it here as well would
        // halve the GPU the preview gets, and it would not run as a build does
        const text = 'Viewport paused while a preview window is open';
        const size = ImGui.CalcTextSize(text);
        ImGui.GetBackgroundDrawList().AddText(
          new ImGui.ImVec2(
            this._leftDockPanel!.width + (viewportWidth - size.x) * 0.5,
            this._menubar.height + this._toolbar.height + (viewportHeight - size.y) * 0.5
          ),
          ImGui.GetColorU32(new ImGui.ImVec4(0.8, 0.8, 0.8, 1)),
          text
        );
      } else {
        this.renderViewportScene(camera);
      }

      if (this._renderDropZone) {
        this.renderDropZone(
          this._leftDockPanel!.width,
          this._menubar.height + this._toolbar.height,
          viewportWidth,
          viewportHeight
        );
      }
    }
    this.runFrameRenderHooks();
    this._statusbar.render();

    this._currentEditTool.get()?.render();

    if (this._showTextureViewer) {
      renderTextureViewer();
    }
    if (this._showDeviceInfo) {
      this.renderDeviceInfo();
    }
    if (this._showProfiler) {
      this.renderProfiler();
    }
    this._exposureAssistant.render();
  }
  play(recordPipelines = false) {
    ensureDependencies().then(async () => {
      if (!(await Dialog.ensureAssetsSaved())) {
        return;
      }
      this.controller.editor.getProjectSettings().then((settings) => {
        if (!settings!.startupScene && !settings!.startupScript) {
          DlgMessage.messageBox('Error', 'Please set startup scene or startup script in <Project Settings>');
        } else if (recordPipelines && ProjectService.VFS.readOnly) {
          DlgMessage.messageBox('Error', 'Pipelines cannot be recorded into a read-only project');
        } else if (recordPipelines) {
          // Recorded as this browser uses them, or standing in for another one
          void this.controller.editor.choosePipelineRecording().then((choice) => {
            if (choice) {
              this.openPreviewInNewTab(undefined, true, choice.profile);
            }
          });
        } else {
          this.openPreviewInNewTab();
        }
      });
    });
  }
  async playCurrentScene() {
    await ensureDependencies();
    if (!(await this.controller.ensureSceneSaved()) || !(await Dialog.ensureAssetsSaved())) {
      return;
    }
    const scenePath = this.controller.scenePath;
    if (!scenePath) {
      await DlgMessage.messageBox('Error', 'Please save current scene first.');
      return;
    }
    this.openPreviewInNewTab(scenePath);
  }
  private openPreviewInNewTab(
    sceneOverride?: string,
    recordPipelines = false,
    recordProfile: Nullable<DeviceProfile> = null
  ) {
    const projectId = this.controller.editor.currentProject.uuid!;
    const url = new URL(window.location.href);
    url.search = '';
    url.searchParams.append('project', projectId);
    if (sceneOverride) {
      url.searchParams.append('scene', sceneOverride);
    }
    if (recordPipelines) {
      url.searchParams.append('recordPSO', '');
      if (recordProfile) {
        url.searchParams.append(RECORD_PROFILE_PARAM, JSON.stringify(recordProfile));
      }
    }
    if (ProjectService.VFS instanceof HttpFS) {
      url.searchParams.append('remote', '');
    }
    if (LanguageSessions.language) {
      url.searchParams.append('language', LanguageSessions.language);
    }
    const a = document.createElement('a');
    a.href = url.href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.click();
  }
  /**
   * Has a function called once per frame after the viewport is drawn, while a preview window
   * pauses the viewport too, until it returns true: offscreen views of the scene render there
   */
  addFrameRenderHook(hook: () => boolean) {
    this._frameRenderHooks.push(hook);
  }
  private runFrameRenderHooks() {
    if (this._frameRenderHooks.length === 0) {
      return;
    }
    const hooks = this._frameRenderHooks;
    this._frameRenderHooks = [];
    for (const hook of hooks) {
      if (!hook()) {
        this._frameRenderHooks.push(hook);
      }
    }
  }
  /** Draws the scene in the viewport, with the SDF view and the selected camera's inset */
  private renderViewportScene(camera: Camera) {
    camera.render(this.controller.model.scene);
    if (this._sdfView) {
      // The view needs the field; the scene keeps it on until SDFEnabled is turned off.
      // The voxel views need the global illumination's voxel scene likewise
      const scene = this.controller.model.scene;
      scene.sdf.enabled = true;
      if (this._sdfView !== 'distance') {
        scene.gi.enabled = true;
      }
      renderSceneSDFView(scene, camera, this._sdfView, this._sdfViewExposure);
    }

    // Render selected camera
    const selectedNode = this._sceneHierarchy!.selectedNode;
    if (selectedNode instanceof PerspectiveCamera && selectedNode !== camera) {
      selectedNode.viewport = [camera.viewport![0] + 20, camera.viewport![1] + 20, 300, 200];
      selectedNode.scissor = selectedNode.viewport;
      selectedNode.aspect = selectedNode.viewport[2] / selectedNode.viewport[3];
      selectedNode.render(this.controller.model.scene);
    }
  }
  renderDropZone(x: number, y: number, w: number, h: number) {
    const color = new ImGui.ImVec4(0, 0, 0, 0);
    ImGui.PushStyleColor(ImGui.Col.WindowBg, color);
    ImGui.PushStyleVar(ImGui.StyleVar.WindowPadding, new ImGui.ImVec2(0, 0));
    ImGui.PushStyleVar(ImGui.StyleVar.WindowBorderSize, 0);
    ImGui.SetNextWindowPos(new ImGui.ImVec2(x, y));
    ImGui.SetNextWindowSize(new ImGui.ImVec2(w, h));
    ImGui.Begin(
      '##DropZone',
      null,
      ImGui.WindowFlags.NoTitleBar |
        ImGui.WindowFlags.NoBringToFrontOnFocus |
        ImGui.WindowFlags.NoCollapse |
        ImGui.WindowFlags.NoDecoration |
        ImGui.WindowFlags.NoScrollbar |
        ImGui.WindowFlags.NoScrollWithMouse |
        ImGui.WindowFlags.NoMove |
        ImGui.WindowFlags.NoResize
    );
    ImGui.PushStyleColor(ImGui.Col.Header, color);
    ImGui.PushStyleColor(ImGui.Col.HeaderActive, color);
    ImGui.PushStyleColor(ImGui.Col.HeaderHovered, color);
    ImGui.Selectable('##dropzone', false, ImGui.SelectableFlags.Disabled, ImGui.GetContentRegionAvail());
    if (ImGui.BeginDragDropTarget()) {
      const peekPayload = ImGui.AcceptDragDropPayload('ASSET', ImGui.DragDropFlags.AcceptBeforeDelivery);
      const payload = ImGui.AcceptDragDropPayload('ASSET');
      if (payload || peekPayload) {
        if (!this._workspaceDragging) {
          this._workspaceDragging = true;
          const data = (payload ? payload.Data : peekPayload!.Data) as { isDir: boolean; path: string }[];
          if (data.length === 1 && !data[0].isDir) {
            this.handleWorkspaceDragEnter('ASSET', data[0]);
          }
        }
        const mousePos = ImGui.GetMousePos();
        const pos = [mousePos.x, mousePos.y];
        if (this.posToViewport(pos, this.controller.model.scene.mainCamera!.viewport!)) {
          eventBus.dispatchEvent(
            payload ? 'workspace_drag_drop' : 'workspace_dragging',
            'ASSET',
            payload ? payload.Data : peekPayload!.Data,
            pos[0],
            pos[1]
          );
        }
      }
      ImGui.EndDragDropTarget();
    } else if (this._workspaceDragging) {
      this._workspaceDragging = false;
      this.handleWorkspaceDragLeave();
    }
    ImGui.PopStyleColor(3);
    ImGui.End();
    ImGui.PopStyleColor();
    ImGui.PopStyleVar(2);
  }
  handleEvent(ev: Event, type?: string): boolean {
    if (ev instanceof KeyboardEvent && Dialog.handleAssetEditorKey(ev)) {
      return true;
    }
    if (this.shortcut(ev)) {
      return true;
    }
    if (this._animatedCamera) {
      return true;
    }
    if (this.controller.model.scene.mainCamera!.handleEvent(ev, type)) {
      return true;
    }
    if (this._exposureAssistant.placing && ev instanceof KeyboardEvent && ev.key === 'Escape') {
      if (ev.type === 'keydown') {
        this._exposureAssistant.placing = false;
      }
      return true;
    }
    const placeNode = this._nodeToBePlaced.get();
    if (placeNode && ev instanceof KeyboardEvent && ev.type === 'keydown' && ev.key === 'Escape') {
      placeNode.parent = null;
      this._nodeToBePlaced.dispose();
    }
    if (ev instanceof PointerEvent) {
      const p = [ev.offsetX, ev.offsetY];
      const insideViewport = this.posToViewport(p, this.controller.model.scene.mainCamera!.viewport!);
      this._mousePosX = insideViewport ? p[0] : -1;
      this._mousePosY = insideViewport ? p[1] : -1;
      if (this._postGizmoCaptured) {
        this._postGizmoRenderer!.handlePointerEvent(ev.type, p[0], p[1], ev.button, this._pickResult!);
        return true;
      }
      if (!insideViewport) {
        return false;
      }
      if (this._exposureAssistant.placing && ev.button === 0) {
        // The grey ball goes where the click hits; the click selects nothing
        if (ev.type === 'pointerdown') {
          const camera = this.controller.model.scene.mainCamera!;
          let hit = this._pickResult?.intersectedPoint ?? null;
          if (!hit) {
            const ray = camera.constructRay(this._mousePosX, this._mousePosY);
            const t = -ray.origin.y / ray.direction.y;
            const d = Number.isFinite(t) && t > 0 ? t : 10;
            hit = new Vector3(
              ray.origin.x + ray.direction.x * d,
              ray.origin.y + ray.direction.y * d,
              ray.origin.z + ray.direction.z * d
            );
          }
          this._exposureAssistant.placeBall(hit);
        }
        return true;
      }
      if (placeNode) {
        if (ev.type === 'pointerdown') {
          if (ev.button === 0) {
            const pos = placeNode.position.clone();
            this._nodeToBePlaced.dispose();
            switch (this._typeToBePlaced) {
              case 'hair':
                this._cmdManager
                  .execute(
                    new AddHairCommand(this.controller.model.scene, this._assetToBeAdded!, pos, placeNode)
                  )
                  .then((node) => {
                    this._sceneHierarchy!.selectNode(node);
                    eventBus.dispatchEvent('scene_changed');
                  });
                break;
              case 'asset':
                this._cmdManager
                  .execute(
                    new AddAssetCommand(this.controller.model.scene, this._assetToBeAdded!, pos, placeNode)
                  )
                  .then((node) => {
                    this._sceneHierarchy!.selectNode(node);
                    eventBus.dispatchEvent('scene_changed');
                  });
                break;
              case 'mesh':
                this._cmdManager
                  .execute(
                    new AddMeshCommand(
                      this.controller.model.scene,
                      this._assetToBeAdded!,
                      pos,
                      placeNode instanceof Mesh ? placeNode : null
                    )
                  )
                  .then((node) => {
                    this._sceneHierarchy!.selectNode(node);
                    eventBus.dispatchEvent('scene_changed');
                  });
                break;
              case 'prefab':
                this._cmdManager
                  .execute(
                    new AddPrefabCommand(this.controller.model.scene, this._assetToBeAdded!, pos, placeNode)
                  )
                  .then((node) => {
                    this._sceneHierarchy!.selectNode(node);
                    eventBus.dispatchEvent('scene_changed');
                  });
                break;
              case 'shape':
                this._cmdManager
                  .execute(new AddShapeCommand(this.controller.model.scene, this._shapeToBeAdded!.cls, pos))
                  .then((mesh) => {
                    this._sceneHierarchy!.selectNode(mesh);
                    placeNode.parent = null;
                    eventBus.dispatchEvent('scene_changed');
                  });
                break;
              case 'node': {
                let parent: SceneNode = this.controller.model.scene.rootNode;
                let position: Vector3 | undefined = pos;
                if (this._ctorToBePlaced === RoadSpline || this._ctorToBePlaced === River) {
                  // A road or river lies on the terrain it is placed on, in the space of the terrain
                  let hit = this._pickResult?.target?.node ?? null;
                  while (hit && !hit.isClipmapTerrain()) {
                    hit = hit.parent;
                  }
                  if (hit) {
                    parent = hit;
                    position = undefined;
                  }
                }
                this._cmdManager
                  .execute(
                    new AddChildCommand(
                      parent,
                      this._ctorToBePlaced!,
                      position,
                      this._nameToBePlaced,
                      this._initToBePlaced
                    ).setDesc(this._descToBePlaced ?? 'Add node')
                  )
                  .then((node) => {
                    if (node instanceof DirectionalLight) {
                      node.sunLight = true;
                    }
                    this._sceneHierarchy!.selectNode(node);
                    placeNode.parent = null;
                    this._proxy!.createProxy(node!);
                    eventBus.dispatchEvent('scene_changed');
                  });
                break;
              }
            }
          }
        }
      }
      if (this._postGizmoRenderer!.handlePointerEvent(ev.type, p[0], p[1], ev.button, this._pickResult!)) {
        return true;
      }
      if (
        this._currentEditTool.get() ||
        !!placeNode?.parent ||
        (ev.button === 0 && ev.type === 'pointerdown')
      ) {
        const pickResult = this._pickResult;
        let node = pickResult?.target?.node ?? null;
        const hitPos = pickResult?.intersectedPoint ?? null;
        if (placeNode?.parent) {
          if (hitPos) {
            placeNode.position.set(hitPos);
          } else {
            const ray = this.controller.model.scene.mainCamera!.constructRay(
              this._mousePosX,
              this._mousePosY
            );
            let hitDistance = -ray.origin.y / ray.direction.y;
            if (Number.isNaN(hitDistance) || !Number.isFinite(hitDistance) || hitDistance < 0) {
              hitDistance = 10;
            }
            const x = ray.origin.x + ray.direction.x * hitDistance;
            const y = ray.origin.y + ray.direction.y * hitDistance;
            const z = ray.origin.z + ray.direction.z * hitDistance;
            placeNode.position.setXYZ(x, y, z);
          }
        }
        if (
          !placeNode &&
          !this._currentEditTool.get()?.handlePointerEvent(ev, node, hitPos!) &&
          ev.button === 0 &&
          ev.type === 'pointerdown'
        ) {
          node = this._proxy!.getProto(node!);
          this.applySceneViewSelection(node, ImGui.GetIO().KeyCtrl, ImGui.GetIO().KeyShift);
        }
      }
    }
    return true;
  }
  private applySceneViewSelection(node: Nullable<SceneNode>, ctrl: boolean, shift: boolean) {
    const targetNode = this.resolvePickedSelectionTarget(node);
    if (!ctrl && !shift) {
      this._sceneHierarchy!.selectNode(targetNode);
      return;
    }
    if (!targetNode) {
      return;
    }
    const currentSelection = new Set(this.getSelectedSceneNodes());
    if (ctrl) {
      if (currentSelection.has(targetNode)) {
        currentSelection.delete(targetNode);
      } else {
        currentSelection.add(targetNode);
      }
      const nextSelection = [...currentSelection];
      const activeNode =
        nextSelection.length > 0
          ? currentSelection.has(targetNode)
            ? targetNode
            : nextSelection[nextSelection.length - 1]
          : null;
      this._sceneHierarchy!.selectNodes(nextSelection, activeNode);
      return;
    }
    currentSelection.add(targetNode);
    this._sceneHierarchy!.selectNodes([...currentSelection], targetNode);
  }
  private getPickSelectionRoot(node: Nullable<SceneNode>): Nullable<SceneNode> {
    if (!node) {
      return null;
    }
    let assetNode = node;
    while (assetNode && !getEngine().resourceManager.getAssetId(assetNode)) {
      assetNode = assetNode.parent!;
    }
    const targetNode = assetNode ?? node;
    return targetNode.getPrefabNode() ?? targetNode;
  }
  private resolvePickedSelectionTarget(node: Nullable<SceneNode>): Nullable<SceneNode> {
    if (!node) {
      return null;
    }
    const rootNode = this.getPickSelectionRoot(node);
    const selectedNode = this._sceneHierarchy?.selectedNode ?? null;
    const selectedRootNode = this.getPickSelectionRoot(selectedNode);
    const isSameRootSubNodeSelection =
      !!selectedNode &&
      !!selectedRootNode &&
      selectedRootNode === rootNode &&
      selectedNode !== selectedRootNode;
    if (isSameRootSubNodeSelection && node !== rootNode) {
      return node;
    }
    return selectedNode === rootNode && node !== rootNode ? node : rootNode;
  }
  lookAt(camera: Camera, node: SceneNode) {
    if (camera === node) {
      return;
    }
    this.lookAtBounds(camera, calcHierarchyBoundingBoxWorld(node));
  }
  /** Flies the camera to frame several nodes at once, as focusing on one does */
  lookAtNodes(camera: Camera, nodes: SceneNode[]) {
    const nodeBounds = nodes
      .filter((node) => node !== camera)
      .map((node) => calcHierarchyBoundingBoxWorld(node));
    if (nodeBounds.length === 0) {
      return;
    }
    const aabb = new AABB();
    aabb.beginExtend();
    for (const bounds of nodeBounds) {
      aabb.extend(bounds.minPoint);
      aabb.extend(bounds.maxPoint);
    }
    this.lookAtBounds(camera, aabb);
  }
  /** Whether the camera is still flying to what was focused */
  get cameraAnimating() {
    return !!this._animatedCamera;
  }
  private lookAtBounds(camera: Camera, aabb: AABB) {
    const nodePos = aabb.center;
    const radius = aabb.diagonalLength * 0.5;
    const distance = Math.max(radius / camera.getTanHalfFovy(), camera.getNearPlane() + 1);
    const cameraZ = camera.worldMatrix.getRow(2).xyz();
    const worldPos = Vector3.add(nodePos, Vector3.scale(cameraZ, Math.min(100, distance * 2)));
    const localEye = camera.parent!.invWorldMatrix.transformPointAffine(worldPos);
    const localTarget = camera.parent!.invWorldMatrix.transformPointAffine(nodePos);
    //camera.controller.lookAt(localEye, localTarget, Vector3.axisPY());

    // 新增：更新视图中心到选中物体的中心
    const controller = camera.controller as EditorCameraController;
    if (controller && controller.setViewCenter) {
      controller.setViewCenter(nodePos);
    }

    this._animatedCamera = camera;
    camera.getWorldPosition(this._cameraAnimationEyeFrom);
    Vector3.sub(this._cameraAnimationEyeFrom, cameraZ, this._cameraAnimationTargetFrom);
    this._cameraAnimationEyeTo.set(localEye);
    this._cameraAnimationTargetTo.set(localTarget);
    this._cameraAnimationTime = 0;
  }
  private posToViewport(pos: number[], viewport: ArrayLike<number>): boolean {
    const cvs = getDevice().canvas;
    const vp = viewport;
    const vp_x = vp ? vp[0] : 0;
    const vp_y = vp ? cvs.clientHeight - vp[1] - vp[3] : 0;
    const vp_w = vp ? vp[2] : cvs.clientWidth;
    const vp_h = vp ? vp[3] : cvs.clientHeight;
    pos[0] -= vp_x;
    pos[1] -= vp_y;
    return pos[0] >= 0 && pos[0] < vp_w && pos[1] >= 0 && pos[1] < vp_h;
  }
  protected onActivate(): void {
    super.onActivate();
    this._assetView = new BottomView(
      ProjectService.VFS,
      0,
      ImGui.GetIO().DisplaySize.y - this._statusbar.height - 300,
      ImGui.GetIO().DisplaySize.x,
      300,
      this.editor
    );
    this._menubar.registerShortcuts(this);
    this._menubar.on('action', this.handleSceneAction, this);
    this._toolbar.registerShortcuts(this);
    this._activePluginContributionShortcuts = true;
    this.registerCoreShortcuts();
    this._toolbar.on('action', this.handleSceneAction, this);
    this.editor.plugins.on('pluginContributionsChanged', this.refreshPluginContributions, this);
    // Plugins may have been loaded before SceneView activation. Refresh once
    // after subscribing so their menus, tools and panels are visible on first open.
    this.refreshPluginContributions();
    eventBus.on('refresh_properties', this.handleRefreshProperties, this);
    this._assetView.renderer.on('selection_changed', this.handleAssetSelectionChanged, this);
    this._assetView.renderer.on('asset_picker_drop', this.handleAssetPickerDrop, this);
    this._assetView.renderer.on('scene_node_drop', this.handleSceneNodeDropToAssets, this);
    this._propGrid.on('object_property_changed', this.handleObjectPropertyChanged, this);
    this._propGrid.on('object_property_edit_finished', this.handleObjectPropertyEditFinished, this);
    this._propGrid.on('request_edit_aabb', this.editAABB, this);
    this._propGrid.on('end_edit_aabb', this.endEditAABB, this);
    this._propGrid.on('request_edit_curve1f', this.editCurve1f, this);
    this._propGrid.on('end_edit_curve1f', this.endEditCurve1f, this);
    this._propGrid.on('request_edit_gradient', this.editGradient, this);
    this._propGrid.on('end_edit_gradient', this.endEditGradient, this);
    this._propGrid.on('request_edit_track', this.editPropAnimation, this);
    this._propGrid.on('end_edit_track', this.endEditPropAnimation, this);
    eventBus.on('scene_add_asset', this.handleAddAsset, this);
    eventBus.on('workspace_drag_start', this.handleWorkspaceDragStart, this);
    eventBus.on('workspace_drag_end', this.handleWorkspaceDragEnd, this);
    eventBus.on('workspace_dragging', this.handleWorkspaceDragging, this);
    eventBus.on('workspace_drag_drop', this.handleWorkspaceDragDrop, this);
    eventBus.on('assets_deleting', this.handleAssetsDeleting, this);
    eventBus.on('edit_material', this.editMaterial, this);
    eventBus.on('edit_primitive', this.editPrimitive, this);
    eventBus.on('edit_material_function', this.editMaterialFunction, this);
    eventBus.on('edit_ui', this.editUI, this);
    eventBus.on('edit_image_atlas', this.editImageAtlas, this);
    eventBus.on('edit_sound_bank', this.editSoundBank, this);
    eventBus.on('edit_languages', this.editLanguages, this);
    this.reset();
    this._sceneHierarchy!.selectNode(this.controller.model.scene.rootNode);
  }
  protected onDeactivate(): void {
    super.onDeactivate();
    this._assetView?.renderer.off('selection_changed', this.handleAssetSelectionChanged, this);
    this._assetView?.renderer.off('asset_picker_drop', this.handleAssetPickerDrop, this);
    this._assetView?.renderer.off('scene_node_drop', this.handleSceneNodeDropToAssets, this);
    this._assetView?.dispose();
    this._assetView = null;
    this._menubar.unregisterShortcuts(this);
    this._menubar.off('action', this.handleSceneAction, this);
    this._toolbar.unregisterShortcuts(this);
    this.unregisterCoreShortcuts();
    this._activePluginContributionShortcuts = false;
    this._toolbar.off('action', this.handleSceneAction, this);
    this.editor.plugins.off('pluginContributionsChanged', this.refreshPluginContributions, this);
    eventBus.off('refresh_properties', this.handleRefreshProperties, this);
    this._propGrid.off('object_property_changed', this.handleObjectPropertyChanged, this);
    this._propGrid.off('object_property_edit_finished', this.handleObjectPropertyEditFinished, this);
    this._propGrid.off('request_edit_aabb', this.editAABB, this);
    this._propGrid.off('end_edit_aabb', this.endEditAABB, this);
    this._propGrid.off('request_edit_curve1f', this.editCurve1f, this);
    this._propGrid.off('end_edit_curve1f', this.endEditCurve1f, this);
    this._propGrid.off('request_edit_gradient', this.editGradient, this);
    this._propGrid.off('end_edit_gradient', this.endEditGradient, this);
    this._propGrid.off('request_edit_track', this.editPropAnimation, this);
    this._propGrid.off('end_edit_track', this.endEditPropAnimation, this);
    eventBus.off('scene_add_asset', this.handleAddAsset, this);
    eventBus.off('workspace_drag_start', this.handleWorkspaceDragStart, this);
    eventBus.off('workspace_drag_end', this.handleWorkspaceDragEnd, this);
    eventBus.off('workspace_dragging', this.handleWorkspaceDragging, this);
    eventBus.off('workspace_drag_drop', this.handleWorkspaceDragDrop, this);
    eventBus.off('assets_deleting', this.handleAssetsDeleting, this);
    eventBus.off('edit_material', this.editMaterial, this);
    eventBus.off('edit_material_function', this.editMaterialFunction, this);
    eventBus.off('edit_ui', this.editUI, this);
    eventBus.off('edit_image_atlas', this.editImageAtlas, this);
    eventBus.off('edit_sound_bank', this.editSoundBank, this);
    eventBus.off('edit_languages', this.editLanguages, this);
    eventBus.off('edit_primitive', this.editPrimitive, this);
    this.endEditAll();
    this.sceneFinialize();
  }
  private sceneSetup() {
    if (this.controller.model.scene) {
      this._proxy = new NodeProxy(this.controller.model.scene, this.editor.plugins);
      this._postGizmoRenderer = new PostGizmoRenderer(this.controller.model.scene.mainCamera!, null);
      this._postGizmoRenderer.mode = 'select';
      this._colliderGizmo = new ColliderGizmo(this._postGizmoRenderer, () => this._propGrid.refresh());
      this._navMeshGizmo = new NavMeshGizmo(this._postGizmoRenderer);
      NavMeshService.context = () => ({
        scene: this.controller.model.scene,
        scenePath: this.controller.scenePath,
        commands: this._cmdManager
      });
      NavMeshService.onStateChanged = (node) => {
        if (this._propGrid.object === node) {
          this._propGrid.refresh();
        }
      };
      this._soundEmitterGizmo = new SoundEmitterGizmo(this._postGizmoRenderer);
      this.updateGizmoTransformSpace();
      this._leftDockPanel = new DockPannel(
        0,
        this._menubar.height + this._toolbar.height,
        300,
        0,
        8,
        200,
        600,
        ResizeDirection.Right
      );
      this._sceneHierarchy = new SceneHierarchy(
        this.controller.model.scene,
        () => this.controller.openedSceneName,
        (node) => ({
          location: 'scene-hierarchy',
          scene: this.createSceneContext(),
          target: node
        }),
        (items, ctx) => this.renderContextMenuItems(items, ctx),
        (node) => this.getHierarchyNodeEditState(node)
      );
      this._sceneHierarchy.on('selection_changed', this.handleHierarchySelectionChanged, this);
      this._sceneHierarchy.on('node_selected', this.handleNodeSelected, this);
      this._sceneHierarchy.on('node_deselected', this.handleNodeDeselected, this);
      this._sceneHierarchy.on('node_request_delete', this.handleDeleteNode, this);
      this._sceneHierarchy.on('node_request_edit', this.handleHierarchyEditNode, this);
      this._sceneHierarchy.on('node_drag_drop', this.handleNodeDragDrop, this);
      this._sceneHierarchy.on('node_picker_drop', this.handleNodePickerDrop, this);
      this._sceneHierarchy.on('node_double_clicked', this.handleNodeDoubleClicked, this);
      this._sceneHierarchy.on('set_main_camera', this.handleSetMainCamera, this);
      this._sceneHierarchy.on('toggle_pipeline_warmup', this.handleTogglePipelineWarmup, this);
      this._sceneHierarchy.on('request_go_to_assets', this.handleGoToAssets, this);
      this._sceneHierarchy.on('request_add_child', this.handleAddChild, this);
      this._sceneHierarchy.on('request_physics_preset', this.handlePhysicsPreset, this);
      this._sceneHierarchy.on('request_remove_physics', this.handleRemovePhysics, this);
      this._sceneHierarchy.on('request_save_prefab', this.handleSavePrefab, this);
      this.controller.model.scene.rootNode.on('nodeattached', this.handleNodeAttached, this);
      this.controller.model.scene.rootNode.on('noderemoved', this.handleNodeRemoved, this);
      this.syncNodeProxyTree(this.controller.model.scene.rootNode);
      this._propGrid.clear();
      this._propGrid.object = this.controller.model.scene;
      this._scriptPanel.host = this.controller.model.scene;
      this.controller.model.scene.on('startrender', this.handleStartRender, this);
      this.controller.model.scene.on('endrender', this.handleEndRender, this);
      this._postGizmoRenderer.on('begin_translate', this.handleBeginTransformNode, this);
      this._postGizmoRenderer.on('begin_rotate', this.handleBeginTransformNode, this);
      this._postGizmoRenderer.on('begin_scale', this.handleBeginTransformNode, this);
      this._postGizmoRenderer.on('end_translate', this.handleEndTranslateNode, this);
      this._postGizmoRenderer.on('end_rotate', this.handleEndRotateNode, this);
      this._postGizmoRenderer.on('end_scale', this.handleEndScaleNode, this);
    }
  }
  private sceneFinialize() {
    this._leftDockPanel = null;
    this._multiTransformPivot = null;
    this._syncedPropertySessions.clear();
    this._propGrid.object = null;
    this._propGrid.clear();
    this._scriptPanel.clear();
    if (this._sceneHierarchy) {
      this._sceneHierarchy.off('selection_changed', this.handleHierarchySelectionChanged, this);
      this._sceneHierarchy.off('node_selected', this.handleNodeSelected, this);
      this._sceneHierarchy.off('node_deselected', this.handleNodeDeselected, this);
      this._sceneHierarchy.off('node_request_delete', this.handleDeleteNode, this);
      this._sceneHierarchy.off('node_request_edit', this.handleHierarchyEditNode, this);
      this._sceneHierarchy.off('node_drag_drop', this.handleNodeDragDrop, this);
      this._sceneHierarchy.off('node_picker_drop', this.handleNodePickerDrop, this);
      this._sceneHierarchy.off('node_double_clicked', this.handleNodeDoubleClicked, this);
      this._sceneHierarchy.off('set_main_camera', this.handleSetMainCamera, this);
      this._sceneHierarchy.off('toggle_pipeline_warmup', this.handleTogglePipelineWarmup, this);
      this._sceneHierarchy.off('request_go_to_assets', this.handleGoToAssets, this);
      this._sceneHierarchy.off('request_add_child', this.handleAddChild, this);
      this._sceneHierarchy.off('request_physics_preset', this.handlePhysicsPreset, this);
      this._sceneHierarchy.off('request_remove_physics', this.handleRemovePhysics, this);
      this._sceneHierarchy.off('request_save_prefab', this.handleSavePrefab, this);
      this._sceneHierarchy = null;
      this._hierarchyEditContext = null;
    }
    if (this.controller.model.scene) {
      this.controller.model.scene.rootNode.off('nodeattached', this.handleNodeAttached, this);
      this.controller.model.scene.rootNode.off('noderemoved', this.handleNodeRemoved, this);
      this.controller.model.scene.off('startrender', this.handleStartRender, this);
      this.controller.model.scene.off('endrender', this.handleEndRender, this);
    }
    if (this._postGizmoRenderer) {
      this._postGizmoRenderer.off('begin_translate', this.handleBeginTransformNode, this);
      this._postGizmoRenderer.off('begin_rotate', this.handleBeginTransformNode, this);
      this._postGizmoRenderer.off('begin_scale', this.handleBeginTransformNode, this);
      this._postGizmoRenderer.off('end_translate', this.handleEndTranslateNode, this);
      this._postGizmoRenderer.off('end_rotate', this.handleEndRotateNode, this);
      this._postGizmoRenderer.off('end_scale', this.handleEndScaleNode, this);
      this._colliderGizmo?.dispose();
      this._colliderGizmo = null;
      this._navMeshGizmo?.dispose();
      this._navMeshGizmo = null;
      NavMeshService.context = null;
      NavMeshService.onStateChanged = null;
      this._soundEmitterGizmo?.dispose();
      this._soundEmitterGizmo = null;
      this._postGizmoRenderer.dispose();
      this._postGizmoRenderer = null;
    }
    if (this._proxy) {
      this._proxy.dispose();
      this._proxy = null;
    }
    this._currentEditTool?.dispose();
    this.closeAllTrackEditors();
  }
  private renderDeviceInfo() {
    const device = getDevice();
    const gpuObjectList = device.getGPUObjects();
    if (ImGui.Begin('DeviceInfo')) {
      if (ImGui.BeginTable('DeviceProperties', 2)) {
        ImGui.TableNextRow();
        ImGui.TableNextColumn();
        ImGui.Text('Type');
        ImGui.TableNextColumn();
        ImGui.Text(device.type);
        ImGui.TableNextRow();
        ImGui.TableNextColumn();
        ImGui.Text('FPS');
        ImGui.TableNextColumn();
        ImGui.Text(device.frameInfo.FPS.toFixed(2));
        ImGui.TableNextRow();
        ImGui.TableNextColumn();
        ImGui.Text('Texture Count');
        ImGui.TableNextColumn();
        ImGui.Text(`${gpuObjectList.textures.length}`);
        ImGui.TableNextRow();
        ImGui.TableNextColumn();
        ImGui.Text('Buffer Count');
        ImGui.TableNextColumn();
        ImGui.Text(`${gpuObjectList.buffers.length}`);
        ImGui.TableNextRow();
        ImGui.TableNextColumn();
        ImGui.Text('BindGroup Count');
        ImGui.TableNextColumn();
        ImGui.Text(`${gpuObjectList.bindGroups.length}`);
        ImGui.TableNextRow();
        ImGui.TableNextColumn();
        ImGui.Text('Framebuffer Count');
        ImGui.TableNextColumn();
        ImGui.Text(`${gpuObjectList.framebuffers.length}`);
        ImGui.EndTable();
      }
      // Leak check: what was created since Mark and is still alive
      if (ImGui.Button('Mark')) {
        this._gpuObjectMark = new Set<number>();
        for (const list of Object.values(gpuObjectList) as { uid: number }[][]) {
          for (const obj of list) {
            this._gpuObjectMark.add(obj.uid);
          }
        }
        console.info('GPU objects marked');
      }
      ImGui.SameLine();
      if (ImGui.Button('Diff') && this._gpuObjectMark) {
        const groups = new Map<string, number>();
        for (const [kind, list] of Object.entries(gpuObjectList) as [string, any[]][]) {
          for (const obj of list) {
            if (this._gpuObjectMark.has(obj.uid)) {
              continue;
            }
            const desc =
              kind === 'textures'
                ? `${obj.width}x${obj.height} ${obj.format}`
                : kind === 'buffers'
                  ? `${obj.byteLength} bytes`
                  : '';
            const key = `${kind} ${obj.constructor?.name ?? ''} "${obj.name ?? ''}" ${desc}`;
            groups.set(key, (groups.get(key) ?? 0) + 1);
          }
        }
        const rows = [...groups.entries()].sort((a, b) => b[1] - a[1]);
        const NL = String.fromCharCode(10);
        console.info(
          'GPU objects created since Mark and alive:' + NL + rows.map(([k, n]) => `${n} x ${k}`).join(NL)
        );
      }
    }
    ImGui.End();
  }
  private renderProfiler() {
    if (ImGui.Begin('Profiler')) {
      const profile = this._profileResult;
      if (!profile) {
        ImGui.TextDisabled('Waiting for GPU timings…');
      } else {
        // External scopes ran before the graph, outside its duration
        let externalMs = 0;
        for (const scope of profile.passes) {
          if (scope.type === 'external') {
            externalMs += scope.durationMs;
          }
        }
        const totalMs = profile.graph.durationMs + externalMs;
        ImGui.Text(`Frame #${profile.frameId}`);
        ImGui.SameLine();
        this.renderProfileStatus(profile.status);
        ImGui.Text(
          `Total: ${totalMs.toFixed(3)} ms (graph ${profile.graph.durationMs.toFixed(3)} ms, outside graph ${externalMs.toFixed(3)} ms)`
        );
        ImGui.Separator();
        const tableFlags =
          ImGui.TableFlags.Resizable |
          ImGui.TableFlags.RowBg |
          ImGui.TableFlags.BordersOuter |
          ImGui.TableFlags.BordersInnerV;
        if (ImGui.BeginTable('ProfilerTable', 3, tableFlags)) {
          ImGui.TableSetupColumn('Scope', ImGui.TableColumnFlags.WidthStretch);
          ImGui.TableSetupColumn('Time (ms)', ImGui.TableColumnFlags.WidthFixed, 90);
          ImGui.TableSetupColumn('%', ImGui.TableColumnFlags.WidthFixed, 56);
          ImGui.TableHeadersRow();
          for (let i = 0; i < profile.passes.length; i++) {
            this.renderProfileRow(profile.passes[i], totalMs, `p${i}`);
          }
          ImGui.EndTable();
        }
      }
    }
    ImGui.End();
  }
  private renderProfileStatus(status: RGProfileResult['status']) {
    if (status === 'resolved') {
      ImGui.TextColored(new ImGui.ImVec4(0.5, 0.9, 0.5, 1), `[${status}]`);
    } else {
      ImGui.TextColored(new ImGui.ImVec4(0.9, 0.7, 0.3, 1), `[${status}]`);
    }
  }
  private renderProfileRow(node: RGProfileScopeResult, totalMs: number, id: string) {
    const pct = totalMs > 0 ? (node.durationMs / totalMs) * 100 : 0;
    const resolved = node.status === 'resolved';
    const hasChildren = node.children.length > 0;
    const name = resolved ? node.name : `${node.name} [${node.status}]`;
    ImGui.TableNextRow();
    ImGui.TableNextColumn();
    let open = false;
    if (hasChildren) {
      open = ImGui.TreeNodeEx(
        `${name}##${id}`,
        ImGui.TreeNodeFlags.DefaultOpen | ImGui.TreeNodeFlags.SpanFullWidth
      );
    } else {
      ImGui.TreeNodeEx(
        `${name}##${id}`,
        ImGui.TreeNodeFlags.Leaf | ImGui.TreeNodeFlags.NoTreePushOnOpen | ImGui.TreeNodeFlags.SpanFullWidth
      );
    }
    ImGui.TableNextColumn();
    ImGui.Text(node.durationMs.toFixed(3));
    ImGui.TableNextColumn();
    ImGui.Text(pct.toFixed(1));
    if (hasChildren && open) {
      for (let i = 0; i < node.children.length; i++) {
        this.renderProfileRow(node.children[i], totalMs, `${id}.${i}`);
      }
      ImGui.TreePop();
    }
  }
  private closeAllTrackEditors() {
    for (const a of this._editingProps) {
      for (const b of a[1]) {
        const dlgIndex = DialogRenderer.findModeless(b[1].id);
        if (dlgIndex >= 0) {
          const dlg = DialogRenderer.getModeless(dlgIndex);
          if (dlg) {
            dlg.close(false);
          }
        }
      }
    }
  }
  private handleObjectPropertyChanged(object: object, prop: PropertyAccessor) {
    const shouldRefreshScriptProps =
      (object instanceof Scene || object instanceof SceneNode) &&
      (prop.name === 'Script' ||
        prop.name === 'Scripts' ||
        prop.name === 'ScriptConfig' ||
        prop.name === 'ScriptConfigs');
    if (shouldRefreshScriptProps) {
      clearScriptPropertyAccessorCache();
      this._propGrid.refresh();
      this._scriptPanel.notifyScriptStructureChanged();
    }
    if (object instanceof SceneNode) {
      this._proxy!.updateProxy(object);
      this.syncPropertyToMultiSelection(object, prop);
    } else if (this.shouldRefreshSelectedColliderProxy(prop)) {
      const selectedNode = this._sceneHierarchy?.selectedNode;
      if (selectedNode) {
        this._proxy!.updateProxy(selectedNode);
      }
    }
    const info = this._editingProps.get(object)?.get(prop);
    if (info) {
      const value = { num: [0, 0, 0, 0], str: [], object: [], bool: [] };
      prop.get.call(object, value);
      const dlgIndex = DialogRenderer.findModeless(info.id);
      if (dlgIndex >= 0) {
        const dlg = DialogRenderer.getModeless(dlgIndex);
        if (dlg instanceof DlgEditColorTrack) {
          dlg.rampTextureCreator.setKeyframeValue(value.num);
        } else if (dlg instanceof DlgCurveEditor) {
          dlg.curveEditor.setKeyframeValue(value.num);
        }
      }
    }
    eventBus.dispatchEvent('scene_changed');
  }
  private async handleObjectPropertyEditFinished(
    object: Nullable<object>,
    prop: PropertyAccessor,
    oldValue: PropertySnapshot,
    newValue: PropertySnapshot
  ) {
    if (!object || !prop?.set) {
      return;
    }
    if (
      (object instanceof Scene || object instanceof SceneNode) &&
      (prop.name === 'Script' || prop.name === 'Scripts')
    ) {
      clearScriptPropertyAccessorCache();
      this._propGrid.refresh();
      this._scriptPanel.notifyScriptStructureChanged();
    }
    const source = object as object;
    const commands: PropertyEditCommand[] = [];
    if (!this.isSamePropertyValue(oldValue, newValue)) {
      commands.push(
        new PropertyEditCommand(
          source,
          prop,
          this.clonePropertyValue(oldValue),
          this.clonePropertyValue(newValue)
        )
      );
    }

    if (source instanceof SceneNode) {
      const sessionKey = this.getPropertySessionKey(source, prop);
      const syncedTargets = this._syncedPropertySessions.get(sessionKey);
      if (syncedTargets?.size) {
        for (const [target, record] of syncedTargets) {
          if (!this.isSamePropertyValue(record.oldValue, record.newValue)) {
            commands.push(
              new PropertyEditCommand(
                target,
                prop,
                this.clonePropertyValue(record.oldValue),
                this.clonePropertyValue(record.newValue),
                `Edit property ${prop.name} (multi)`
              )
            );
          }
        }
      }
      this._syncedPropertySessions.delete(sessionKey);
    }
    if (commands.length === 1) {
      await this._cmdManager.execute(commands[0]);
    } else if (commands.length > 1) {
      await this._cmdManager.execute(new CompositeCommand(`Edit property ${prop.name}`, commands));
    }
    eventBus.dispatchEvent('scene_changed');
  }
  private shouldRefreshSelectedColliderProxy(prop: PropertyAccessor) {
    const selectedNode = this._sceneHierarchy?.selectedNode;
    if (!selectedNode || !selectedNode.metaData || typeof selectedNode.metaData !== 'object') {
      return false;
    }
    const collider =
      (selectedNode.metaData as any).sceneCollider ?? (selectedNode.metaData as any).springCollider;
    if (!collider || typeof collider !== 'object') {
      return false;
    }
    const cls = getEngine().resourceManager.getClassByProperty(prop);
    if (!cls) {
      return false;
    }
    return (
      cls.name === 'JSONProp' ||
      cls.name === 'JSONString' ||
      cls.name === 'JSONNumber' ||
      cls.name === 'JSONBool' ||
      cls.name === 'JSONData' ||
      cls.name === 'JSONArray'
    );
  }
  /** Measures the view and helps set a manual exposure */
  get exposureAssistant() {
    return this._exposureAssistant;
  }
  update(dt: number) {
    this._exposureAssistant.update();
    const selectedNode = this._sceneHierarchy!.selectedNode;
    if (selectedNode?.isCamera() && selectedNode !== this.controller.model.scene.mainCamera) {
      this._proxy!.updateProxy(selectedNode);
    }
    this._proxy?.updateVolumes();
    this._postGizmoRenderer!.updateHitInfo(this._mousePosX, this._mousePosY);
    const placeNode = this._nodeToBePlaced.get();
    if (this._mousePosX >= 0 && this._mousePosY >= 0) {
      if (placeNode) {
        placeNode.parent = this.controller.model.scene.rootNode;
      }
      this.controller.model.scene
        .mainCamera!.pickAsync(this._mousePosX, this._mousePosY)
        .then((pickResult) => {
          this._pickResult = pickResult;
        });
    } else if (placeNode) {
      placeNode.parent = null;
    }
    if (this._animatedCamera) {
      this._cameraAnimationTime += dt;
      const t = Math.min(this._cameraAnimationTime / this._cameraAnimationDuration, 1);
      this._animatedCamera.controller?.lookAt(
        Vector3.combine(this._cameraAnimationEyeFrom, this._cameraAnimationEyeTo, 1 - t, t),
        Vector3.combine(this._cameraAnimationTargetFrom, this._cameraAnimationTargetTo, 1 - t, t),
        Vector3.axisPY()
      );
      if (this._cameraAnimationTime >= this._cameraAnimationDuration) {
        const controller = this._animatedCamera.controller as EditorCameraController;
        controller?.syncCameraDistanceToViewCenter?.();
        // The focus may have carried the camera far: settle the clouds at once rather than
        // letting them catch up over a couple of seconds
        this._animatedCamera.scene?.env.sky.notifyCameraCut();
        this._animatedCamera = null;
      }
    }
    if (!this._postGizmoCaptured && this._postGizmoRenderer?.node === this._multiTransformPivot) {
      this.updateMultiTransformPivot();
    }
    if (this._postGizmoCaptured) {
      const masterNode = this._transformNode.get();
      if (masterNode) {
        this.applyMultiTransformFromMaster(masterNode);
      }
    }
    if (this._currentEditTool.get()) {
      this._currentEditTool.get()!.update(dt);
    }
    this._colliderGizmo?.update(
      this._showColliders ? this.controller.model.scene : null,
      this.getSelectedSceneNodes(),
      this.controller.model.scene?.mainCamera ?? null
    );
    NavMeshService.update();
    this._navMeshGizmo?.update(this.getShownNavMeshVolumes());
    this._navMeshGizmo?.updateLinks(
      (this.controller.model.scene?.navLinks ?? []).filter((link) => !link.hidden)
    );
    this._soundEmitterGizmo?.update(
      this.controller.model.scene,
      this.getSelectedSceneNodes(),
      this.controller.model.scene?.mainCamera ?? null,
      this._proxy?.getSoundEmitterProxies()
    );
    // Sounds tried out in the editor are heard from the viewport camera
    const listener = getEngine().audio.listener;
    const viewCamera = this.controller.model.scene?.mainCamera ?? null;
    if (listener.target !== viewCamera) {
      listener.target = viewCamera;
    }
    const inspectedObj = this._propGrid.currentObject;
    if (inspectedObj instanceof JointDynamicsModifier) {
      this.selectSpringBone(inspectedObj);
      this.updateSpringBone(inspectedObj);
    } else {
      this.selectSpringBone(null);
    }
    if (this._showProfiler) {
      // Resolve GPU timings at most once per second: per-frame updates make the
      // numbers flicker and are unreadable. Cache the latest result for the window.
      const now = getDevice().frameInfo.elapsedOverall;
      if (!this._profilePending && now - this._profileLastSampleTime >= 1000) {
        this._profileLastSampleTime = now;
        this._profilePending = true;
        RenderGraphExecutor.resolveProfileResult()
          .then((profile) => {
            this._profilePending = false;
            if (profile) {
              this._profileResult = profile;
            }
          })
          .catch(() => {
            this._profilePending = false;
          });
      }
    } else if (this._profileResult) {
      this._profileResult = null;
    }
  }
  private updateSpringBone(obj: JointDynamicsModifier) {
    if (!obj) {
      return;
    }
    const system = obj.jointDynamicsSystem;
    const chainConfig = system.chainConfig;
    const vpMatrix = this.controller.model.scene.mainCamera.viewProjectionMatrix;
    for (let i = 0; i < chainConfig.chains.length; i++) {
      const chain = chainConfig.chains[i];
      const line: Vector4[] = this._springBoneGizmo.lines[i];
      for (let node = chain.end, i = 0; ; node = node.parent, i++) {
        vpMatrix.transformPoint(node.getWorldPosition(), line[i]);
        if (node === chain.start) {
          break;
        }
      }
    }
    const colliders = system.getColliderSnapshots();
    for (let i = 0; i < colliders.length; i++) {
      const shape = this._springBoneColliderGizmo.shapes[i];
      Matrix4x4.multiply(
        vpMatrix,
        colliders[i].transform?.worldMatrix ?? Matrix4x4.identity(),
        shape.mvpMatrix
      );
    }
  }
  private selectSpringBone(obj: JointDynamicsModifier) {
    if (obj !== this._springBone) {
      this._springBone = obj;
      if (this._springBoneGizmo) {
        this._postGizmoRenderer.removeLineGizmo(this._springBoneGizmo);
        this._springBoneGizmo = null;
      }
      if (this._springBoneColliderGizmo) {
        this._postGizmoRenderer.removeShapeGizmo(this._springBoneColliderGizmo);
        for (const shape of this._springBoneColliderGizmo.shapes) {
          shape.primitive.dispose();
        }
        this._springBoneColliderGizmo = null;
      }
      if (obj) {
        const system = obj.jointDynamicsSystem;
        const chainConfig = system.chainConfig;
        this._springBoneGizmo = {
          lines: chainConfig.chains.map((chain) => {
            const line: Vector4[] = [];
            for (let node = chain.end, i = 0; ; node = node.parent, i++) {
              line[i] = new Vector4();
              if (node === chain.start) {
                break;
              }
            }
            return line;
          }),
          width: 2,
          color: new Vector4(1, 1, 0, 1)
        };
        this._postGizmoRenderer.addLineGizmo(this._springBoneGizmo);

        const colliders = system.getColliderSnapshots();
        if (colliders.length > 0) {
          this._springBoneColliderGizmo = {
            shapes: colliders.map((collider) => {
              let primitive: Primitive;
              if (collider.r.height === 0) {
                primitive = new SphereShape({ radius: collider.r.radius });
              } else {
                primitive = new CapsuleShape({ radius: collider.r.radius, height: collider.r.height });
              }
              return {
                primitive,
                mvpMatrix: Matrix4x4.identity(),
                enabled: collider.enabled
              };
            }),
            color: new Vector4(1, 0, 0, 1)
          };
          this._postGizmoRenderer.addShapeGizmo(this._springBoneColliderGizmo);
        }
      }
    }
  }
  /**
   * Edits a curve property in place, assigning it again on every change so its owner sees it
   * (a particle emitter bakes its curves when assigned). OK records one undo step back to a copy
   * of the curve as it was; the dialog puts the curve back on cancel.
   */
  private editCurve1f(curve: Interpolator, name: string, object: object, prop: PropertyAccessor) {
    if (this._editingCurves.has(curve)) {
      ImGui.SetWindowFocus(this._editingCurves.get(curve)!);
      return;
    }
    const id = `Edit curve: ${name}##EditCurve${this._trackId++}`;
    this._editingCurves.set(curve, id);
    const before = curve.clone();
    const assign = (value: object) => prop.set?.call(object, { num: [], bool: [], str: [], object: [value] });
    Dialog.editCurve(id, curve, undefined, undefined, undefined, () => assign(curve)).then((edited) => {
      this._editingCurves.delete(curve);
      if (edited) {
        void this.handleObjectPropertyEditFinished(
          object,
          prop,
          { num: [], bool: [], str: [], object: [before] },
          { num: [], bool: [], str: [], object: [curve] }
        );
      }
    });
  }
  private endEditCurve1f(curve: Interpolator) {
    const id = this._editingCurves.get(curve);
    if (id) {
      DialogRenderer.close(id, false);
      this._editingCurves.delete(curve);
    }
  }
  /**
   * Edits a particle color gradient in place, as {@link SceneView.editCurve1f} does a curve: an RGB
   * curve and an alpha curve over the normalized age
   */
  private editGradient(gradient: ParticleGradient, name: string, object: object, prop: PropertyAccessor) {
    if (this._editingCurves.has(gradient)) {
      ImGui.SetWindowFocus(this._editingCurves.get(gradient)!);
      return;
    }
    const id = `Edit gradient: ${name}##EditGradient${this._trackId++}`;
    this._editingCurves.set(gradient, id);
    const before = new ParticleGradient(gradient.rgb?.clone() ?? null, gradient.alpha?.clone() ?? null);
    const assign = (value: object) => prop.set?.call(object, { num: [], bool: [], str: [], object: [value] });
    // The dialog edits a linear RGB curve and an alpha curve
    if (!gradient.rgb || gradient.rgb.target !== 'vec3' || gradient.rgb.mode === 'cubicspline') {
      gradient.rgb = toRGBCurve(gradient.rgb);
    }
    if (!gradient.alpha) {
      // An RGBA curve keeps the alpha in its fourth channel
      gradient.alpha = alphaOfCurve(before.rgb);
    }
    if (!gradient.alpha || gradient.alpha.mode === 'cubicspline') {
      gradient.alpha = new Interpolator(
        'linear',
        'number',
        new Float32Array([0, 1]),
        new Float32Array([1, 1])
      );
    }
    assign(gradient);
    Dialog.editColorTrack(id, true, gradient.rgb, gradient.alpha, null, 600, 400, () =>
      assign(gradient)
    ).then((edited) => {
      this._editingCurves.delete(gradient);
      if (edited) {
        void this.handleObjectPropertyEditFinished(
          object,
          prop,
          { num: [], bool: [], str: [], object: [before] },
          { num: [], bool: [], str: [], object: [gradient] }
        );
      }
    });
  }
  private endEditGradient(gradient: ParticleGradient) {
    const id = this._editingCurves.get(gradient);
    if (id) {
      DialogRenderer.close(id, false);
      this._editingCurves.delete(gradient);
    }
  }
  private editPropAnimation(track: PropertyTrack, target: object) {
    let map = this._editingProps.get(target);
    if (!map) {
      map = new Map();
      this._editingProps.set(target, map);
    }
    const prop = track.getProp();
    let id = map.get(prop);
    if (!id) {
      const label =
        prop.type === 'rgb' || prop.type === 'rgba'
          ? `Edit animation track - ${getEngine().resourceManager.getPropertyName(prop)}`
          : `Edit animation track - ${getEngine().resourceManager.getPropertyName(prop)}`;
      const value = { num: [0, 0, 0, 0], str: [], object: [], bool: [] };
      prop.get.call(target, value);
      id = { id: `${label}##EditTrack${this._trackId++}`, value: value.num };
      map.set(prop, id);
    }
    if (prop.type === 'rgb' || prop.type === 'rgba') {
      Dialog.editColorTrack(
        id.id,
        prop.type === 'rgba',
        track.interpolator!,
        track.interpolatorAlpha!,
        (value) => {
          prop.set!.call(target, { num: value, str: [], bool: [], object: [] });
        },
        600,
        500
      ).then((result) => {
        this.endEditPropAnimation(track, target, result);
      });
    } else {
      Dialog.editCurve(
        id.id,
        track.interpolator!,
        (value) => {
          prop.set!.call(target, { num: value, str: [], object: [], bool: [] });
        },
        600,
        500
      ).then((result) => {
        this.endEditPropAnimation(track, target, result);
      });
    }
  }
  private endEditPropAnimation(track: PropertyTrack, target: object, edited: boolean) {
    const prop = track.getProp();
    const map = this._editingProps.get(target);
    ASSERT(!!map, 'No editing track map found for target');
    const id = map.get(prop);
    if (id) {
      DialogRenderer.close(id.id, edited);
      prop.set!.call(target, { num: id.value, str: [], object: [], bool: [] });
      map.delete(prop);
      if (map.size === 0) {
        this._editingProps.delete(target);
      }
    }
    if (edited) {
      eventBus.dispatchEvent('scene_changed');
    }
  }
  private editAABB(aabb: AABB) {
    this._postGizmoRenderer!.editAABB(aabb);
  }
  private endEditAABB(aabb: AABB) {
    this._postGizmoRenderer!.endEditAABB(aabb);
  }
  private endEditAll() {
    this._postGizmoRenderer!.endEditAABB();
    DialogRenderer.forceCloseAll();
    this._editingProps.clear();
    this._editingCurves.clear();
    this._editingCurves.clear();
  }
  private handleCopySelectedNodes() {
    const selectedNodes = this.getTopLevelSelection(this.getSelectedSceneNodes()).filter(
      (node) => node !== this.controller.model.scene.rootNode
    );
    if (selectedNodes.length === 0) {
      this._clipBoardData.dispose();
      this._clipBoardNodes = [];
      return;
    }
    this._clipBoardData.set(selectedNodes[0]);
    this._clipBoardNodes = selectedNodes;
  }
  private async handlePasteNode() {
    const clipNodes = this._clipBoardNodes.length
      ? this._clipBoardNodes
      : this._clipBoardData.get()
        ? [this._clipBoardData.get()!]
        : [];
    if (clipNodes.length === 0) {
      return;
    }
    const commands: NodeCloneCommand[] = [];
    for (const node of clipNodes) {
      if (!node || node === this.controller.model.scene.rootNode) {
        continue;
      }
      let hasTerrain = false;
      node.iterate((child) => {
        if (child.isClipmapTerrain()) {
          hasTerrain = true;
          return true;
        }
        return false;
      });
      if (hasTerrain) {
        DlgMessage.messageBox('Error', 'Cloning terrain node is not allowed');
        continue;
      }
      commands.push(new NodeCloneCommand(node));
    }
    if (commands.length === 0) {
      return;
    }
    const result =
      commands.length === 1
        ? [await this._cmdManager.execute(commands[0])]
        : ((await this._cmdManager.execute(new CompositeCommand('Paste nodes', commands))) as SceneNode[]);
    const clonedNodes: SceneNode[] = [];
    let lastCloned: Nullable<SceneNode> = null;
    for (let i = 0; i < result.length; i++) {
      const sceneNode = result[i];
      if (!sceneNode) {
        continue;
      }
      sceneNode.position.x += 1;
      clonedNodes.push(sceneNode);
      lastCloned = sceneNode;
    }
    if (clonedNodes.length > 0) {
      this._sceneHierarchy!.selectNodes(clonedNodes, lastCloned);
      eventBus.dispatchEvent('scene_changed');
    }
  }
  private handleEditNode(node: SceneNode, toggle = true) {
    if (!node) {
      return false;
    }
    const currentTool = this._currentEditTool.get();
    if (!currentTool) {
      const tool = createEditTool(this.editor, node, this._editToolContext, this.createSceneContext());
      this._currentEditTool.set(tool);
      if (tool) {
        this.editor.plugins.dispatchEvent('editToolActivated', tool, node);
      }
      return !!tool;
    }
    const currentTarget = currentTool.getTarget();
    const sameTarget =
      currentTarget === node || (currentTarget instanceof SceneNode && currentTarget.isParentOf(node));
    if (sameTarget) {
      if (!toggle) {
        return true;
      }
      this.deactivateEditTool();
    } else {
      this.deactivateEditTool();
      const tool = createEditTool(this.editor, node, this._editToolContext, this.createSceneContext());
      this._currentEditTool.set(tool);
      if (tool) {
        this.editor.plugins.dispatchEvent('editToolActivated', tool, node);
      }
      return !!tool;
    }
    return false;
  }
  private deactivateEditTool() {
    const currentTool = this._currentEditTool.get();
    if (!currentTool) {
      return false;
    }
    const currentTarget = currentTool.getTarget();
    this.editor.plugins.dispatchEvent('editToolDeactivated', currentTool, currentTarget);
    this._currentEditTool.dispose();
    return true;
  }
  private getHierarchyNodeEditState(node: SceneNode): SceneHierarchyEditState {
    if (this._currentEditTool.get()?.getTarget() === node) {
      return 'editing';
    }
    // Asked once per visible row; the scene context is costly to build, so share one per frame
    const frame = ImGui.GetFrameCount();
    if (!this._hierarchyEditContext || this._hierarchyEditContextFrame !== frame) {
      this._hierarchyEditContext = this.createSceneContext();
      this._hierarchyEditContextFrame = frame;
    }
    return isObjectEditable(this.editor, node, this._editToolContext, this._hierarchyEditContext)
      ? 'editable'
      : 'unsupported';
  }
  /** The edit button of a scene hierarchy row: edits that node, or stops if it is being edited */
  private handleHierarchyEditNode(node: SceneNode) {
    if (this._currentEditTool.get()?.getTarget() === node) {
      this.deactivateEditTool();
      return;
    }
    // Select it first so the inspector and gizmo follow; that also ends an edit of an unrelated node
    if (this._sceneHierarchy && this._sceneHierarchy.selectedNode !== node) {
      this._sceneHierarchy.selectNode(node);
    }
    // An edit of its ancestor (a river while a course of it is clicked) is switched over too
    this.deactivateEditTool();
    this.handleEditNode(node);
  }
  public getSelectedSceneNodes() {
    return this._sceneHierarchy ? [...this._sceneHierarchy.selectedNodes] : [];
  }
  /** Selects nodes in the hierarchy as clicking them does; the last one becomes the active node */
  public selectSceneNodes(nodes: SceneNode[]) {
    if (!this._sceneHierarchy) {
      return;
    }
    if (nodes.length === 0) {
      this._sceneHierarchy.selectNode(null);
    } else {
      this._sceneHierarchy.selectNodes(nodes, nodes[nodes.length - 1]);
    }
  }
  private getTransformSelectionNodes(source?: SceneNode) {
    const selected = this.getTopLevelSelection(this.getSelectedSceneNodes()).filter(
      (node) =>
        node !== this.controller.model.scene.rootNode &&
        node !== this.controller.model.scene.mainCamera &&
        (!source || node !== source)
    );
    return selected;
  }
  private getTopLevelSelection(nodes: SceneNode[]) {
    return nodes.filter((node) => !nodes.some((other) => other !== node && other.isParentOf(node)));
  }
  private getHierarchyDragSelection(src: SceneNode, dst: SceneNode) {
    const selectedNodes = this.getTopLevelSelection(this.getSelectedSceneNodes()).filter(
      (node) => node && node !== this.controller.model.scene.rootNode
    );
    const dragNodes = selectedNodes.includes(src) ? selectedNodes : [src];
    if (dragNodes.some((node) => node === dst || node.isParentOf(dst))) {
      return [];
    }
    return dragNodes.filter((node) => node.parent !== dst);
  }
  private ensureMultiTransformPivot() {
    if (!this._multiTransformPivot) {
      this._multiTransformPivot = new SceneNode(this.controller.model.scene);
      this._multiTransformPivot.name = '__multi_transform_pivot__';
      this._multiTransformPivot.sealed = true;
      this._multiTransformPivot.gpuPickable = false;
      this._multiTransformPivot.parent = null;
    }
    return this._multiTransformPivot;
  }
  private updateMultiTransformPivot() {
    const nodes = this.getTransformSelectionNodes();
    if (nodes.length <= 1) {
      return null;
    }
    const pivot = this.ensureMultiTransformPivot();
    const center = new Vector3();
    for (const node of nodes) {
      center.addBy(node.getWorldPosition());
    }
    center.scaleBy(1 / nodes.length);
    pivot.position.set(center);
    pivot.rotation.identity();
    pivot.scale.setXYZ(1, 1, 1);
    return pivot;
  }
  private buildTRS(node: SceneNode): TRS {
    return {
      position: new Vector3(node.position),
      rotation: new Quaternion(node.rotation),
      scale: new Vector3(node.scale)
    };
  }
  private clonePropertyValue(value: {
    num: number[];
    str: string[];
    bool: boolean[];
    object: object[];
  }): PropertySnapshot {
    return {
      num: [...(value.num ?? [])],
      str: [...(value.str ?? [])],
      bool: [...(value.bool ?? [])],
      object: [...(value.object ?? [])]
    };
  }
  private isSamePropertyValue(a: PropertySnapshot, b: PropertySnapshot) {
    if (a.num.length !== b.num.length || a.str.length !== b.str.length || a.bool.length !== b.bool.length) {
      return false;
    }
    for (let i = 0; i < a.num.length; i++) {
      if (a.num[i] !== b.num[i]) {
        return false;
      }
    }
    for (let i = 0; i < a.str.length; i++) {
      if (a.str[i] !== b.str[i]) {
        return false;
      }
    }
    for (let i = 0; i < a.bool.length; i++) {
      if (a.bool[i] !== b.bool[i]) {
        return false;
      }
    }
    if (a.object.length !== b.object.length) {
      return false;
    }
    for (let i = 0; i < a.object.length; i++) {
      if (a.object[i] !== b.object[i]) {
        return false;
      }
    }
    return true;
  }
  private getPropertySessionKey(object: SceneNode, prop: PropertyAccessor) {
    const propName = getEngine().resourceManager.getPropertyName(prop) ?? prop.name;
    return `${object.runtimeId}:${propName}`;
  }
  private syncPropertyToMultiSelection(object: object, prop: PropertyAccessor) {
    if (this._suspendMultiPropertySync || !(object instanceof SceneNode) || !prop?.set) {
      return;
    }
    // Physics data, cloth components and nav agents belong to one node each; copying
    // them would hand one instance to several nodes. Add Physics adds one per node.
    if (prop.name === 'Physics' || prop.name === 'GPUClothComponents' || prop.name === 'NavAgent') {
      return;
    }
    if (this._propGrid.object !== object) {
      return;
    }
    const selectedNodes = this.getSelectedSceneNodes().filter(
      (node) =>
        node !== object && node !== this.controller.model.scene.rootNode && node !== this._multiTransformPivot
    );
    if (selectedNodes.length === 0) {
      return;
    }
    const value = { num: [0, 0, 0, 0], str: [] as string[], object: [] as any[], bool: [false] };
    prop.get.call(object, value);
    const newValue = this.clonePropertyValue(value);
    const resourceManager = getEngine().resourceManager;
    const propPath = resourceManager.getPropertyName(prop);
    const pathProp = propPath ? resourceManager.getPropertyByName(propPath) : null;
    const sessionKey = this.getPropertySessionKey(object, prop);
    let session = this._syncedPropertySessions.get(sessionKey);
    if (!session) {
      session = new Map();
      this._syncedPropertySessions.set(sessionKey, session);
    }
    this._suspendMultiPropertySync = true;
    try {
      for (const target of selectedNodes) {
        const targetProp = prop.isValid?.call(target) === false ? pathProp : prop;
        if (!targetProp || !targetProp.set) {
          continue;
        }
        if (targetProp.isValid && !targetProp.isValid.call(target)) {
          continue;
        }
        let record = session.get(target);
        if (!record) {
          const oldValue = {
            num: [0, 0, 0, 0],
            str: [''],
            bool: [false],
            object: []
          } as PropertySnapshot;
          targetProp.get.call(target, oldValue);
          record = {
            oldValue: this.clonePropertyValue(oldValue),
            newValue: this.clonePropertyValue(oldValue)
          };
          session.set(target, record);
        }
        record.newValue = this.clonePropertyValue(newValue);
        targetProp.set.call(target, this.clonePropertyValue(newValue));
        this._proxy?.updateProxy(target);
      }
    } finally {
      this._suspendMultiPropertySync = false;
    }
  }
  private applyWorldMatrixToNode(node: SceneNode, worldMatrix: Matrix4x4) {
    const localMatrix = node.parent
      ? Matrix4x4.invertAffine(node.parent.worldMatrix).multiplyRight(worldMatrix)
      : new Matrix4x4(worldMatrix);
    localMatrix.decompose(node.scale, node.rotation, node.position);
  }
  private applyMultiTransformFromMaster(master: SceneNode) {
    if (!this._multiTransformMasterStartWorld || this._multiTransformItems.length === 0) {
      return;
    }
    const masterCurrentWorld = new Matrix4x4(master.worldMatrix);
    const invMasterStart = Matrix4x4.invertAffine(this._multiTransformMasterStartWorld);
    const deltaWorld = masterCurrentWorld.multiplyRight(invMasterStart);
    for (const item of this._multiTransformItems) {
      const targetWorld = new Matrix4x4(deltaWorld).multiplyRight(item.startWorld);
      this.applyWorldMatrixToNode(item.node, targetWorld);
    }
  }
  private async handleCloneSelectedNodes() {
    const selectedNodes = this.getTopLevelSelection(this.getSelectedSceneNodes()).filter(
      (node) => node !== this.controller.model.scene.rootNode
    );
    if (selectedNodes.length === 0) {
      return;
    }
    const commands: NodeCloneCommand[] = [];
    for (const node of selectedNodes) {
      let hasTerrain = false;
      node.iterate((child) => {
        if (child.isClipmapTerrain()) {
          hasTerrain = true;
          return true;
        }
        return false;
      });
      if (hasTerrain) {
        DlgMessage.messageBox('Error', 'Cloning terrain node is not allowed');
        continue;
      }
      commands.push(new NodeCloneCommand(node));
    }
    if (commands.length === 0) {
      return;
    }
    const result =
      commands.length === 1
        ? [await this._cmdManager.execute(commands[0])]
        : ((await this._cmdManager.execute(new CompositeCommand('Clone nodes', commands))) as SceneNode[]);
    const clonedNodes: SceneNode[] = [];
    let lastCloned: Nullable<SceneNode> = null;
    for (const sceneNode of result) {
      if (!sceneNode) {
        continue;
      }
      sceneNode.position.x += 1;
      clonedNodes.push(sceneNode);
      lastCloned = sceneNode;
    }
    if (clonedNodes.length > 0) {
      this._sceneHierarchy!.selectNodes(clonedNodes, lastCloned);
      eventBus.dispatchEvent('scene_changed');
    }
  }
  private async handleDeleteSelectedNodes() {
    const selectedNodes = this.getTopLevelSelection(this.getSelectedSceneNodes());
    if (selectedNodes.length === 0) {
      return;
    }
    const commands: NodeDeleteCommand[] = [];
    const preparedNodes: SceneNode[] = [];
    for (const node of selectedNodes) {
      if (node?.parent) {
        const command = this.prepareDeleteNodeCommand(node);
        if (command) {
          commands.push(command);
          preparedNodes.push(node);
        }
      }
    }
    if (commands.length === 0) {
      return;
    }
    if (commands.length === 1) {
      await this._cmdManager.execute(commands[0]);
    } else {
      await this._cmdManager.execute(new BatchNodeDeleteCommand(preparedNodes));
    }
    eventBus.dispatchEvent('scene_changed');
  }
  private async handleDeleteNode(node: SceneNode) {
    const command = this.prepareDeleteNodeCommand(node);
    if (!command) {
      return;
    }
    await this._cmdManager.execute(command);
    eventBus.dispatchEvent('scene_changed');
  }
  private prepareDeleteNodeCommand(node: SceneNode): Nullable<NodeDeleteCommand> {
    if (!node) {
      return null;
    }
    const { command, err } = this.createDeleteNodeCommand(node);
    if (!command) {
      Dialog.messageBox('Zephyr3d editor', err);
    }
    return command;
  }
  /**
   * The command that deletes a node, as the Delete command builds it: the edit tool, selection and
   * property grid let go of the node first. Reports why a node cannot be deleted rather than
   * showing it.
   */
  public createDeleteNodeCommand(node: SceneNode): { command: Nullable<NodeDeleteCommand>; err: string } {
    if (!node.parent) {
      return { command: null, err: 'Cannot delete the root node' };
    }
    if (node.isParentOf(this.controller.model.scene.mainCamera)) {
      return {
        command: null,
        err:
          node === this.controller.model.scene.mainCamera
            ? 'Cannot delete main camera'
            : 'Cannot delete a node holding the main camera'
      };
    }
    const editTarget = this._currentEditTool.get()?.getTarget();
    if (editTarget instanceof SceneNode && editTarget.isParentOf(node)) {
      this.editor.plugins.dispatchEvent('editToolDeactivated', this._currentEditTool.get()!, editTarget);
      this._currentEditTool.dispose();
    }
    const selectedNodes = this.getSelectedSceneNodes();
    if (selectedNodes.some((selected) => node.isParentOf(selected))) {
      this._sceneHierarchy!.selectNode(null);
    }
    if (this._propGrid.object instanceof SceneNode && node.isParentOf(this._propGrid.object)) {
      this._propGrid.object = this.controller.model.scene;
    }
    if (node.isParentOf(this._postGizmoRenderer!.node)) {
      this._postGizmoRenderer!.node = null;
    }
    return { command: new NodeDeleteCommand(node), err: '' };
  }
  private handleWorkspaceDragEnter(_type: string, payload: { isDir: boolean; path: string }) {
    const mimeType = getEngine().VFS.guessMIMEType(payload.path);
    if (mimeType === mimeTypeOf('.zmsh')) {
      this.handleAddMesh(payload.path);
    } else if (
      mimeType === 'model/gltf-binary' ||
      mimeType === 'model/gltf+json' ||
      mimeType === 'model/fbx' ||
      mimeType === 'model/obj'
    ) {
      this.handleAddAsset(payload.path);
    } else if (mimeType === mimeTypeOf('.zprefab')) {
      this.handleAddPrefab(payload.path);
    } else if (mimeType === mimeTypeOf('.zhair')) {
      this.handleAddHair(payload.path);
    }
  }
  private handleWorkspaceDragLeave() {}
  private handleWorkspaceDragStart(_type: string, _payload: unknown) {
    this._renderDropZone = true;
  }
  private handleWorkspaceDragging(_type: string, _payload: unknown, x: number, y: number) {
    this._mousePosX = x;
    this._mousePosY = y;
    const placeNode = this._nodeToBePlaced?.get();
    if (placeNode) {
      const pickResult = this._pickResult;
      const p = [x, y];
      const hitPos = pickResult?.intersectedPoint ?? null;
      if (placeNode?.parent) {
        if (hitPos) {
          placeNode.position.set(hitPos);
        } else {
          const ray = this.controller.model.scene.mainCamera!.constructRay(p[0], p[1]);
          let hitDistance = -ray.origin.y / ray.direction.y;
          if (Number.isNaN(hitDistance) || !Number.isFinite(hitDistance) || hitDistance < 0) {
            hitDistance = 10;
          }
          const x = ray.origin.x + ray.direction.x * hitDistance;
          const y = ray.origin.y + ray.direction.y * hitDistance;
          const z = ray.origin.z + ray.direction.z * hitDistance;
          placeNode.position.setXYZ(x, y, z);
        }
      }
    }
  }
  private handleWorkspaceDragDrop() {
    this._renderDropZone = false;
    const placeNode = this._nodeToBePlaced?.get();
    if (placeNode) {
      const pos = placeNode.position.clone();
      placeNode.parent = null;
      this._nodeToBePlaced.dispose();
      const command =
        this._typeToBePlaced === 'hair'
          ? new AddHairCommand(this.controller.model.scene, this._assetToBeAdded!, pos, placeNode)
          : this._typeToBePlaced === 'mesh'
            ? new AddMeshCommand(
                this.controller.model.scene,
                this._assetToBeAdded!,
                pos,
                placeNode instanceof Mesh ? placeNode : null
              )
            : this._typeToBePlaced === 'asset'
              ? new AddAssetCommand(this.controller.model.scene, this._assetToBeAdded!, pos, placeNode)
              : new AddPrefabCommand(this.controller.model.scene, this._assetToBeAdded!, pos, placeNode);
      this._cmdManager.execute(command).then((node) => {
        this._sceneHierarchy!.selectNode(node);
        eventBus.dispatchEvent('scene_changed');
      });
    }
  }
  private editMaterial(label: string, name: string, type: GenericConstructor<MeshMaterial>, path: string) {
    Dialog.editMaterial(label, name, type, path, 800, 600).catch((err) => {
      void DlgMessage.messageBox('Error', `Open material failed: ${err}`);
    });
  }
  private editMaterialFunction(path: string) {
    Dialog.editMaterialFunction(path, path, 800, 600);
  }
  private editUI(path: string) {
    Dialog.editUI(path).catch((err) => {
      void DlgMessage.messageBox('Error', `Open user interface failed: ${err}`);
    });
  }
  private editImageAtlas(path: string) {
    Dialog.editImageAtlas(path).catch((err) => {
      void DlgMessage.messageBox('Error', `Open image atlas failed: ${err}`);
    });
  }
  private editSoundBank(path: string) {
    Dialog.editSoundBank(path).catch((err) => {
      void DlgMessage.messageBox('Error', `Open sound bank failed: ${err}`);
    });
  }
  private editLanguages(path?: string, key?: string) {
    Dialog.editLanguages(path, key).catch((err) => {
      void DlgMessage.messageBox('Error', `Open languages failed: ${err}`);
    });
  }
  private editPrimitive(label: string, path: string) {
    Dialog.editShape(label, path, 800, 600);
  }
  private handleWorkspaceDragEnd() {
    if (!this._workspaceDragging) {
      this._renderDropZone = false;
      const node = this._nodeToBePlaced?.get();
      if (node) {
        node.parent = null;
        this._nodeToBePlaced.dispose();
      }
    }
  }
  private handleNodeSelected(_node: SceneNode) {}
  private resolveNodeAssetPath(node: SceneNode): Nullable<string> {
    if (node === this.controller.model.scene.rootNode) {
      const scenePath = this.controller.scenePath;
      return scenePath && scenePath.startsWith('/') ? ProjectService.VFS.normalizePath(scenePath) : null;
    }

    const prefabNode = node.getPrefabNode();
    if (prefabNode?.prefabId?.startsWith('/')) {
      return ProjectService.VFS.normalizePath(prefabNode.prefabId);
    }

    let assetNode: Nullable<SceneNode> = node;
    while (assetNode) {
      const assetId = getEngine().resourceManager.getAssetId(assetNode);
      if (typeof assetId === 'string' && assetId.startsWith('/')) {
        return ProjectService.VFS.normalizePath(assetId);
      }
      assetNode = assetNode.parent;
    }

    let ctor: any = node.constructor;
    const resourceManager = getEngine().resourceManager;
    while (ctor) {
      const cls = resourceManager.getClassByConstructor(ctor);
      if (cls) {
        const props = resourceManager.getPropertiesByClass(cls) ?? [];
        for (const prop of props) {
          if (!prop.options?.mimeTypes?.length) {
            continue;
          }
          if (prop.isValid && !prop.isValid.call(node)) {
            continue;
          }
          const value = { num: [0, 0, 0, 0], str: [''], bool: [false], object: [] };
          prop.get.call(node, value);
          const path = value.str[0];
          if (typeof path === 'string' && path.startsWith('/')) {
            return ProjectService.VFS.normalizePath(path);
          }
        }
      }
      ctor = cls ? cls.parent : Object.getPrototypeOf(ctor);
    }
    return null;
  }
  private handleGoToAssets(node: SceneNode) {
    const path = this.resolveNodeAssetPath(node);
    if (path) {
      eventBus.dispatchEvent('reveal_asset', path);
    }
  }
  private handleHierarchySelectionChanged(_selectedNodes: SceneNode[], activeNode: Nullable<SceneNode>) {
    this._lastDuplicateTarget = 'scene';
    this._syncedPropertySessions.clear();
    this.editor.plugins.dispatchEvent('selectionChanged', _selectedNodes, activeNode);
    const outlineNodes = this.getSelectedSceneNodes().filter(
      (node) =>
        node !== this.controller.model.scene.rootNode && node !== this.controller.model.scene.mainCamera
    );
    this._postGizmoRenderer!.selectedNodes = outlineNodes;
    const editTarget = this._currentEditTool.get()?.getTarget();
    if (
      this._currentEditTool.get() &&
      (!(editTarget instanceof SceneNode) ||
        !activeNode ||
        (editTarget !== activeNode && !editTarget.isParentOf(activeNode)))
    ) {
      this.editor.plugins.dispatchEvent('editToolDeactivated', this._currentEditTool.get()!, editTarget);
      this._currentEditTool.dispose();
    }
    if (!activeNode) {
      this._postGizmoRenderer!.node = null;
      this.updateGizmoTransformSpace();
      this._propGrid.object = this.controller.model.scene;
      this._scriptPanel.host = this.controller.model.scene;
      return;
    }
    const pivot = this.updateMultiTransformPivot();
    this._postGizmoRenderer!.node =
      pivot ??
      (activeNode === activeNode.scene!.rootNode || activeNode === this.controller.model.scene.mainCamera
        ? null
        : activeNode);
    this.updateGizmoTransformSpace();
    this._propGrid.object = activeNode === activeNode.scene!.rootNode ? activeNode.scene : activeNode;
    this._scriptPanel.host = activeNode === activeNode.scene!.rootNode ? activeNode.scene : activeNode;
  }
  private isTransformModeActive() {
    const mode = this._postGizmoRenderer?.mode;
    return mode === 'translation' || mode === 'rotation' || mode === 'scaling';
  }
  private isTransformSpaceForcedWorld() {
    return !!this._postGizmoRenderer && this._postGizmoRenderer.node === this._multiTransformPivot;
  }
  private updateGizmoTransformSpace() {
    if (!this._postGizmoRenderer) {
      return;
    }
    this._postGizmoRenderer.transformSpace = this.isTransformSpaceForcedWorld()
      ? 'world'
      : this._preferredTransformSpace;
  }
  private handleNodeDeselected(_node: SceneNode) {}
  private handleAssetSelectionChanged() {
    this._lastDuplicateTarget = 'asset';
  }
  private handleAssetsDeleting(paths: string[]) {
    const scene = this.controller.model.scene;
    if (!scene || !paths?.length) {
      return;
    }
    const normalizedPaths = paths.map((path) => ProjectService.VFS.normalizePath(path)).filter(Boolean);
    if (normalizedPaths.length === 0) {
      return;
    }
    const matchedNodes: SceneNode[] = [];
    scene.rootNode.iterateBottomToTop((node) => {
      if (node === scene.rootNode) {
        return false;
      }
      const prefabNode = node.getPrefabNode();
      const prefabPath = prefabNode?.prefabId?.startsWith('/') ? currentAssetPath(prefabNode.prefabId) : '';
      const assetId = getEngine().resourceManager.getAssetId(node);
      const assetPath =
        typeof assetId === 'string' && assetId.startsWith('/')
          ? ProjectService.VFS.normalizePath(assetId)
          : '';
      const matched = normalizedPaths.some(
        (path) =>
          prefabPath === path ||
          assetPath === path ||
          (ProjectService.VFS.isParentOf(path, prefabPath) && prefabPath !== path) ||
          (ProjectService.VFS.isParentOf(path, assetPath) && assetPath !== path)
      );
      if (matched) {
        matchedNodes.push(node);
      }
      return false;
    });
    const removedNodes = matchedNodes.filter(
      (node) => !matchedNodes.some((other) => other !== node && other.isParentOf(node))
    );
    if (removedNodes.length > 0) {
      for (const node of removedNodes) {
        node.remove();
      }
      this._sceneHierarchy?.refreshStructure();
      if (
        this._propGrid.object instanceof SceneNode &&
        removedNodes.some((node) => node.isParentOf(this._propGrid.object))
      ) {
        this._propGrid.object = scene;
      }
      if (removedNodes.some((node) => node.isParentOf(this._postGizmoRenderer?.node))) {
        this._postGizmoRenderer!.node = null;
      }
      const selectedNodes = this.getSelectedSceneNodes();
      if (removedNodes.some((node) => selectedNodes.some((selected) => node.isParentOf(selected)))) {
        this._sceneHierarchy?.selectNode(null);
      }
      eventBus.dispatchEvent('scene_changed');
    }
  }
  private handleDuplicateShortcut(): boolean {
    if (Dialog.duplicateFocusedBlueprintSelection()) {
      return true;
    }
    const selectedNodes = this.getSelectedSceneNodes();
    const assetRenderer = this._assetView?.renderer;
    if (this._lastDuplicateTarget === 'asset' && assetRenderer) {
      assetRenderer.duplicateSelectedItems().catch((err) => {
        DlgMessage.messageBox('Error', `Duplicate asset failed: ${err}`);
      });
      return true;
    }
    if (selectedNodes.length > 0) {
      this.handleCloneSelectedNodes().catch((err) => {
        DlgMessage.messageBox('Error', `Duplicate asset failed: ${err}`);
      });
      return true;
    }
    if (assetRenderer) {
      assetRenderer.duplicateSelectedItems().catch((err) => {
        DlgMessage.messageBox('Error', `Duplicate asset failed: ${err}`);
      });
      return true;
    }
    return false;
  }
  private handleAssetRenameShortcut(): boolean {
    if (ImGui.GetIO().WantTextInput) {
      return false;
    }
    const assetRenderer = this._assetView?.renderer;
    if (!assetRenderer || assetRenderer.selectedItems.size !== 1) {
      return false;
    }
    assetRenderer.renameSelectedItem();
    return true;
  }
  private handleNodeDragDrop(src: SceneNode, dst: SceneNode) {
    const dragNodes = this.getHierarchyDragSelection(src, dst);
    if (dragNodes.length === 0) {
      return;
    }
    const commands = dragNodes.map((node) => new NodeReparentCommand(node, dst));
    const activeNode = dragNodes.includes(src) ? src : dragNodes[dragNodes.length - 1];
    const onDone = () => {
      this._sceneHierarchy?.selectNodes(dragNodes, activeNode);
      eventBus.dispatchEvent('scene_changed');
    };
    if (commands.length === 1) {
      this._cmdManager.execute(commands[0]).then(onDone);
    } else {
      this._cmdManager.execute(new CompositeCommand('Reparent objects', commands)).then(onDone);
    }
  }
  private handleNodePickerDrop(payload: SceneHierarchyNodePickerPayload, dst: SceneNode) {
    if (!payload?.prop?.set || !payload.object) {
      return;
    }
    const value = {
      num: [0, 0, 0, 0],
      str: [dst?.persistentId ?? ''],
      bool: [false],
      object: []
    };
    Promise.resolve(payload.prop.set.call(payload.object, value)).then(() => {
      this._propGrid.refresh();
      this.handleObjectPropertyChanged(payload.object, payload.prop);
    });
  }
  private handleAssetPickerDrop(payload: VFSRendererAssetPickerPayload, path: string) {
    if (!payload?.prop?.set || !payload.object || !path) {
      return;
    }
    const value = {
      num: [0, 0, 0, 0],
      str: [path],
      bool: [false],
      object: []
    };
    Promise.resolve(payload.prop.set.call(payload.object, value)).then(() => {
      this._propGrid.refresh();
      this.handleObjectPropertyChanged(payload.object, payload.prop);
    });
  }
  private handleSceneNodeDropToAssets(payload: VFSRendererSceneNodeDropPayload, targetDir: string) {
    const node = payload?.node ?? null;
    if (!node || !targetDir) {
      return;
    }
    const rawName = (node.name || 'Prefab').trim() || 'Prefab';
    const sanitizedName = PathUtils.sanitizeFilename(rawName);
    if (!sanitizedName) {
      DlgMessage.messageBox('Error', 'Invalid prefab name');
      return;
    }
    void this.savePrefabNodeToDirectory(node, targetDir, sanitizedName, false);
  }
  private handleNodeDoubleClicked(node: SceneNode) {
    this.lookAt(this.controller.model.scene.mainCamera!, node);
  }
  private async handleAddShape(shapeCls: string) {
    const placeNode = this._nodeToBePlaced.get();
    if (placeNode) {
      placeNode.remove();
      this._nodeToBePlaced.dispose();
      this._typeToBePlaced = 'none';
    }
    const shape = await getEngine().resourceManager.fetchPrimitive(shapeCls);
    const material = await getEngine().resourceManager.fetchMaterial<MeshMaterial>(
      '/assets/@builtins/materials/pbr_metallic_roughness.zmtl'
    );
    const mesh = new Mesh(this.controller.model.scene, shape!, material!);
    mesh.gpuPickable = false;
    ensureNodeDefaultName(mesh, getDefaultShapeNodeName(shapeCls));
    this._nodeToBePlaced.set(mesh);
    this._shapeToBeAdded = {
      cls: shapeCls
    };
    this._typeToBePlaced = 'shape';
    this._ctorToBePlaced = null;
  }
  private async handleAddMesh(meshPath: string) {
    const placeNode = this._nodeToBePlaced.get();
    if (placeNode) {
      placeNode.remove();
      this._nodeToBePlaced.dispose();
      this._typeToBePlaced = 'none';
    }
    this._assetPlacementLoadingCount++;
    try {
      const [primitive, material] = await Promise.all([
        getEngine().resourceManager.fetchPrimitive(meshPath),
        getEngine().resourceManager.fetchMaterial<MeshMaterial>(BUILTIN_LAMBERT_MATERIAL_PATH)
      ]);
      if (!primitive) {
        throw new Error(`Primitive not found: ${meshPath}`);
      }
      if (!material) {
        throw new Error(`Material not found: ${BUILTIN_LAMBERT_MATERIAL_PATH}`);
      }
      const mesh = new Mesh(this.controller.model.scene, primitive, material);
      mesh.parent = null;
      mesh.gpuPickable = false;
      ensureNodeDefaultName(mesh, getDefaultNodeNameFromAssetPath(meshPath));
      this._nodeToBePlaced.set(mesh);
      this._assetToBeAdded = meshPath;
      this._typeToBePlaced = 'mesh';
      this._ctorToBePlaced = null;
    } catch (err) {
      Dialog.messageBox('Error', `${err}`);
    } finally {
      this._assetPlacementLoadingCount = Math.max(0, this._assetPlacementLoadingCount - 1);
    }
  }
  private handleAddNode<T extends SceneNode>(
    ctor: { new (scene: Scene): T },
    desc: string,
    name = '',
    init: Nullable<(node: T) => void> = null
  ) {
    const placeNode = this._nodeToBePlaced.get();
    if (placeNode) {
      placeNode.remove();
      this._nodeToBePlaced.dispose();
      this._typeToBePlaced = 'none';
    }
    const node = new ctor(this.controller.model.scene);
    init?.(node);
    node.parent = null;
    node.gpuPickable = false;
    ensureNodeDefaultName(node, name || getDefaultNodeNameFromCtor(ctor));
    this._proxy!.createProxy(node);
    this._nodeToBePlaced.set(node);
    this._typeToBePlaced = 'node';
    this._ctorToBePlaced = ctor;
    this._descToBePlaced = desc;
    this._nameToBePlaced = name;
    this._initToBePlaced = init as Nullable<(node: SceneNode) => void>;
  }
  private handleAddPrefab(prefab: string) {
    const placeNode = this._nodeToBePlaced.get();
    if (placeNode) {
      placeNode.remove();
      this._nodeToBePlaced.dispose();
      this._typeToBePlaced = 'none';
    }
    this._assetPlacementLoadingCount++;
    getEngine()
      .resourceManager.instantiatePrefab(this.controller.model.scene.rootNode, prefab)
      .then((node) => {
        node!.parent = null;
        ensureNodeDefaultName(node, getDefaultNodeNameFromAssetPath(prefab));
        node!.iterate((node) => {
          node.gpuPickable = false;
        });
        this._nodeToBePlaced.set(node);
        this._assetToBeAdded = prefab;
        this._typeToBePlaced = 'prefab';
        this._ctorToBePlaced = null;
      })
      .finally(() => {
        this._assetPlacementLoadingCount = Math.max(0, this._assetPlacementLoadingCount - 1);
      });
  }
  private handleAddAsset(asset: string) {
    const placeNode = this._nodeToBePlaced.get();
    if (placeNode) {
      placeNode.remove();
      this._nodeToBePlaced.dispose();
      this._typeToBePlaced = 'none';
    }
    this._assetPlacementLoadingCount++;
    getEngine()
      .resourceManager.fetchModel(asset, this.controller.model.scene)
      .then((node) => {
        node.parent = null;
        ensureNodeDefaultName(node, getDefaultNodeNameFromAssetPath(asset));
        node.iterate((node) => {
          node.gpuPickable = false;
        });
        this._nodeToBePlaced.set(node);
        this._assetToBeAdded = asset;
        this._typeToBePlaced = 'asset';
        this._ctorToBePlaced = null;
      })
      .catch((err) => {
        Dialog.messageBox('Error', `${err}`);
      })
      .finally(() => {
        this._assetPlacementLoadingCount = Math.max(0, this._assetPlacementLoadingCount - 1);
      });
  }
  /**
   * Loads a `.zhair` groom as the node being positioned by the drag.
   *
   * @remarks
   * Decoding can be slow - a production groom is millions of control points -
   * so the node created here is handed to the command when the drop commits
   * rather than being loaded a second time.
   */
  private handleAddHair(asset: string) {
    const placeNode = this._nodeToBePlaced.get();
    if (placeNode) {
      placeNode.remove();
      this._nodeToBePlaced.dispose();
      this._typeToBePlaced = 'none';
    }
    this._assetPlacementLoadingCount++;
    createHairNodeFromAsset(this.controller.model.scene, asset)
      .then((node) => {
        node.parent = null;
        ensureNodeDefaultName(node, getDefaultNodeNameFromAssetPath(asset));
        node.iterate((n) => {
          n.gpuPickable = false;
        });
        this._nodeToBePlaced.set(node);
        this._assetToBeAdded = asset;
        this._typeToBePlaced = 'hair';
        this._ctorToBePlaced = null;
      })
      .catch((err) => {
        Dialog.messageBox('Error', `${err}`);
      })
      .finally(() => {
        this._assetPlacementLoadingCount = Math.max(0, this._assetPlacementLoadingCount - 1);
      });
  }
  private handleAddChild(parent: SceneNode, ctor: { new (scene: Scene): SceneNode }) {
    this._cmdManager.execute(new AddChildCommand(parent, ctor)).then((node) => {
      this._sceneHierarchy!.selectNode(node);
      eventBus.dispatchEvent('scene_changed');
    });
  }
  /** Why colliders on a node cannot be built, from the collider outlines. */
  private getColliderErrorAccessors(object: unknown): PropertyAccessor[] {
    if (!(object instanceof SceneNode) || !this._colliderGizmo) {
      return [];
    }
    const gizmo = this._colliderGizmo;
    const errors = () => {
      const physics = object.physics;
      if (!physics) {
        return [];
      }
      const targets = [...physics.colliders, ...(physics.character ? [physics.character] : [])];
      return targets.map((target) => gizmo.getError(target)).filter((error) => !!error);
    };
    if (errors().length === 0) {
      return [];
    }
    return [
      {
        name: 'ColliderError',
        description: 'The collider cannot be built and will not collide; fix its shape settings or geometry',
        type: 'string',
        readonly: true,
        isPersistent() {
          return false;
        },
        get(value: PropertyValue) {
          value.str[0] = errors().join('; ');
        }
      }
    ];
  }
  /** "Edit Collision Layers..." for a scene with physics settings. */
  private getCollisionLayerAccessors(object: unknown): PropertyAccessor[] {
    if (!(object instanceof Scene)) {
      return this.getColliderErrorAccessors(object);
    }
    const scene = object;
    return [
      {
        name: 'CollisionLayers',
        description: 'Names the collision layers and picks which of them collide with each other',
        type: 'command',
        isPersistent() {
          return false;
        },
        isHidden() {
          return !scene.physicsSettings;
        },
        get(value: PropertyValue) {
          value.str[0] = 'Edit Collision Layers...';
        },
        command: () => {
          void this.editCollisionLayers(scene);
          return false;
        }
      }
    ];
  }
  /** All of them, or without the menu item those selected and the one a path is tried on */
  private getShownNavMeshVolumes(): readonly NavMeshVolume[] {
    const volumes = this.controller.model.scene?.navMeshVolumes ?? [];
    if (this._showNavMeshes || volumes.length === 0) {
      return volumes;
    }
    const selected = this.getSelectedSceneNodes();
    const edited = this._currentEditTool.get()?.getTarget();
    return volumes.filter((volume) => volume === edited || selected.includes(volume));
  }
  /** How the nav mesh of a volume stands, and what builds it */
  private getNavMeshAccessors(object: unknown): PropertyAccessor[] {
    if (!(object instanceof NavMeshVolume)) {
      return [];
    }
    const isPersistent = () => false;
    return [
      {
        name: 'NavMeshStatus',
        description:
          'Whether there is a nav mesh, and whether it still fits the scene and the settings above. Out of date, characters may walk through what was put there since, or not find ways that are open now, unless Dynamic is turned on',
        type: 'string',
        readonly: true,
        isPersistent,
        get(value: PropertyValue) {
          value.str[0] = describeNavMesh(object);
        }
      },
      {
        name: 'BuildNavMesh',
        description: 'Works out where characters of this size can walk in the box, as the scene is now',
        type: 'command',
        isPersistent,
        get(value: PropertyValue) {
          value.str[0] = object.navMesh ? 'Rebuild Nav Mesh' : 'Build Nav Mesh';
        },
        command: () => {
          void buildNavMeshes([object]);
          return false;
        }
      }
    ];
  }
  /** Whether a link can be used where it is */
  private getNavLinkAccessors(object: unknown): PropertyAccessor[] {
    if (!(object instanceof NavLink)) {
      return [];
    }
    return [
      {
        name: 'LinkStatus',
        description:
          'Whether both ends are near ground characters can walk on. Click the pencil to put them where you click',
        type: 'string',
        readonly: true,
        isPersistent: () => false,
        get(value: PropertyValue) {
          value.str[0] = describeNavLink(object);
        }
      }
    ];
  }
  private async editCollisionLayers(scene: Scene) {
    const settings = scene.physicsSettings;
    if (!settings) {
      return;
    }
    const result = await DlgCollisionLayers.editCollisionLayers(settings);
    if (!result || scene.physicsSettings !== settings) {
      return;
    }
    const manager = getEngine().resourceManager;
    const commands: PropertyEditCommand[] = [];
    for (const [name, value] of [
      ['LayerNames', result.layerNames],
      ['LayerMatrix', result.layerMatrix]
    ] as const) {
      const prop = manager.getPropertyByName(`/ScenePhysicsSettings/${name}`);
      if (!prop) {
        continue;
      }
      const old = { num: [0, 0, 0, 0], str: [''], bool: [false], object: [] } as PropertySnapshot;
      prop.get.call(settings, old);
      if (old.str[0] !== value) {
        commands.push(
          new PropertyEditCommand(
            settings,
            prop,
            this.clonePropertyValue(old),
            this.clonePropertyValue({ ...old, str: [value] })
          )
        );
      }
    }
    if (commands.length > 0) {
      await this._cmdManager.execute(new CompositeCommand('Edit collision layers', commands));
      eventBus.dispatchEvent('scene_changed');
    }
  }
  /** "Add Physics" under the inspected node's properties, offering the same presets as the hierarchy. */
  private renderAddPhysicsButton() {
    const node = this._propGrid.object;
    if (!(node instanceof SceneNode) || node === this.controller.model.scene.rootNode) {
      return;
    }
    ImGui.Separator();
    if (ImGui.Button('Add Physics##AddPhysicsButton', new ImGui.ImVec2(-1, 0))) {
      ImGui.OpenPopup('##AddPhysicsPopup');
    }
    if (ImGui.BeginPopup('##AddPhysicsPopup')) {
      drawPhysicsPresetItems((preset) => this.handlePhysicsPreset(node, preset));
      ImGui.EndPopup();
    }
  }
  /** Targets of a node action: every selected node if the node is one of them. */
  private physicsTargets(node: SceneNode) {
    const selected = this.getSelectedSceneNodes().filter(
      (n) => n !== this.controller.model.scene.rootNode && n !== this._multiTransformPivot
    );
    return selected.includes(node) ? selected : [node];
  }
  /** Applies a physics preset to a node, or to every selected node, each its own data. */
  private handlePhysicsPreset(node: SceneNode, preset: PhysicsPreset) {
    const commands = this.physicsTargets(node).map((target) => new ApplyPhysicsPresetCommand(target, preset));
    const command =
      commands.length === 1 ? commands[0] : new CompositeCommand(`Add physics: ${preset.label}`, commands);
    void this._cmdManager.execute(command as Command<unknown>).then(() => {
      this._propGrid.refresh();
      eventBus.dispatchEvent('scene_changed');
    });
  }
  private handleRemovePhysics(node: SceneNode) {
    const commands = this.physicsTargets(node)
      .filter((target) => !!target.physics)
      .map((target) => new RemovePhysicsCommand(target));
    if (commands.length === 0) {
      return;
    }
    const command = commands.length === 1 ? commands[0] : new CompositeCommand('Remove physics', commands);
    void this._cmdManager.execute(command as Command<unknown>).then(() => {
      this._propGrid.refresh();
      eventBus.dispatchEvent('scene_changed');
    });
  }
  private handleSavePrefab(node: SceneNode) {
    DlgSaveFile.saveFile(
      'Save Prefab',
      getEngine().VFS,
      '/assets',
      'Prefab (*.zprefab)|*.zprefab',
      500,
      400
    ).then((name) => {
      if (name) {
        void this.savePrefabNodeToDirectory(
          node,
          getEngine().VFS.dirname(name),
          getEngine().VFS.basename(name),
          true
        );
      }
    });
  }
  private hasTerrainInNode(node: SceneNode) {
    let hasTerrain = false;
    node.iterate((child) => {
      if (child.isClipmapTerrain()) {
        hasTerrain = true;
        return true;
      }
      return false;
    });
    return hasTerrain;
  }
  private async savePrefabNodeToDirectory(
    node: SceneNode,
    targetDir: string,
    name: string,
    preserveUserName: boolean
  ) {
    if (this.hasTerrainInNode(node)) {
      DlgMessage.messageBox('Error', 'Terrain node cannot be saved as prefab');
      return;
    }
    const finalName = preserveUserName
      ? name
      : name.toLowerCase().endsWith('.zprefab')
        ? name
        : `${name}.zprefab`;
    this.beginBusyTask('Creating prefab...');
    try {
      await ResourceService.savePrefabNode(node, getEngine().resourceManager, targetDir, finalName);
      eventBus.dispatchEvent('reveal_asset', ProjectService.VFS.join(targetDir, finalName));
    } catch (err) {
      DlgMessage.messageBox('Error', `Create prefab failed: ${err}`);
    } finally {
      this.endBusyTask();
    }
  }
  private handleNodeRemoved(node: SceneNode) {
    this._sceneHierarchy?.refreshStructure();
    if (node.isParentOf(this._postGizmoRenderer!.node!)) {
      this._postGizmoRenderer!.node = null;
    }
    const selectedNodes = this.getSelectedSceneNodes();
    if (selectedNodes.some((selected) => node.isParentOf(selected))) {
      this._sceneHierarchy!.selectNode(null);
    }
  }
  private handleNodeAttached(node: SceneNode) {
    this._sceneHierarchy?.refreshStructure();
    queueMicrotask(() => {
      this.syncNodeProxyTree(node);
    });
  }
  private syncNodeProxyTree(root: Nullable<SceneNode>) {
    // A node taken out again before this ran (the offscreen cameras of scene captures) gets its
    // gizmo when it is attached once more
    if (!root || !this._proxy || !root.attached) {
      return;
    }
    root.iterate((node) => {
      this._proxy!.createProxy(node);
      this._proxy!.updateProxy(node);
      if (node === this.controller.model.scene.mainCamera) {
        this._proxy!.hideProxy(node);
      }
    });
  }
  private handleBeginTransformNode(node: SceneNode) {
    const isPivot = node === this._multiTransformPivot;
    this._transformNode.set(node);
    this._oldTransform = this.buildTRS(node);
    this._multiTransformMasterStartWorld = new Matrix4x4(node.worldMatrix);
    const selectedNodes = isPivot
      ? this.getTransformSelectionNodes()
      : this.getTopLevelSelection(this.getSelectedSceneNodes()).filter(
          (n) => n !== node && n !== this.controller.model.scene.rootNode
        );
    this._multiTransformItems = selectedNodes.map((n) => ({
      node: n,
      startWorld: new Matrix4x4(n.worldMatrix),
      startTransform: this.buildTRS(n)
    }));
    if (!isPivot) {
      node.iterate((child) => {
        child.gpuPickable = false;
        return false;
      });
    }
    for (const item of this._multiTransformItems) {
      item.node.iterate((child) => {
        child.gpuPickable = false;
        return false;
      });
    }
    this._postGizmoCaptured = true;
  }
  private async handleEndTransformNode(node: SceneNode, desc: string) {
    if (node && node === this._transformNode.get()) {
      const isPivot = node === this._multiTransformPivot;
      this.applyMultiTransformFromMaster(node);
      const commands: NodeTransformCommand[] = [];
      if (!isPivot) {
        commands.push(
          new NodeTransformCommand(
            node,
            this._oldTransform!,
            {
              position: node.position,
              rotation: node.rotation,
              scale: node.scale
            },
            desc
          )
        );
      }
      for (const item of this._multiTransformItems) {
        commands.push(
          new NodeTransformCommand(
            item.node,
            item.startTransform,
            this.buildTRS(item.node),
            `${desc} (multi)`
          )
        );
      }
      if (commands.length === 1) {
        await this._cmdManager.execute(commands[0]);
      } else if (commands.length > 1) {
        await this._cmdManager.execute(new CompositeCommand(desc, commands));
      }
      this._oldTransform = null;
      if (!isPivot) {
        node.iterate((child) => {
          child.gpuPickable = true;
          return false;
        });
      }
      for (const item of this._multiTransformItems) {
        item.node.iterate((child) => {
          child.gpuPickable = true;
          return false;
        });
      }
      this._multiTransformItems = [];
      this._multiTransformMasterStartWorld = null;
      this._transformNode.dispose();
      this.controller.model.scene.octree.prune();
      eventBus.dispatchEvent('scene_changed');
    }
    this._postGizmoCaptured = false;
  }
  private async handleEndTranslateNode(node: SceneNode) {
    await this.handleEndTransformNode(node, 'moving object');
    this._suspendMultiPropertySync = true;
    try {
      this._propGrid.dispatchEvent(
        'object_property_changed',
        node,
        getEngine().resourceManager.getPropertyByName('/SceneNode/Position')
      );
    } finally {
      this._suspendMultiPropertySync = false;
    }
  }
  private async handleEndRotateNode(node: SceneNode) {
    await this.handleEndTransformNode(node, 'rotating object');
    this._suspendMultiPropertySync = true;
    try {
      this._propGrid.dispatchEvent(
        'object_property_changed',
        node,
        getEngine().resourceManager.getPropertyByName('/SceneNode/Rotation')
      );
    } finally {
      this._suspendMultiPropertySync = false;
    }
  }
  private async handleEndScaleNode(node: SceneNode) {
    await this.handleEndTransformNode(node, 'scaling object');
    this._suspendMultiPropertySync = true;
    try {
      this._propGrid.dispatchEvent(
        'object_property_changed',
        node,
        getEngine().resourceManager.getPropertyByName('/SceneNode/Scale')
      );
    } finally {
      this._suspendMultiPropertySync = false;
    }
  }
  private handleSceneAction(action: string, result: { handled: boolean }) {
    eventBus.dispatchEvent('action', action);
    result.handled = true;
  }
  private handleStartRender(scene: Scene, camera: Camera, compositor: Compositor) {
    if (
      this._postGizmoRenderer &&
      camera === this.controller.model.scene.mainCamera &&
      (this._postGizmoRenderer.node ||
        this._postGizmoRenderer.drawGrid ||
        this._colliderGizmo?.active ||
        this._navMeshGizmo?.active ||
        this._soundEmitterGizmo?.active)
    ) {
      this._postGizmoRenderer.camera = camera;
      compositor.appendPostEffect(this._postGizmoRenderer);
      this._gizmoEffectAppended = true;
    }
  }
  private handleEndRender(scene: Scene, camera: Camera, compositor: Compositor) {
    if (
      this._postGizmoRenderer &&
      camera === this.controller.model.scene.mainCamera &&
      this._gizmoEffectAppended
    ) {
      compositor.removePostEffect(this._postGizmoRenderer);
      this._gizmoEffectAppended = false;
    }
  }
  /** Deletes the recorded pipelines of the project, of every backend */
  private async clearPipelineCache() {
    const vfs = ProjectService.VFS;
    if (!(await vfs.exists(PIPELINE_CACHE_FILE))) {
      await DlgMessage.messageBox('Pipeline Cache', 'No pipelines are recorded.');
      return;
    }
    const recordings = await readPipelineCache(vfs);
    const pipelines = recordings.reduce((count, data) => count + data.render.length + data.compute.length, 0);
    const bytes = (await vfs.stat(PIPELINE_CACHE_FILE)).size;
    const answer = await Dialog.messageBoxEx(
      'Pipeline Cache',
      `Delete the pipeline cache: ${pipelines} pipelines of ${recordings
        .map((data) => data.backend)
        .join(', ')}, ${(bytes / 1024).toFixed(0)} KB?`,
      ['Delete', 'Cancel']
    );
    if (answer !== 'Delete') {
      return;
    }
    // eslint-disable-next-line no-restricted-syntax -- not an asset
    await vfs.deleteFile(PIPELINE_CACHE_FILE);
  }
  private handleTogglePipelineWarmup(camera: Camera) {
    setPipelineWarmupCamera(camera, !isPipelineWarmupCamera(camera));
    eventBus.dispatchEvent('scene_changed');
  }
  private handleSetMainCamera(camera: Camera) {
    if (camera !== this.controller.model.scene.mainCamera) {
      this._proxy.showProxy(this.controller.model.scene.mainCamera);
      this.controller.model.scene.mainCamera.controller = null;
      this._proxy.hideProxy(camera);
      this.controller.model.scene.mainCamera = camera;
      this.controller.model.scene.mainCamera.controller = new EditorCameraController();
      this._postGizmoRenderer.camera = camera;
      this._postGizmoRenderer.node = null;
      this.controller.model.scene.env.sky.notifyCameraCut();
      eventBus.dispatchEvent('scene_changed');
    }
  }
}
