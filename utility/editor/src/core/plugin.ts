import type { FileMetadata, IDisposable, Nullable, VFS } from '@zephyr3d/base';
import { Disposable, Observable } from '@zephyr3d/base';
import type { Scene, SceneNode, Camera, PropertyAccessor } from '@zephyr3d/scene';
import {
  ClipmapTerrain,
  FoliageSystem,
  NavLink,
  NavMeshVolume,
  River,
  RiverSpline,
  RoadSpline
} from '@zephyr3d/scene';
import { ImGui } from '@zephyr3d/imgui';
import type { MenuItemOptions } from '../components/menubar';
import type { ToolBarItem } from '../components/toolbar';
import type { Command, CommandManager } from './command';
import type { Editor } from './editor';
import type { EditTool, EditToolContext } from '../views/edittools/edittool';
import { TerrainEditTool } from '../views/edittools/terrain';
import { FoliageEditTool } from '../views/edittools/foliage';
import { RoadEditTool } from '../views/edittools/road';
import { NavLinkEditTool } from '../views/edittools/navlink';
import { NavMeshEditTool } from '../views/edittools/navmesh';
import { RiverEditTool } from '../views/edittools/river';
import { ProjectService } from './services/project';
import { DlgMessage } from '../views/dlg/messagedlg';
import { DlgMessageBoxEx } from '../views/dlg/messageexdlg';
import { eventBus } from './eventbus';
import type {
  EditorMenuLocation,
  EditorMenuContribution,
  EditorToolbarContribution,
  EditorPluginPanelContribution,
  EditorPluginWindowOptions,
  EditorPluginWindowContext,
  EditorEditToolFactory,
  EditorNodeProxyFactory,
  EditorSceneContext,
  EditorAssetContext,
  EditorMenuContext,
  EditorToolbarContext,
  EditorEditToolFactoryContext,
  EditorPropertyAccessorProvider,
  EditorScriptInspectorAccessorProvider,
  EditorScriptInspectorContext,
  EditorEventMap,
  EditorPlugin,
  EditorPluginContext,
  EditorPluginSettingsSchema,
  EditorJsonSchema,
  EditorMcpTool,
  EditorMcpToolContext,
  EditorMcpToolset,
  EditorMcpSkill
} from './pluginapi';
import { Dialog } from '../views/dlg/dlg';
import { SceneController } from '../controllers/scenecontroller';
import type { SceneView } from '../views/sceneview';
import { writeAsset } from './services/assetfiles';
import { DialogRenderer } from '../components/modal';

class EditorPluginSubscription extends Disposable {
  private readonly _disposeCallback: () => void;

  constructor(dispose: () => void) {
    super();
    this._disposeCallback = dispose;
  }

  protected onDispose() {
    this._disposeCallback();
  }
}

export type {
  EditorMenuLocation,
  EditorMenuItem,
  EditorMenuContribution,
  EditorToolbarContribution,
  EditorPluginPanelContribution,
  EditorPluginPanelLocation,
  EditorPluginWindowContext,
  EditorPluginWindowOptions,
  EditorEditToolFactory,
  EditorNodeProxyFactory,
  EditorSceneContext,
  EditorAssetContext,
  EditorMenuContext,
  EditorToolbarContext,
  EditorEditToolFactoryContext,
  EditorPropertyAccessorProvider,
  EditorScriptInspectorAccessorProvider,
  EditorScriptInspectorContext,
  EditorEventMap,
  EditorPluginDefinition,
  EditorPlugin,
  EditorPluginContext,
  EditorPluginSetting,
  EditorPluginSettingsSchema,
  EditorJsonSchema,
  EditorMcpTool,
  EditorMcpToolContext,
  EditorMcpToolset,
  EditorMcpSkill
} from './pluginapi';

type Override<T, R> = Omit<T, keyof R> & R;

function normalizePluginSettings(
  schema: EditorPluginSettingsSchema | undefined,
  settings: Record<string, unknown> | null | undefined
) {
  if (!schema) {
    return settings ? { ...settings } : null;
  }
  const result: Record<string, unknown> = {};
  for (const [key, descriptor] of Object.entries(schema)) {
    const value = settings?.[key];
    if (value === undefined || value === null) {
      if (descriptor.default !== undefined) {
        result[key] = descriptor.default;
      }
      continue;
    }
    if (descriptor.type === 'boolean') {
      result[key] = !!value;
      continue;
    }
    if (descriptor.type === 'number') {
      if (typeof value === 'number' && Number.isFinite(value)) {
        result[key] = value;
      } else if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
        result[key] = Number(value);
      } else if (descriptor.default !== undefined) {
        result[key] = descriptor.default;
      }
      continue;
    }
    result[key] = typeof value === 'string' ? value : String(value);
  }
  return result;
}

export type RuntimeEditorMenuItem = Omit<MenuItemOptions, 'enabled' | 'subMenus'> & {
  visible?: (ctx: RuntimeEditorMenuContext) => boolean;
  enabled?: (ctx: RuntimeEditorMenuContext) => boolean;
  subMenus?: RuntimeEditorMenuItem[];
};

export type RuntimeEditorMenuContribution = {
  location: EditorMenuLocation;
  parentId?: string;
  items: RuntimeEditorMenuItem[] | ((ctx: RuntimeEditorMenuContext) => RuntimeEditorMenuItem[]);
};

function cloneRuntimeMenuItem(item: RuntimeEditorMenuItem): RuntimeEditorMenuItem {
  return {
    ...item,
    subMenus: item.subMenus?.map((subItem) => cloneRuntimeMenuItem(subItem))
  };
}

function mergeRuntimeMenuItems(
  target: RuntimeEditorMenuItem[],
  items: readonly RuntimeEditorMenuItem[]
): RuntimeEditorMenuItem[] {
  for (const sourceItem of items) {
    const item = cloneRuntimeMenuItem(sourceItem);
    const existing =
      item.id && item.subMenus?.length ? target.find((candidate) => candidate.id === item.id) : undefined;
    if (existing) {
      existing.subMenus = mergeRuntimeMenuItems(existing.subMenus ?? [], item.subMenus ?? []);
      continue;
    }
    target.push(item);
  }
  return target;
}

function cloneMenuItemOptions(item: MenuItemOptions): MenuItemOptions {
  return {
    ...item,
    subMenus: item.subMenus?.map((subItem) => cloneMenuItemOptions(subItem))
  };
}

function mergeMenuItemOptions(
  target: MenuItemOptions[],
  items: readonly MenuItemOptions[]
): MenuItemOptions[] {
  for (const sourceItem of items) {
    const item = cloneMenuItemOptions(sourceItem);
    const existing =
      item.id && item.subMenus?.length ? target.find((candidate) => candidate.id === item.id) : undefined;
    if (existing) {
      existing.subMenus = mergeMenuItemOptions(existing.subMenus ?? [], item.subMenus ?? []);
      continue;
    }
    target.push(item);
  }
  return target;
}

export type RuntimeEditorToolbarContribution =
  | ToolBarItem
  | ((ctx: RuntimeEditorToolbarContext) => ToolBarItem);

export type RuntimeEditorPanelContribution = EditorPluginPanelContribution & {
  pluginId?: string;
};

export type RuntimeEditorEditToolFactory = {
  id: string;
  canEdit: (obj: unknown, ctx: RuntimeEditorEditToolFactoryContext) => boolean;
  create: (obj: unknown, ctx: RuntimeEditorEditToolFactoryContext) => Nullable<EditTool>;
  priority?: number;
};

export type RuntimeEditorNodeProxyFactory = EditorNodeProxyFactory;

export type RuntimeEditorSceneContext = Override<
  EditorSceneContext,
  {
    editor: Editor;
    scene: Nullable<Scene>;
    selectedNodes: readonly SceneNode[];
    activeNode: Nullable<SceneNode>;
    getCamera(): Nullable<Camera>;
  }
> & {
  commandManager: CommandManager;
  executeCommand<T>(command: Command<T>): Promise<T>;
};

export type RuntimeEditorAssetContext = Override<
  EditorAssetContext,
  {
    editor: Editor;
    vfs: VFS;
    selectedDir: Nullable<{ path: string }>;
    selectedFiles: readonly { meta: FileMetadata }[];
    selectedItems: readonly unknown[];
  }
>;

export type RuntimeEditorMenuContext = Override<
  EditorMenuContext,
  {
    scene?: RuntimeEditorSceneContext;
    assets?: RuntimeEditorAssetContext;
  }
> & {
  location: EditorMenuLocation;
  target?: unknown;
};

export type RuntimeEditorToolbarContext = Override<
  EditorToolbarContext,
  {
    scene: RuntimeEditorSceneContext;
  }
>;

export type RuntimeEditorEditToolFactoryContext = Override<
  EditorEditToolFactoryContext,
  {
    editor: Editor;
    scene: RuntimeEditorSceneContext;
    getCamera(): Nullable<Camera>;
  }
> &
  EditToolContext;

export type RuntimeEditorPropertyAccessorProvider = (
  object: unknown
) => PropertyAccessor<any>[] | Promise<PropertyAccessor<any>[]>;

export type RuntimeEditorScriptInspectorAccessorProvider = (
  context: EditorScriptInspectorContext
) => PropertyAccessor<any>[] | Promise<PropertyAccessor<any>[]>;

type EditorPluginEntry = {
  plugin: EditorPlugin;
  context: Nullable<EditorPluginContext>;
};

type RuntimeEditorMcpToolset = EditorMcpToolset & { pluginId: string };
type RuntimeEditorMcpSkill = EditorMcpSkill & { pluginId: string };

/** The plugin toolsets and skills as the MCP service receives them, without the handlers */
export type EditorMcpCatalog = {
  toolsets: {
    pluginId: string;
    name: string;
    description: string;
    tools: {
      name: string;
      description: string;
      inputSchema: EditorJsonSchema;
      outputSchema: EditorJsonSchema | null;
      readOnly: boolean;
      image: boolean;
      timeoutMs: number;
    }[];
  }[];
  skills: (EditorMcpSkill & { pluginId: string })[];
};

/** How a plugin tool call ended */
export type EditorMcpToolOutcome = {
  ok: boolean;
  /** What the handler returned, when it returned */
  result?: unknown;
  /** Why it failed */
  error?: string;
  /** Whether edits it made through editor commands were undone because it failed */
  rolledBack: boolean;
};

const MCP_TOOLSET_NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const MCP_TOOL_NAME = /^[a-z][a-z0-9_]*$/;
const MCP_SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MCP_TOOL_TIMEOUT_MS = 60000;

function copyJsonSchema(schema: unknown, what: string): EditorJsonSchema {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error(`${what} must be a JSON Schema object`);
  }
  let copy: EditorJsonSchema;
  try {
    copy = JSON.parse(JSON.stringify(schema));
  } catch (err) {
    throw new Error(`${what} cannot be stored as JSON: ${err}`);
  }
  if (copy.type !== 'object') {
    throw new Error(`${what} must describe an object ({ type: 'object', ... })`);
  }
  return copy;
}

/** A copy of a toolset as registered, checked; throws on what the MCP service would refuse */
function checkMcpToolset(toolset: EditorMcpToolset): EditorMcpToolset {
  const name = toolset?.name;
  if (typeof name !== 'string' || !MCP_TOOLSET_NAME.test(name) || name.length > 32) {
    throw new Error(
      `Invalid toolset name ${JSON.stringify(name)}: use 1-32 lowercase letters, digits and underscores, starting with a letter`
    );
  }
  if (typeof toolset.description !== 'string' || !toolset.description.trim()) {
    throw new Error(`Toolset '${name}' needs a description`);
  }
  if (!Array.isArray(toolset.tools) || toolset.tools.length === 0) {
    throw new Error(`Toolset '${name}' has no tools`);
  }
  const names = new Set<string>();
  const tools = toolset.tools.map((tool): EditorMcpTool => {
    const toolName = tool?.name;
    if (typeof toolName !== 'string' || !MCP_TOOL_NAME.test(toolName) || toolName.length > 64) {
      throw new Error(
        `Invalid tool name ${JSON.stringify(toolName)}: use 1-64 lowercase letters, digits and underscores, starting with a letter`
      );
    }
    if (!toolName.startsWith(`${name}_`) || toolName.length === name.length + 1) {
      throw new Error(`Tool '${toolName}' must be named after its toolset: '${name}_...'`);
    }
    if (names.has(toolName)) {
      throw new Error(`Tool '${toolName}' is listed twice in toolset '${name}'`);
    }
    names.add(toolName);
    if (typeof tool.description !== 'string' || !tool.description.trim()) {
      throw new Error(`Tool '${toolName}' needs a description`);
    }
    if (typeof tool.handler !== 'function') {
      throw new Error(`Tool '${toolName}' needs a handler function`);
    }
    if (
      tool.timeoutMs !== undefined &&
      !(typeof tool.timeoutMs === 'number' && tool.timeoutMs >= 1000 && tool.timeoutMs <= 600000)
    ) {
      throw new Error(`The timeoutMs of tool '${toolName}' must be from 1000 to 600000`);
    }
    return {
      ...tool,
      inputSchema:
        tool.inputSchema === undefined
          ? { type: 'object', properties: {} }
          : copyJsonSchema(tool.inputSchema, `The input schema of tool '${toolName}'`),
      outputSchema:
        tool.outputSchema === undefined
          ? undefined
          : copyJsonSchema(tool.outputSchema, `The output schema of tool '${toolName}'`)
    };
  });
  return { name, description: toolset.description.trim(), tools };
}

function checkMcpSkill(skill: EditorMcpSkill): EditorMcpSkill {
  const name = skill?.name;
  if (typeof name !== 'string' || !MCP_SKILL_NAME.test(name)) {
    throw new Error(
      `Invalid skill name ${JSON.stringify(name)}: use 1-64 lowercase letters, digits and hyphens, starting with a letter or digit`
    );
  }
  if (typeof skill.description !== 'string' || !skill.description.trim()) {
    throw new Error(`Skill '${name}' needs a description`);
  }
  if (typeof skill.instructions !== 'string' || !skill.instructions.trim()) {
    throw new Error(`Skill '${name}' needs instructions`);
  }
  return { name, description: skill.description.trim(), instructions: skill.instructions };
}

function failureOf(result: unknown): string | null {
  const err = result && typeof result === 'object' ? (result as { err?: unknown }).err : null;
  return err ? String(err) : null;
}

export class EditorPluginManager extends Observable<EditorEventMap> {
  private readonly _editor: Editor;
  private readonly _plugins = new Map<string, EditorPluginEntry>();
  private readonly _activePlugins = new Set<string>();
  private readonly _mainMenuItems: RuntimeEditorMenuContribution[] = [];
  private readonly _contextMenuItems: RuntimeEditorMenuContribution[] = [];
  private readonly _toolbarItems: RuntimeEditorToolbarContribution[] = [];
  private readonly _panels: RuntimeEditorPanelContribution[] = [];
  private readonly _editToolFactories: RuntimeEditorEditToolFactory[] = [];
  private readonly _nodeProxyFactories: RuntimeEditorNodeProxyFactory[] = [];
  private readonly _propertyAccessorProviders = new Map<string, RuntimeEditorPropertyAccessorProvider>();
  private readonly _scriptInspectorAccessorProviders = new Map<
    string,
    RuntimeEditorScriptInspectorAccessorProvider
  >();
  private readonly _mcpToolsets = new Map<string, RuntimeEditorMcpToolset>();
  private readonly _mcpTools = new Map<string, { tool: EditorMcpTool; toolset: RuntimeEditorMcpToolset }>();
  private readonly _mcpSkills = new Map<string, RuntimeEditorMcpSkill>();

  constructor(editor: Editor) {
    super();
    this._editor = editor;
    this.registerBuiltinContributions();
  }

  get editor() {
    return this._editor;
  }

  registerPlugin(plugin: EditorPlugin) {
    if (this._plugins.has(plugin.id)) {
      throw new Error(`Editor plugin '${plugin.id}' already registered`);
    }
    this._plugins.set(plugin.id, { plugin, context: null });
  }

  async activatePlugin(id: string) {
    const entry = this._plugins.get(id);
    if (!entry) {
      throw new Error(`Editor plugin '${id}' is not registered`);
    }
    if (!this._activePlugins.has(id)) {
      const context = this.createPluginContext(entry.plugin);
      await entry.plugin.activate(context);
      entry.context = context;
      this._activePlugins.add(id);
    }
  }

  async deactivatePlugin(id: string) {
    const entry = this._plugins.get(id);
    if (entry && this._activePlugins.has(id)) {
      const context = entry.context ?? this.createPluginContext(entry.plugin);
      await entry.plugin.deactivate?.(context);
      for (const subscription of context.subscriptions.splice(0)) {
        subscription.dispose();
      }
      entry.context = null;
      this._activePlugins.delete(id);
    }
  }

  async activateAll() {
    for (const id of this._plugins.keys()) {
      await this.activatePlugin(id);
    }
  }

  hasPlugin(id: string) {
    return this._plugins.has(id);
  }

  getPlugin(id: string) {
    return this._plugins.get(id)?.plugin ?? null;
  }

  createPluginContextForLifecycle(plugin: EditorPlugin) {
    return this.createPluginContext(plugin);
  }

  unregisterPlugin(id: string) {
    if (this._activePlugins.has(id)) {
      throw new Error(`Editor plugin '${id}' is still active`);
    }
    this._plugins.delete(id);
  }

  isPluginActive(id: string) {
    return this._activePlugins.has(id);
  }

  addMenuItems(contribution: RuntimeEditorMenuContribution) {
    const list = contribution.location === 'main' ? this._mainMenuItems : this._contextMenuItems;
    list.push(contribution);
    this.dispatchContributionChanged();
    const dispose = () => {
      const index = list.indexOf(contribution);
      if (index >= 0) {
        list.splice(index, 1);
        this.dispatchContributionChanged();
      }
    };
    return dispose;
  }

  addToolbarItem(item: RuntimeEditorToolbarContribution) {
    this._toolbarItems.push(item);
    this.dispatchContributionChanged();
    return () => {
      const index = this._toolbarItems.indexOf(item);
      if (index >= 0) {
        this._toolbarItems.splice(index, 1);
        this.dispatchContributionChanged();
      }
    };
  }

  addPanel(panel: RuntimeEditorPanelContribution) {
    if (this._panels.some((item) => item.id === panel.id)) {
      throw new Error(`Editor panel '${panel.id}' already registered`);
    }
    this._panels.push(panel);
    this.dispatchContributionChanged();
    return () => {
      const index = this._panels.indexOf(panel);
      if (index >= 0) {
        this._panels.splice(index, 1);
        this.dispatchContributionChanged();
      }
    };
  }

  addEditToolFactory(factory: RuntimeEditorEditToolFactory) {
    if (this._editToolFactories.some((item) => item.id === factory.id)) {
      throw new Error(`Editor edit tool factory '${factory.id}' already registered`);
    }
    this._editToolFactories.push(factory);
    this._editToolFactories.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    this.dispatchContributionChanged();
    return () => {
      const index = this._editToolFactories.indexOf(factory);
      if (index >= 0) {
        this._editToolFactories.splice(index, 1);
        this.dispatchContributionChanged();
      }
    };
  }

  addNodeProxyFactory(factory: RuntimeEditorNodeProxyFactory) {
    if (this._nodeProxyFactories.some((item) => item.id === factory.id)) {
      throw new Error(`Editor node proxy factory '${factory.id}' already registered`);
    }
    this._nodeProxyFactories.push(factory);
    this.dispatchContributionChanged();
    return () => {
      const index = this._nodeProxyFactories.indexOf(factory);
      if (index >= 0) {
        this._nodeProxyFactories.splice(index, 1);
        this.dispatchContributionChanged();
      }
    };
  }

  addPropertyAccessorProvider(id: string, provider: RuntimeEditorPropertyAccessorProvider) {
    if (this._propertyAccessorProviders.has(id)) {
      throw new Error(`Editor property accessor provider '${id}' already registered`);
    }
    this._propertyAccessorProviders.set(id, provider);
    this.dispatchContributionChanged();
    return () => {
      if (this._propertyAccessorProviders.delete(id)) {
        this.dispatchContributionChanged();
      }
    };
  }

  addScriptInspectorAccessorProvider(id: string, provider: RuntimeEditorScriptInspectorAccessorProvider) {
    if (this._scriptInspectorAccessorProviders.has(id)) {
      throw new Error(`Editor script inspector accessor provider '${id}' already registered`);
    }
    this._scriptInspectorAccessorProviders.set(id, provider);
    this.dispatchContributionChanged();
    return () => {
      if (this._scriptInspectorAccessorProviders.delete(id)) {
        this.dispatchContributionChanged();
      }
    };
  }

  /**
   * Registers a toolset agents reach over MCP. The editor's own toolsets and tools are not known
   * here: the MCP service leaves out a toolset that takes one of their names, and the page logs why.
   */
  addMcpToolset(pluginId: string, toolset: EditorMcpToolset) {
    const checked = checkMcpToolset(toolset);
    const owner = this._mcpToolsets.get(checked.name);
    if (owner) {
      throw new Error(`Plugin '${owner.pluginId}' already registered a toolset named '${checked.name}'`);
    }
    for (const tool of checked.tools) {
      const other = this._mcpTools.get(tool.name);
      if (other) {
        throw new Error(`Toolset '${other.toolset.name}' already has a tool named '${tool.name}'`);
      }
    }
    const entry: RuntimeEditorMcpToolset = { ...checked, pluginId };
    this._mcpToolsets.set(entry.name, entry);
    for (const tool of entry.tools) {
      this._mcpTools.set(tool.name, { tool, toolset: entry });
    }
    this.dispatchContributionChanged();
    return () => {
      if (this._mcpToolsets.get(entry.name) !== entry) {
        return;
      }
      this._mcpToolsets.delete(entry.name);
      for (const tool of entry.tools) {
        this._mcpTools.delete(tool.name);
      }
      this.dispatchContributionChanged();
    };
  }

  /** Registers a skill agents read over MCP */
  addMcpSkill(pluginId: string, skill: EditorMcpSkill) {
    const checked = checkMcpSkill(skill);
    const owner = this._mcpSkills.get(checked.name);
    if (owner) {
      throw new Error(`Plugin '${owner.pluginId}' already registered a skill named '${checked.name}'`);
    }
    const entry: RuntimeEditorMcpSkill = { ...checked, pluginId };
    this._mcpSkills.set(entry.name, entry);
    this.dispatchContributionChanged();
    return () => {
      if (this._mcpSkills.get(entry.name) === entry) {
        this._mcpSkills.delete(entry.name);
        this.dispatchContributionChanged();
      }
    };
  }

  /** The plugin toolsets and skills, as the MCP service is told about them */
  getMcpCatalog(): EditorMcpCatalog {
    return {
      toolsets: [...this._mcpToolsets.values()].map((toolset) => ({
        pluginId: toolset.pluginId,
        name: toolset.name,
        description: toolset.description,
        tools: toolset.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema!,
          outputSchema: tool.outputSchema ?? null,
          readOnly: !!tool.readOnly,
          image: !!tool.image,
          timeoutMs: tool.timeoutMs ?? MCP_TOOL_TIMEOUT_MS
        }))
      })),
      skills: [...this._mcpSkills.values()].map((skill) => ({ ...skill }))
    };
  }

  /**
   * Runs a plugin tool for an agent. The commands it executes form one undo step, undone when it
   * throws or returns an err; inside a batch or a script, which collect their own undo step, they
   * join that one.
   */
  async callMcpTool(name: string, args: Record<string, unknown>): Promise<EditorMcpToolOutcome> {
    const entry = this._mcpTools.get(name);
    if (!entry) {
      return {
        ok: false,
        error: `Tool ${name} is gone: the plugin that registered it was disabled or removed`,
        rolledBack: false
      };
    }
    const scene = this.getSceneContext();
    const commands = entry.tool.readOnly ? null : (scene?.commandManager ?? null);
    const group = commands && commands.openGroup === null ? commands.beginGroup(name) : null;
    const ctx: EditorMcpToolContext = {
      toolName: name,
      scene: scene as unknown as EditorSceneContext | null
    };
    let result: unknown;
    let error: string | null = null;
    try {
      result = await entry.tool.handler(args, ctx);
      error = failureOf(result);
    } catch (err) {
      error = err instanceof Error ? err.message || String(err) : String(err);
      result = undefined;
    }
    let rolledBack = false;
    if (commands && group !== null) {
      try {
        const count = await commands.endGroup(group, !error);
        if (count > 0) {
          rolledBack = !!error;
          eventBus.dispatchEvent('scene_changed');
          if (rolledBack) {
            eventBus.dispatchEvent('refresh_properties');
          }
        }
      } catch (err) {
        error = `${error}; undoing the edits it made failed: ${err}`;
      }
    }
    return error ? { ok: false, error, result, rolledBack } : { ok: true, result, rolledBack };
  }

  async getPropertyAccessors(object: unknown) {
    const results = await Promise.all(
      [...this._propertyAccessorProviders.values()].map((provider) => Promise.resolve(provider(object)))
    );
    return results.flatMap((props) => props ?? []);
  }

  async getScriptInspectorAccessors(context: EditorScriptInspectorContext) {
    const results = await Promise.all(
      [...this._scriptInspectorAccessorProviders.values()].map((provider) =>
        Promise.resolve(provider(context))
      )
    );
    return results.flatMap((props) => props ?? []);
  }

  getContextMenuItems(location: EditorMenuLocation, ctx: RuntimeEditorMenuContext) {
    return this._contextMenuItems
      .filter((contribution) => contribution.location === location)
      .reduce<
        RuntimeEditorMenuItem[]
      >((items, contribution) => mergeRuntimeMenuItems(items, this.resolveMenuItems(contribution, ctx)), []);
  }

  getToolbarItems(ctx: RuntimeEditorToolbarContext) {
    return this._toolbarItems
      .map((item) => (typeof item === 'function' ? item(ctx) : item))
      .filter((item): item is ToolBarItem => !!item);
  }

  getPanels(location: EditorPluginPanelContribution['location']) {
    return this._panels
      .filter((panel) => panel.location === location)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }

  canEditObject(obj: unknown, ctx: RuntimeEditorEditToolFactoryContext) {
    return this._editToolFactories.some((factory) => factory.canEdit(obj, ctx));
  }

  createEditTool(obj: unknown, ctx: RuntimeEditorEditToolFactoryContext): Nullable<EditTool> {
    const factory = this._editToolFactories.find((item) => item.canEdit(obj, ctx));
    return factory?.create(obj, ctx) ?? null;
  }

  tryCreateNodeProxy(node: SceneNode) {
    for (const factory of this._nodeProxyFactories) {
      if (!factory.canCreateProxy(node)) {
        continue;
      }
      const proxy = factory.createProxy(node);
      if (proxy) {
        return {
          proxy,
          factoryId: factory.id
        };
      }
    }
    return null;
  }

  updateNodeProxy(factoryId: string, node: SceneNode, proxy: SceneNode) {
    const factory = this._nodeProxyFactories.find((item) => item.id === factoryId);
    if (!factory || !factory.canCreateProxy(node)) {
      return false;
    }
    factory.updateProxy?.(node, proxy);
    return true;
  }

  applyMainMenuContributions(items: MenuItemOptions[], ctx: RuntimeEditorMenuContext) {
    const pending = new Map<string, MenuItemOptions[]>();
    for (const contribution of this._mainMenuItems) {
      const contributed = this.resolveMenuItems(contribution, ctx);
      if (contributed.length === 0) {
        continue;
      }
      const normalized = mergeMenuItemOptions([], this.toMenuItemOptions(contributed, ctx));
      if (contribution.parentId) {
        const parent = this.findMenuItem(items, contribution.parentId);
        if (parent) {
          parent.subMenus = mergeMenuItemOptions(parent.subMenus ?? [], normalized);
        } else {
          const queued = pending.get(contribution.parentId) ?? [];
          mergeMenuItemOptions(queued, normalized);
          pending.set(contribution.parentId, queued);
        }
      } else {
        this.insertMainMenuItems(items, normalized);
      }
    }
    let attached = true;
    while (attached && pending.size > 0) {
      attached = false;
      for (const [parentId, queuedItems] of [...pending.entries()]) {
        const parent = this.findMenuItem(items, parentId);
        if (!parent) {
          continue;
        }
        parent.subMenus = mergeMenuItemOptions(parent.subMenus ?? [], queuedItems);
        pending.delete(parentId);
        attached = true;
      }
    }
    for (const queuedItems of pending.values()) {
      this.insertMainMenuItems(items, mergeMenuItemOptions([], queuedItems));
    }
  }

  renderMenuItems(items: readonly RuntimeEditorMenuItem[], ctx: RuntimeEditorMenuContext) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.visible && !item.visible(ctx)) {
        continue;
      }
      if (item.label === '-') {
        ImGui.Separator();
        continue;
      }
      if (item.subMenus?.length) {
        if (ImGui.BeginMenu(`${item.label}##${item.id ?? item.label}`)) {
          this.renderMenuItems(item.subMenus, ctx);
          ImGui.EndMenu();
        }
      } else if (
        ImGui.MenuItem(
          `${item.label}##${item.id ?? item.label}`,
          item.shortCut ?? null,
          !!item.checked?.(),
          item.enabled?.(ctx) ?? true
        )
      ) {
        item.action?.();
      }
    }
  }

  toMenuItemOptions(
    items: readonly RuntimeEditorMenuItem[],
    ctx: RuntimeEditorMenuContext
  ): MenuItemOptions[] {
    return items.map((item) => ({
      label: item.label,
      shortCut: item.shortCut,
      id: item.id,
      action: item.action,
      checked: item.checked,
      enabled: item.enabled ? () => item.enabled(ctx) : undefined,
      subMenus: item.subMenus ? this.toMenuItemOptions(item.subMenus, ctx) : undefined
    }));
  }

  private insertMainMenuItems(target: MenuItemOptions[], items: MenuItemOptions[]) {
    for (const sourceItem of items) {
      const item = cloneMenuItemOptions(sourceItem);
      const existing =
        item.id && item.subMenus?.length ? target.find((candidate) => candidate.id === item.id) : undefined;
      if (existing) {
        existing.subMenus = mergeMenuItemOptions(existing.subMenus ?? [], item.subMenus ?? []);
        continue;
      }
      const helpIndex = target.findIndex((menuItem) => menuItem.id === 'help');
      if (helpIndex >= 0) {
        target.splice(helpIndex, 0, item);
      } else {
        target.push(item);
      }
    }
  }

  private createPluginContext(plugin: EditorPlugin): EditorPluginContext {
    const context = {
      editor: this._editor as unknown as EditorPluginContext['editor'],
      events: this,
      project: {
        getVFS: () => ProjectService.VFS,
        isReadOnly: () => this._editor.isProjectReadOnly(),
        getSettings: () => ProjectService.getCurrentProjectSettings(),
        saveSettings: (settings) => ProjectService.saveCurrentProjectSettings(settings),
        exists: (path) => this._editor.projectFileExists(path),
        ensureDirectory: (path) => this._editor.ensureProjectDirectory(path),
        readText: (path) => this._editor.readProjectTextFile(path),
        readBinary: async (path) =>
          (await ProjectService.VFS.readFile(path, { encoding: 'binary' })) as ArrayBuffer,
        writeText: (path, content) => this._editor.writeProjectTextFile(path, content),
        writeBinary: async (path, data) => await writeAsset(path, data),
        openCode: (path, language) => this._editor.openProjectCodeFile(path, language)
      },
      system: {
        getState: <T = unknown>() => this._editor.getPluginState<T>(plugin.id),
        saveState: <T = unknown>(state: T) => this._editor.savePluginState(plugin.id, state),
        getSettings: async <T = Record<string, unknown>>() =>
          normalizePluginSettings(
            plugin.settings,
            (await this._editor.getPluginSettings<Record<string, unknown>>(plugin.id, { secrets: true })) ??
              null
          ) as T | null,
        saveSettings: async <T extends Record<string, unknown> = Record<string, unknown>>(settings: T) =>
          this._editor.savePluginSettings(
            plugin.id,
            normalizePluginSettings(plugin.settings, settings) as Record<string, unknown>
          )
      },
      ui: {
        message: (title, message, width, height) => DlgMessage.messageBox(title, message, width, height),
        confirm: async (title, message, okLabel = 'Ok', cancelLabel = 'Cancel') =>
          (await DlgMessageBoxEx.messageBoxEx(title, message, [okLabel, cancelLabel], 420, 0, true)) ===
          okLabel,
        openWindow: async <TResult = unknown>(options: EditorPluginWindowOptions<TResult>) =>
          await this.openPluginWindow(plugin.id, options, false, context.subscriptions),
        openDialog: async <TResult = unknown>(options: EditorPluginWindowOptions<TResult>) =>
          await this.openPluginWindow(plugin.id, options, true, context.subscriptions),
        selectProjectFiles: async (title, rootDir, multi, filter, width, height) =>
          await Dialog.openFile(title, ProjectService.VFS, rootDir, filter, multi, width, height),
        selectProjectFolders: async (title, rootDir, multi, width, height) =>
          await Dialog.openFolder(title, ProjectService.VFS, rootDir, multi, width, height),
        saveProjectFile: async (title, rootDir, filter, defaultName, width, height) =>
          await Dialog.saveFile(
            title,
            ProjectService.VFS,
            rootDir,
            filter,
            width ?? 520,
            height ?? 620,
            defaultName
          )
      },
      getSceneContext: () => this.getSceneContext() ?? undefined,
      refreshProperties: () => eventBus.dispatchEvent('refresh_properties'),
      notifySceneChanged: () => eventBus.dispatchEvent('scene_changed'),
      registerPanel: (panel: EditorPluginPanelContribution) => {
        const dispose = this.addPanel({
          ...panel,
          pluginId: plugin.id
        });
        context.subscriptions.push(new EditorPluginSubscription(dispose));
        return dispose;
      },
      registerMenuItems: (contribution: EditorMenuContribution) => {
        const dispose = this.addMenuItems(contribution as unknown as RuntimeEditorMenuContribution);
        context.subscriptions.push(new EditorPluginSubscription(dispose));
        return dispose;
      },
      registerToolbarItem: (item: EditorToolbarContribution) => {
        const dispose = this.addToolbarItem(item as unknown as RuntimeEditorToolbarContribution);
        context.subscriptions.push(new EditorPluginSubscription(dispose));
        return dispose;
      },
      registerEditTool: (factory: EditorEditToolFactory) => {
        const dispose = this.addEditToolFactory(factory as unknown as RuntimeEditorEditToolFactory);
        context.subscriptions.push(new EditorPluginSubscription(dispose));
        return dispose;
      },
      registerNodeProxyFactory: (factory: EditorNodeProxyFactory) => {
        const dispose = this.addNodeProxyFactory(factory as RuntimeEditorNodeProxyFactory);
        context.subscriptions.push(new EditorPluginSubscription(dispose));
        return dispose;
      },
      registerPropertyAccessors: (providerId: string, provider: EditorPropertyAccessorProvider) => {
        const dispose = this.addPropertyAccessorProvider(`${plugin.id}:${providerId}`, provider);
        context.subscriptions.push(new EditorPluginSubscription(dispose));
        return dispose;
      },
      registerScriptInspectorExtension: (
        providerId: string,
        provider: EditorScriptInspectorAccessorProvider
      ) => {
        const dispose = this.addScriptInspectorAccessorProvider(`${plugin.id}:${providerId}`, provider);
        context.subscriptions.push(new EditorPluginSubscription(dispose));
        return dispose;
      },
      registerToolset: (toolset: EditorMcpToolset) => {
        const dispose = this.addMcpToolset(plugin.id, toolset);
        context.subscriptions.push(new EditorPluginSubscription(dispose));
        return dispose;
      },
      registerSkill: (skill: EditorMcpSkill) => {
        const dispose = this.addMcpSkill(plugin.id, skill);
        context.subscriptions.push(new EditorPluginSubscription(dispose));
        return dispose;
      },
      on: (type, listener, listenerContext) => {
        const eventContext = listenerContext ?? context;
        this.on(type, listener, eventContext);
        const subscription = new EditorPluginSubscription(() => this.off(type, listener, eventContext));
        context.subscriptions.push(subscription);
        return subscription;
      },
      subscriptions: [],
      log: (...args) => console.info(`[editor-plugin:${plugin.id}]`, ...args)
    } as EditorPluginContext;
    return context;
  }

  /** The open scene with its commands, or null when the scene editor is not active */
  private getSceneContext(): Nullable<RuntimeEditorSceneContext> {
    const controller = this._editor.moduleManager.currentModule?.controller;
    return controller instanceof SceneController ? (controller.view as SceneView).createSceneContext() : null;
  }

  private resolveMenuItems(
    contribution: RuntimeEditorMenuContribution,
    ctx: RuntimeEditorMenuContext
  ): RuntimeEditorMenuItem[] {
    const items = typeof contribution.items === 'function' ? contribution.items(ctx) : contribution.items;
    return (items ?? []).filter((item) => !item.visible || item.visible(ctx));
  }

  private findMenuItem(items: MenuItemOptions[], id: string): Nullable<MenuItemOptions> {
    for (const item of items) {
      if (item.id === id) {
        return item;
      }
      const found = item.subMenus ? this.findMenuItem(item.subMenus, id) : null;
      if (found) {
        return found;
      }
    }
    return null;
  }

  private registerBuiltinContributions() {
    this.addEditToolFactory({
      id: 'zephyr3d.editor.terrain-edit-tool',
      canEdit: (obj) => obj instanceof ClipmapTerrain,
      create: (obj, ctx) => (obj instanceof ClipmapTerrain ? new TerrainEditTool(ctx.editor, obj, ctx) : null)
    });
    this.addEditToolFactory({
      id: 'zephyr3d.editor.foliage-edit-tool',
      canEdit: (obj) => obj instanceof FoliageSystem,
      create: (obj, ctx) => (obj instanceof FoliageSystem ? new FoliageEditTool(obj, ctx) : null)
    });
    this.addEditToolFactory({
      id: 'zephyr3d.editor.road-edit-tool',
      canEdit: (obj) => obj instanceof RoadSpline,
      create: (obj, ctx) => (obj instanceof RoadSpline ? new RoadEditTool(obj, ctx) : null)
    });
    this.addEditToolFactory({
      id: 'zephyr3d.editor.nav-mesh-edit-tool',
      canEdit: (obj) => obj instanceof NavMeshVolume,
      create: (obj, ctx) => (obj instanceof NavMeshVolume ? new NavMeshEditTool(obj, ctx) : null)
    });
    this.addEditToolFactory({
      id: 'zephyr3d.editor.nav-link-edit-tool',
      canEdit: (obj) => obj instanceof NavLink,
      create: (obj, ctx) => (obj instanceof NavLink ? new NavLinkEditTool(obj, ctx) : null)
    });
    this.addEditToolFactory({
      id: 'zephyr3d.editor.river-edit-tool',
      canEdit: (obj) => obj instanceof River || (obj instanceof RiverSpline && !!obj.river),
      create: (obj, ctx) =>
        obj instanceof River || (obj instanceof RiverSpline && obj.river) ? new RiverEditTool(obj, ctx) : null
    });
  }

  private dispatchContributionChanged() {
    this.dispatchEvent('pluginContributionsChanged');
  }

  private async openPluginWindow<TResult>(
    pluginId: string,
    options: EditorPluginWindowOptions<TResult>,
    modal: boolean,
    subscriptions: IDisposable[]
  ): Promise<TResult | null> {
    const windowId = `${pluginId}:${options.id}`;
    const dialogId = modal ? `${options.title}##${windowId}` : windowId;
    if (!modal) {
      const existingIndex = DialogRenderer.findModeless(dialogId);
      if (existingIndex >= 0) {
        return (DialogRenderer.getModeless(existingIndex)?.promise as Promise<TResult | null>) ?? null;
      }
    }
    class PluginWindowDialog extends DialogRenderer<TResult | null> {
      constructor() {
        super(
          dialogId,
          options.width ?? 0,
          options.height ?? 0,
          options.mask ?? true,
          options.noResize ?? false,
          options.noMove ?? false,
          options.center ?? true
        );
      }
      override doRender() {
        const ctx: EditorPluginWindowContext<TResult> = {
          id: windowId,
          title: options.title,
          close: (result) => this.close((result ?? null) as TResult | null)
        };
        options.render(ctx);
      }
    }
    const dialog = new PluginWindowDialog();
    const dispose = () => DialogRenderer.close(dialogId, null);
    const subscription = new EditorPluginSubscription(dispose);
    subscriptions.push(subscription);
    try {
      return modal ? await dialog.showModal() : await dialog.show();
    } finally {
      const index = subscriptions.indexOf(subscription);
      if (index >= 0) {
        subscriptions.splice(index, 1);
      }
      subscription.dispose();
    }
  }
}
