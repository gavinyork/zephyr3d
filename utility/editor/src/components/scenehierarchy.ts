import type { Scene } from '@zephyr3d/scene';
import type { Nullable } from '@zephyr3d/base';
import { Camera } from '@zephyr3d/scene';
import {
  BaseLight,
  BatchGroup,
  ClipmapTerrain,
  FoliageSystem,
  RiverSpline,
  RoadSpline,
  Mesh,
  ParticleSystem,
  ParticleEmitter,
  SceneNode,
  Water
} from '@zephyr3d/scene';
import type { PropertyAccessor } from '@zephyr3d/scene';
import { drawPhysicsMenus } from '../views/physicsmenu';
import { isPipelineWarmupCamera } from '../core/services/pipelinecache';
import type { PhysicsPreset } from '../commands/physicscommands';
import { TreeViewData, TreeView } from './treeview';
import { ImGui } from '@zephyr3d/imgui';
import { convertEmojiString } from '../helpers/emoji';
import type { RuntimeEditorMenuContext, RuntimeEditorMenuItem } from '../core/plugin';

class SceneData extends TreeViewData<SceneNode> {
  private _scene: Scene;
  private _getOpenedSceneName: (() => string) | undefined;
  constructor(scene: Scene, getOpenedSceneName?: () => string) {
    super();
    this._scene = scene;
    this._getOpenedSceneName = getOpenedSceneName;
  }
  getRoot(): SceneNode {
    return this._scene.rootNode;
  }
  getChildren(parent: SceneNode): SceneNode[] {
    return parent?.children?.filter((c) => !c.sealed) ?? [];
  }
  getParent(node: SceneNode): SceneNode {
    return node.parent;
  }
  getId(node: SceneNode): string {
    return String(node.runtimeId);
  }
  getNodeName(node: SceneNode, forceUpdate: boolean): string {
    if (node instanceof SceneNode) {
      if (node === node.scene.rootNode) {
        const openedSceneName = this._getOpenedSceneName?.();
        return `${node.scene.name || 'Scene'}${openedSceneName ? ` ${openedSceneName}` : ''}${
          forceUpdate ? ' (Unsaved)' : ''
        }`;
      }
      let emoj: string;
      if (node instanceof Mesh) {
        emoj = '🧊';
      } else if (node instanceof Water) {
        emoj = '🌊';
      } else if (node instanceof ClipmapTerrain) {
        emoj = '⛰️';
      } else if (node instanceof FoliageSystem) {
        emoj = '🌴';
      } else if (node instanceof RoadSpline) {
        emoj = '🛣️';
      } else if (node instanceof RiverSpline) {
        emoj = '🏞️';
      } else if (node instanceof ParticleSystem || node instanceof ParticleEmitter) {
        emoj = '✨';
      } else if (node instanceof BaseLight) {
        emoj = '💡';
      } else if (node instanceof Camera) {
        emoj = '🎥';
      } else {
        emoj = node.prefabId ? '🧩' : '🟪';
      }
      return convertEmojiString(`${emoj}${node.name || '(noname)'}`);
    }
    return '(unknown)';
  }
  getDragSourcePayloadType(): string {
    return 'NODE';
  }
  getDragSourcePayload(node: SceneNode): unknown {
    return node;
  }
  getDragTargetPayloadType(): string {
    return 'NODE';
  }
}

export type SceneHierarchyNodePickerPayload = {
  type: 'node-picker';
  object: object;
  prop: PropertyAccessor<any>;
};

export class SceneHierarchy extends TreeView<
  {
    node_deselected: [node: SceneNode];
    node_selected: [node: SceneNode];
    selection_changed: [selectedNodes: SceneNode[], activeNode: Nullable<SceneNode>];
    node_request_delete: [node: SceneNode];
    node_double_clicked: [node: SceneNode];
    node_drag_drop: [from: SceneNode, target: SceneNode];
    node_picker_drop: [payload: SceneHierarchyNodePickerPayload, target: SceneNode];
    set_main_camera: [camea: Camera];
    toggle_pipeline_warmup: [camera: Camera];
    request_go_to_assets: [node: SceneNode];
    request_add_child: [node: SceneNode, ctor: { new (scene: Scene): SceneNode }];
    request_physics_preset: [node: SceneNode, preset: PhysicsPreset];
    request_remove_physics: [node: SceneNode];
    request_save_prefab: [node: SceneNode];
    draw_context_menu: [node: SceneNode, menuId: string];
  },
  SceneNode
> {
  private _scene: Scene;
  private _getPluginContext: (node: SceneNode) => RuntimeEditorMenuContext;
  private _renderPluginMenuItems: (
    items: readonly RuntimeEditorMenuItem[],
    ctx: RuntimeEditorMenuContext
  ) => void;
  constructor(
    scene: Scene,
    getOpenedSceneName?: () => string,
    getPluginContext?: (node: SceneNode) => RuntimeEditorMenuContext,
    renderPluginMenuItems?: (items: readonly RuntimeEditorMenuItem[], ctx: RuntimeEditorMenuContext) => void
  ) {
    super('###SceneHierarchyInner', new SceneData(scene, getOpenedSceneName), true);
    this._scene = scene;
    this._getPluginContext = getPluginContext ?? (() => ({ location: 'scene-hierarchy' }));
    this._renderPluginMenuItems = renderPluginMenuItems ?? (() => {});
  }
  get scene() {
    return this._scene;
  }
  set scene(scene: Scene) {
    if (this._scene !== scene) {
      this.selectNode(null);
      this._scene = scene;
      this.invalidate();
    }
  }
  protected onNodeDeselected(node: SceneNode) {
    this.dispatchEvent('node_deselected', node);
  }
  protected onNodeSelected(node: SceneNode) {
    this.dispatchEvent('node_selected', node);
  }
  protected onSelectionChanged(selectedNodes: Set<SceneNode>, activeNode: Nullable<SceneNode>) {
    this.dispatchEvent('selection_changed', [...selectedNodes], activeNode);
  }
  protected onNodeDblClicked(node: SceneNode) {
    this.dispatchEvent('node_double_clicked', node);
  }
  protected onGetNodeTextColor(node: SceneNode): Nullable<ImGui.ImVec4> {
    return node.hidden ? ImGui.GetStyle().Colors[ImGui.Col.TextDisabled] : null;
  }
  protected onGetContextMenuId(node: SceneNode): string {
    return `context_${node.runtimeId}`;
  }
  protected onGetContentContextMenuId(): string {
    return 'scene_hierarchy_content_context';
  }
  protected onDrawContentContextMenu(_menuId: string) {
    this.drawCreateNodeActions(this._scene.rootNode);
  }
  protected onDrawContextMenu(node: SceneNode, _menuId: string) {
    const pluginCtx = this._getPluginContext(node);
    const pluginItems =
      pluginCtx.scene?.editor.plugins.getContextMenuItems('scene-hierarchy', pluginCtx) ?? [];
    if (pluginItems.length > 0) {
      this._renderPluginMenuItems(pluginItems, pluginCtx);
      ImGui.Separator();
    }
    this.dispatchEvent('draw_context_menu', node, _menuId);
    if (ImGui.MenuItem('Go to Assets')) {
      this.dispatchEvent('request_go_to_assets', node);
    }
    ImGui.Separator();
    if (node !== this._scene.rootNode) {
      if (ImGui.MenuItem('Delete', 'Delete')) {
        this.dispatchEvent('node_request_delete', node);
      }
      ImGui.Separator();
    }
    this.drawCreateNodeActions(node);
    ImGui.Separator();
    if (node !== this._scene.rootNode) {
      drawPhysicsMenus(
        node,
        (preset) => this.dispatchEvent('request_physics_preset', node, preset),
        () => this.dispatchEvent('request_remove_physics', node)
      );
      ImGui.Separator();
    }
    if (ImGui.MenuItem('Create Prefab...')) {
      this.dispatchEvent('request_save_prefab', node);
    }
    const animationSet = node.animationSet;
    if (animationSet && animationSet.getAnimationNames().length > 0) {
      ImGui.Separator();
      if (ImGui.BeginMenu('Animation')) {
        ImGui.PushID(node.runtimeId);
        for (let i = 0; i < animationSet.getAnimationNames().length; i++) {
          if (i > 0) {
            ImGui.Separator();
          }
          ImGui.PushID(i);
          const name = animationSet.getAnimationNames()[i];
          const playing = animationSet.isPlayingAnimation(name);
          if (ImGui.MenuItem(name, null, playing)) {
            if (playing) {
              animationSet.stopAnimation(name);
            } else {
              for (const ani of animationSet.getAnimationNames()) {
                if (ani !== name) {
                  animationSet.stopAnimation(ani);
                } else {
                  animationSet.playAnimation(ani);
                }
              }
            }
          }
          ImGui.PopID();
        }
        ImGui.PopID();
        ImGui.EndMenu();
      }
    }

    if (node.isCamera() && node !== node.scene.mainCamera) {
      ImGui.Separator();
      if (ImGui.MenuItem('Make Active')) {
        this.dispatchEvent('set_main_camera', node);
      }
      // Recording pipelines renders the scene through it too, so what it sees is compiled ahead of time
      if (ImGui.MenuItem('Pipeline Warmup Camera', null, isPipelineWarmupCamera(node))) {
        this.dispatchEvent('toggle_pipeline_warmup', node);
      }
    }
  }
  private drawCreateNodeActions(target: SceneNode) {
    if (ImGui.MenuItem('Create Batch Group')) {
      this.dispatchEvent('request_add_child', target, BatchGroup);
    }
    ImGui.Separator();
    if (ImGui.MenuItem('Create Empty Node')) {
      this.dispatchEvent('request_add_child', target, SceneNode);
    }
  }
  protected onDragDrop(node: SceneNode, _type: string, payload: unknown) {
    const data = payload as SceneNode | SceneHierarchyNodePickerPayload;
    if (data instanceof SceneNode) {
      this.dispatchEvent('node_drag_drop', data, node);
    } else if (
      data &&
      typeof data === 'object' &&
      (data as SceneHierarchyNodePickerPayload).type === 'node-picker'
    ) {
      this.dispatchEvent('node_picker_drop', data as SceneHierarchyNodePickerPayload, node);
    }
  }
}
