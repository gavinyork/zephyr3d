import type { FileMetadata, IDisposable, Vector3, VFS } from '@zephyr3d/base';
import type { BoundingBox, Mesh, PropertyAccessor, Scene, SceneNode } from '@zephyr3d/scene';

export type EditorDirectoryInfo = {
  path: string;
  files: EditorFileInfo[];
  subDir: EditorDirectoryInfo[];
  parent: EditorDirectoryInfo | null;
  open: boolean;
};

export type EditorFileInfo = {
  meta: FileMetadata;
  parent: EditorDirectoryInfo | null;
};

export type DisposableLike = IDisposable;

export type EditorProjectInfo = {
  uuid?: string;
  path?: string;
  name: string;
  lastEditScene?: string;
};

export type EditorProjectAssetChange = {
  type: 'created' | 'deleted' | 'moved' | 'modified';
  path: string;
  itemType: 'file' | 'directory';
  oldPath?: string;
};

export type EditorHost = {
  currentProject: EditorProjectInfo | null;
};

export type EditorMenuLocation = 'main' | 'scene-hierarchy' | 'asset-content' | 'asset-directory';

export type EditorMenuItem = {
  id?: string;
  label: string;
  shortCut?: string;
  visible?: (ctx: EditorMenuContext) => boolean;
  enabled?: (ctx: EditorMenuContext) => boolean;
  checked?: () => boolean;
  action?: () => void;
  subMenus?: EditorMenuItem[];
};

export type EditorMenuContribution = {
  location: EditorMenuLocation;
  parentId?: string;
  items: EditorMenuItem[] | ((ctx: EditorMenuContext) => EditorMenuItem[]);
};

export type EditorToolbarItem = {
  label: string;
  shortcut?: string;
  tooltip?: () => string;
  visible?: () => boolean;
  selected?: () => boolean;
  render?: (buttonSize: unknown) => boolean;
  action?: () => void;
};

export type EditorToolbarContribution =
  | EditorToolbarItem
  | ((ctx: EditorToolbarContext) => EditorToolbarItem);

export type EditorPluginPanelLocation = 'left' | 'right' | 'bottom';

export type EditorPluginPanelContribution = {
  id: string;
  title: string;
  location: EditorPluginPanelLocation;
  order?: number;
  visible?: () => boolean;
  render: () => void;
};

export type EditorPluginWindowContext<TResult = unknown> = {
  id: string;
  title: string;
  close(result?: TResult | null): void;
};

export type EditorPluginWindowOptions<TResult = unknown> = {
  id: string;
  title: string;
  width?: number;
  height?: number;
  mask?: boolean;
  noResize?: boolean;
  noMove?: boolean;
  center?: boolean;
  render: (ctx: EditorPluginWindowContext<TResult>) => void;
};

export type EditorEditToolFactory = {
  id: string;
  canEdit: (obj: unknown, ctx: EditorEditToolFactoryContext) => boolean;
  create: (obj: unknown, ctx: EditorEditToolFactoryContext) => unknown | null;
  priority?: number;
};

export type EditorNodeProxyFactory = {
  id: string;
  canCreateProxy: (node: SceneNode) => boolean;
  createProxy: (node: SceneNode) => SceneNode | null;
  updateProxy?: (node: SceneNode, proxy: SceneNode) => void;
};

export type EditorPropertyAccessorProvider = (
  object: unknown
) => PropertyAccessor<any>[] | Promise<PropertyAccessor<any>[]>;

export type EditorScriptInspectorContext = {
  scriptHost: Scene | SceneNode;
  scriptPath: string;
  attachmentIndex: number;
};

export type EditorScriptInspectorAccessorProvider = (
  context: EditorScriptInspectorContext
) => PropertyAccessor<any>[] | Promise<PropertyAccessor<any>[]>;

export type EditorProxy = {
  createProxy(node: SceneNode): SceneNode | undefined;
  updateProxy(proxy: SceneNode): void;
  createLinePrimitive(vertices: number[], indices: number[], bbox: BoundingBox);
};

export type EditorCommands = {
  addChildNode<T extends SceneNode = SceneNode>(
    parent: SceneNode,
    ctor: { new (scene: Scene): T },
    position?: Vector3
  ): Promise<T>;
  addShapeNode<T extends 'box' | 'sphere' | 'plane' | 'cylinder' | 'torus' | 'tetrahedron'>(
    scene: Scene,
    type: T,
    position?: Vector3,
    parent?: SceneNode
  ): Promise<Mesh>;
  instantiatePrefab(scene: Scene, prefabPath: string, position?: Vector3): Promise<SceneNode>;
  deleteNode(node: SceneNode): Promise<void>;
  reparentNode(node: SceneNode, newParent: SceneNode): Promise<void>;
  cloneNode(node: SceneNode): Promise<SceneNode>;
  executeCommand<T>(command: unknown): Promise<T>;
  executeUserCallback<T>(execute: () => T | Promise<T>, undo: () => void | Promise<void>): Promise<null | T>;
  selectNode(node: SceneNode): void;
  activateEditTool(node: SceneNode): boolean;
  deactivateEditTool(): boolean;
};

export type EditorSceneContext = {
  editor: EditorHost;
  scene: unknown | null;
  selectedNodes: readonly unknown[];
  commands: EditorCommands;
  proxy: EditorProxy;
  notifySceneChanged(): void;
  refreshProperties(): void;
  getCamera(): unknown | null;
  getViewportRect(): readonly [number, number, number, number] | null;
};

export type EditorAssetContext = {
  editor: EditorHost;
  vfs: VFS;
  selectedDir: { path: string } | null;
  selectedFiles: readonly { meta: FileMetadata }[];
  selectedItems: readonly unknown[];
};

export type EditorMenuContext = {
  location: EditorMenuLocation;
  scene?: EditorSceneContext;
  assets?: EditorAssetContext;
  target?: unknown;
};

export type EditorToolbarContext = {
  scene: EditorSceneContext;
};

export type EditorEditToolFactoryContext = {
  editor: EditorHost;
  scene: EditorSceneContext;
  notifySceneChanged(): void;
  refreshProperties(): void;
  getCamera(): unknown | null;
  getViewportRect(): readonly [number, number, number, number] | null;
};

export type EditorEventMap = {
  projectOpened: [project: EditorProjectInfo];
  projectAssetChanged: [change: EditorProjectAssetChange];
  sceneOpening: [path: string];
  sceneOpened: [scene: unknown, path: string];
  sceneCreated: [scene: unknown, path: string];
  sceneSaving: [scene: unknown, path: string];
  sceneSaved: [scene: unknown, path: string];
  sceneDirty: [scene: unknown];
  selectionChanged: [selectedNodes: readonly unknown[], activeNode: unknown | null];
  editToolActivated: [tool: unknown, target: unknown];
  editToolDeactivated: [tool: unknown, target: unknown];
  pluginContributionsChanged: [];
};

export type EditorEventSource = {
  dispatchEvent<K extends keyof EditorEventMap>(type: K, ...args: EditorEventMap[K]): void;
};

export type EditorPluginSettingOption<T extends string | number = string | number> = {
  label: string;
  value: T;
};

export type EditorPluginStringSetting = {
  type: 'string';
  label?: string;
  description?: string;
  default?: string;
  placeholder?: string;
  secret?: boolean;
  multiline?: boolean;
  options?: EditorPluginSettingOption<string>[];
};

export type EditorPluginNumberSetting = {
  type: 'number';
  label?: string;
  description?: string;
  default?: number;
  placeholder?: string;
  integer?: boolean;
  min?: number;
  max?: number;
  step?: number;
  options?: EditorPluginSettingOption<number>[];
};

export type EditorPluginBooleanSetting = {
  type: 'boolean';
  label?: string;
  description?: string;
  default?: boolean;
};

export type EditorPluginSetting =
  | EditorPluginStringSetting
  | EditorPluginNumberSetting
  | EditorPluginBooleanSetting;

export type EditorPluginSettingsSchema = Record<string, EditorPluginSetting>;

/** A JSON Schema, as MCP tools describe their arguments and results */
export type EditorJsonSchema = Record<string, unknown>;

/** What a plugin tool receives besides its arguments when an agent runs it */
export type EditorMcpToolContext = {
  /** Name of the tool being run */
  toolName: string;
  /** The open scene with its commands, or null when no scene is open */
  scene: EditorSceneContext | null;
};

/**
 * A tool an agent runs over MCP, in a toolset registered with
 * {@link EditorPluginContext.registerToolset}.
 */
export type EditorMcpTool = {
  /**
   * Name agents call the tool by: lowercase letters, digits and underscores, starting with the name
   * of its toolset and an underscore, such as `city_add_block` in the toolset `city`.
   */
  name: string;
  /** What the tool does, what it needs and what it returns, written for the agent */
  description: string;
  /**
   * JSON Schema of the arguments, an object schema. The editor checks the arguments against it
   * before running the tool. Defaults to no arguments.
   */
  inputSchema?: EditorJsonSchema;
  /** JSON Schema of the result, an object schema, which agents read with the tool's description */
  outputSchema?: EditorJsonSchema;
  /** True when the tool only reads, so assistants can run it without asking */
  readOnly?: boolean;
  /**
   * True when the result carries an image: the handler returns an object whose `dataUrl` holds a
   * data URL, which reaches the agent as an image, the other fields as the result.
   */
  image?: boolean;
  /** Longest the tool may run, in milliseconds (1000 to 600000, default 60000) */
  timeoutMs?: number;
  /**
   * Runs the tool. Returns the result, a value that can be stored as JSON; throw an error or return
   * an object with `err` to fail. Edits made through editor commands are one undo step, undone when
   * the tool fails.
   */
  handler: (args: Record<string, any>, ctx: EditorMcpToolContext) => unknown | Promise<unknown>;
};

/** Tools a plugin offers agents over MCP, see {@link EditorPluginContext.registerToolset} */
export type EditorMcpToolset = {
  /**
   * Name of the toolset: lowercase letters, digits and underscores, starting with a letter, at most
   * 32 characters, other than the names of the editor's own toolsets.
   */
  name: string;
  /** What the toolset covers, shown to agents when they list the toolsets */
  description: string;
  /** The tools, each named after the toolset */
  tools: EditorMcpTool[];
};

/** Working instructions for agents, see {@link EditorPluginContext.registerSkill} */
export type EditorMcpSkill = {
  /** Name of the skill: 1-64 lowercase letters, digits and hyphens, starting with a letter or digit */
  name: string;
  /** One line saying what kind of task the skill is for */
  description: string;
  /** The instructions, in Markdown */
  instructions: string;
};

export type EditorPluginContext = {
  editor: EditorHost;
  events: EditorEventSource;
  project: {
    getVFS(): VFS;
    isReadOnly(): boolean;
    getSettings(): Promise<Record<string, unknown> | null>;
    saveSettings(settings: Record<string, unknown>): Promise<void>;
    exists(path: string): Promise<boolean>;
    ensureDirectory(path: string): Promise<void>;
    readText(path: string): Promise<string | null>;
    readBinary(path: string): Promise<ArrayBuffer>;
    writeText(path: string, content: string): Promise<void>;
    writeBinary(path: string, data: string | ArrayBuffer): Promise<void>;
    openCode(path: string, language?: string): Promise<void>;
  };
  system: {
    getState<T = unknown>(): Promise<T | null>;
    saveState<T = unknown>(state: T): Promise<void>;
    getSettings<T = Record<string, unknown>>(): Promise<T | null>;
    saveSettings<T = Record<string, unknown>>(settings: T): Promise<void>;
  };
  ui: {
    message(title: string, message: string, width?: number, height?: number): Promise<void>;
    confirm(title: string, message: string, okLabel?: string, cancelLabel?: string): Promise<boolean>;
    openWindow<TResult = unknown>(options: EditorPluginWindowOptions<TResult>): Promise<TResult | null>;
    openDialog<TResult = unknown>(options: EditorPluginWindowOptions<TResult>): Promise<TResult | null>;
    selectProjectFiles(
      title: string,
      rootDir: string,
      multi?: boolean,
      filter?: string,
      width?: number,
      height?: number
    ): Promise<EditorFileInfo[]>;
    selectProjectFolders(
      title: string,
      rootDir: string,
      multi?: boolean,
      width?: number,
      height?: number
    ): Promise<EditorDirectoryInfo[]>;
    saveProjectFile(
      title: string,
      rootDir: string,
      filter: string,
      defaultName?: string,
      width?: number,
      height?: number
    ): Promise<string | null>;
  };
  getSceneContext(): EditorSceneContext;
  refreshProperties(): void;
  notifySceneChanged(): void;
  registerPanel(panel: EditorPluginPanelContribution): () => void;
  registerMenuItems(contribution: EditorMenuContribution): () => void;
  registerToolbarItem(item: EditorToolbarContribution): () => void;
  registerEditTool(factory: EditorEditToolFactory): () => void;
  registerNodeProxyFactory(factory: EditorNodeProxyFactory): () => void;
  registerPropertyAccessors(id: string, provider: EditorPropertyAccessorProvider): () => void;
  registerScriptInspectorExtension(id: string, provider: EditorScriptInspectorAccessorProvider): () => void;
  /**
   * Offers tools to agents connected to the editor over MCP. They are listed, searched and run
   * with the editor's own tools while the plugin is active. Returns a function that removes them.
   */
  registerToolset(toolset: EditorMcpToolset): () => void;
  /**
   * Adds working instructions agents read before a kind of task, listed with the editor's skills
   * and offered as an MCP prompt. A plugin skill with the name of a shipped one takes its place, and
   * a project skill takes the place of both. Returns a function that removes it.
   */
  registerSkill(skill: EditorMcpSkill): () => void;
  on<K extends keyof EditorEventMap>(
    type: K,
    listener: (...args: EditorEventMap[K]) => void,
    context?: unknown
  ): DisposableLike;
  subscriptions: DisposableLike[];
  log(...args: unknown[]): void;
};

export type EditorPluginMetadata = {
  id: string;
  name?: string;
  version?: string;
  description?: string;
};

export type EditorPluginDefinition = Partial<EditorPluginMetadata> & {
  settings?: EditorPluginSettingsSchema;
  activate: (ctx: EditorPluginContext) => void | Promise<void>;
  deactivate?: (ctx: EditorPluginContext) => void | Promise<void>;
  uninstall?: (ctx: EditorPluginContext) => void | Promise<void>;
};

export type EditorPlugin = EditorPluginMetadata & {
  settings?: EditorPluginSettingsSchema;
  activate: (ctx: EditorPluginContext) => void | Promise<void>;
  deactivate?: (ctx: EditorPluginContext) => void | Promise<void>;
  uninstall?: (ctx: EditorPluginContext) => void | Promise<void>;
};
