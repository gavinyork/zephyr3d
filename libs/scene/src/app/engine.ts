import type { GenericConstructor, IDisposable, Nullable, ReadOptions } from '@zephyr3d/base';
import { MemoryFS, objectEntries, PathRedirects } from '@zephyr3d/base';
import { DRef } from '@zephyr3d/base';
import { HttpFS, type VFS } from '@zephyr3d/base';
import { createDeclarativeScriptSignature, ScriptingSystem } from './scriptingsystem';
import type { Host } from './scriptingsystem';
import type { RuntimeScript, RuntimeScriptConfig } from './runtimescript';
import { ResourceManager } from '../utility/serialization/manager';
import type { Scene, SceneNode } from '../scene';
import type { Camera } from '../camera/camera';
import {
  BoxShape,
  CapsuleShape,
  CylinderShape,
  PlaneShape,
  SphereShape,
  TetrahedronShape,
  TorusShape
} from '../shapes';
import {
  BlinnMaterial,
  EyeMaterial,
  OpenPBRMaterial,
  LambertMaterial,
  PBRMetallicRoughnessMaterial,
  PBRSpecularGlossinessMaterial,
  UnlitMaterial
} from '../material';
import { StandardSpriteMaterial } from '../material/sprite_std';
import { SSSMaterial } from '../material/sss';
import { HairMaterial } from '../material/hair';
import { ScreenAdapter } from './screen';
import { PipelineCacheManager } from './pipelinecache';
import { AssetPreloader } from '../asset/asset_preload';
import { LocaleManager } from '../text/locale';
import { MSDFTextAtlasManager } from '../text/runtime';
import { UIManager } from '../ui/manager';
import type { AssetSourceResolver } from '../asset/assetmanager';
import type { AssetManifest } from '../asset/asset_manifest';
import { AudioSystem } from '../audio/audio_system';
import {
  ASSET_MANIFEST_FILE,
  ASSET_SIDECAR_SUFFIXES,
  createManifestSourceResolver,
  readAssetManifest
} from '../asset/asset_manifest';

/**
 * Interface for objects that can be rendered.
 *
 * @public
 */
export interface IRenderable extends IDisposable {
  render(): void;
}

/**
 * Type for render functions that can be registered as renderables.
 *
 * @public
 */
export type RenderFunc = () => void;

/**
 * Interface for render hooks to customize rendering behavior.
 *
 * @public
 */
export interface IRenderHook {
  // If presents, called before rendering the renderable. Return `false` to skip rendering.
  beforeRender?: (renderable: any) => boolean | void;
  // If presents, called after rendering the renderable.
  afterRender?: (renderable: any) => void;
}

/**
 * Core engine class managing scripting, serialization, and rendering.
 *
 * Responsibilities:
 * - Manages a {@link ScriptingSystem} for dynamic script attachment and lifecycle.
 * - Manages a {@link ResourceManager} for loading scenes and assets.
 * - Maintains a list of active renderable objects to be rendered each frame.
 * - Provides methods to attach/detach scripts, update scripts, load scenes, and read files.
 * - Supports enabling/disabling of runtime operations.
 *
 * @remarks
 * The engine can be configured with a virtual file system (VFS) and script root path.
 * It exposes methods to manage scripts on host objects, update scripts each frame,
 * load scenes from files, and render active objects.
 *
 * @public
 */
export class Engine {
  private _builtinsVFS: Nullable<MemoryFS>;
  private _scriptingSystem: ScriptingSystem;
  private _resourceManager: ResourceManager;
  private _msdfTextAtlasManager: MSDFTextAtlasManager;
  private _enabled: boolean;
  private _screen: ScreenAdapter;
  private readonly _pipelineCache: PipelineCacheManager;
  private readonly _assetPreloader: AssetPreloader;
  private readonly _audio: AudioSystem;
  private readonly _locale: LocaleManager;
  private readonly _ui: UIManager;
  /** Resolver this engine installed from a build's asset manifest */
  private _manifestResolver: Nullable<AssetSourceResolver> = null;
  /** The manifest that resolver serves */
  private _assetManifest: Nullable<AssetManifest> = null;
  protected _activeRenderables: {
    renderable: Nullable<RenderFunc> | DRef<IRenderable>;
    hook: Nullable<IRenderHook>;
  }[];
  private _loadingScenes: Partial<Record<string, Promise<Nullable<Scene>>>>;
  /**
   * Creates a new runtime manager.
   *
   * @param VFS - Optional virtual file system passed to the internal {@link ScriptingSystem}.
   * @param scriptsRoot - Optional scripts root path within the VFS. Defaults as in `ScriptingSystem`.
   * @param enabled - Whether runtime operations are active. Defaults to `true`.
   */
  constructor(VFS?: VFS, scriptsRoot?: string, enabled?: boolean) {
    VFS = VFS ?? new HttpFS('./');
    this._builtinsVFS = null;
    this._scriptingSystem = new ScriptingSystem({ VFS, scriptsRoot });
    this._resourceManager = new ResourceManager(VFS);
    this._msdfTextAtlasManager = new MSDFTextAtlasManager();
    this._enabled = enabled ?? true;
    this._activeRenderables = [];
    this._loadingScenes = {};
    this._screen = new ScreenAdapter();
    this._pipelineCache = new PipelineCacheManager(() => this.VFS);
    this._assetPreloader = new AssetPreloader(
      () => this.VFS,
      () => this._resourceManager.assetManager
    );
    this._audio = new AudioSystem(
      () => this._resourceManager.assetManager,
      () => this.findListenerCamera()
    );
    this._locale = new LocaleManager(() => this.VFS);
    this._ui = new UIManager(this);
  }
  /**
   * Exposes the instance of {@link ScriptingSystem}.
   */
  get scriptingSystem() {
    return this._scriptingSystem;
  }
  /**
   * Exposes the virtual file system used by the underlying {@link ScriptingSystem}'s registry.
   */
  get VFS() {
    return this._scriptingSystem.registry.VFS;
  }
  set VFS(vfs: VFS) {
    if (vfs !== this._resourceManager.VFS) {
      this._resourceManager.VFS?.close();
      this._resourceManager.VFS = vfs;
      this._scriptingSystem.registry.VFS = vfs;
      this.ensureBuiltinVFS();
      // A manifest belongs to the file system it was read from
      const assetManager = this._resourceManager.assetManager;
      if (this._manifestResolver && assetManager.assetSourceResolver === this._manifestResolver) {
        assetManager.assetSourceResolver = null;
        this._manifestResolver = null;
        this._assetManifest = null;
        void this.loadAssetManifest();
      }
    }
  }
  /**
   * Reads the asset manifest of a build (`/asset-manifest.json`, written by the
   * editor's build) from the engine's VFS and routes the assets it lists to the
   * compressed copies shipped for them, so code loading `/assets/rock.png` gets
   * `/assets/rock.<hash>.ktx2`. Called by {@link Engine.init}, so a project using
   * the editor's asset pipeline with its own code needs no setup; call it again
   * with another path for a manifest kept elsewhere.
   *
   * A resolver installed by someone else (the editor installs its own) is left
   * in place.
   *
   * @param path - VFS path of the manifest
   * @returns true if a manifest was found and is now in use
   */
  async loadAssetManifest(path = `/${ASSET_MANIFEST_FILE}`) {
    const vfs = this.VFS;
    const manifest = await readAssetManifest(vfs, path);
    const assetManager = this._resourceManager.assetManager;
    if (
      vfs !== this.VFS ||
      (assetManager.assetSourceResolver && assetManager.assetSourceResolver !== this._manifestResolver)
    ) {
      return false;
    }
    this._manifestResolver = manifest ? createManifestSourceResolver(vfs, manifest) : null;
    this._assetManifest = manifest;
    if (manifest?.redirects) {
      vfs.redirects = new PathRedirects({ sidecarSuffixes: [...ASSET_SIDECAR_SUFFIXES] });
      vfs.redirects.load(Object.entries(manifest.redirects));
    }
    assetManager.assetSourceResolver = this._manifestResolver;
    return !!manifest;
  }
  /**
   * The asset manifest of the build the engine runs from, as read by
   * {@link Engine.loadAssetManifest}; null when the project runs from source.
   */
  get assetManifest(): Nullable<AssetManifest> {
    return this._assetManifest;
  }
  /**
   * Exposes the instance of {@link ResourceManager}.
   */
  get resourceManager() {
    return this._resourceManager;
  }
  /**
   * Exposes the shared runtime MSDF text atlas manager.
   */
  get msdfTextAtlasManager() {
    return this._msdfTextAtlasManager;
  }
  /**
   * Releases a loaded font asset from the resource cache and disposes its shared MSDF atlas textures.
   *
   * Existing scene nodes that still reference this font asset are not updated automatically.
   * Call this only after you have stopped using the font, or when you intentionally want it to rebuild later.
   *
   * @param font - The loaded font asset path to release.
   * @returns `true` if either the atlas cache or the font cache had an entry to remove.
   */
  releaseFontAsset(font: string) {
    const fontAsset = this._resourceManager.getFontAsset(font);
    if (!fontAsset) {
      return false;
    }
    const atlasReleased = this._msdfTextAtlasManager.releaseAtlas(fontAsset);
    const fontReleased = this._resourceManager.releaseFontAsset(fontAsset);
    return atlasReleased || fontReleased;
  }
  /**
   * Configures the MSDF atlas for a given font asset, creating or replacing the atlas as needed.
   *
   * This is useful to customize the glyph size, atlas page size, distance range, and padding for MSDF text rendering.
   * Existing scene nodes that reference this font asset will use the updated atlas automatically.
   *
   * @param font - The font asset path to configure the MSDF atlas for.
   * @param pageSize - The size of each atlas page in pixels (e.g., 512, 1024).
   * @param glyphSize - The size of each glyph in pixels (e.g., 32, 64).
   * @param distanceRange - The distance in texels up to which the field reaches on each side of the glyph
   * outlines, which is the widest outline the text can have. Defaults to 8.
   * @param padding - The free space around each glyph in texels, which should be a little more than the
   * distance range. Defaults to 9.
   * @returns `true` if the atlas was successfully configured, or `false` if the font asset was not found.
   *
   * @remarks
   * The font asset must be loaded and available in the resource manager for the atlas to be configured.
   */
  configureMSDFAtlas(
    font: string,
    pageSize: number,
    glyphSize: number,
    distanceRange?: number,
    padding?: number
  ) {
    const fontAsset = this._resourceManager.getFontAsset(font);
    if (!fontAsset) {
      console.warn(`Font asset '${font}' not found for MSDF atlas configuration.`);
      return false;
    }
    this._msdfTextAtlasManager.configureAtlas(fontAsset, glyphSize, pageSize, distanceRange, padding);
    return true;
  }
  /**
   * Exposes the active {@link ScreenAdapter}.
   */
  get screen() {
    return this._screen;
  }
  /**
   * Reads pipeline cache files and compiles the pipelines they record ahead of time.
   * The engine never calls it by itself.
   */
  get pipelineCache() {
    return this._pipelineCache;
  }
  /**
   * Loads assets ahead of time from requests recorded while scenes were loaded.
   * The engine never calls it by itself.
   */
  get assetPreloader() {
    return this._assetPreloader;
  }
  /**
   * Plays sound: clips, buses, volumes and fades. Set up through the `audio` runtime option of
   * the application.
   */
  get audio() {
    return this._audio;
  }
  /**
   * The user interface shown over the game, such as menus and HUDs.
   */
  get ui() {
    return this._ui;
  }
  /**
   * The languages of the project, and the texts in the one that is used.
   */
  get locale() {
    return this._locale;
  }
  /** @internal */
  async init() {
    await this.ensureBuiltinVFS();
    await this.loadAssetManifest();
    this._audio._init();
  }
  /**
   * Detaches all scripts from all hosts, if enabled.
   *
   * No-op when `enabled === false`.
   */
  detachAllScripts() {
    if (this._enabled) {
      this._scriptingSystem.detachAllScripts();
    }
  }
  /**
   * Loads a runtime script class from file
   * @param module - file path
   * @returns The runtime script class or null
   */
  async loadRuntimeScriptClass<T extends Host = Host>(
    module: string
  ): Promise<Nullable<{ url: string; cls: GenericConstructor<RuntimeScript<T>> }>> {
    return await this._scriptingSystem.loadRuntimeScriptClass(module);
  }
  /**
   * Attaches a script module to the given host, if enabled.
   *
   * When disabled, this method resolves to `null` without side effects.
   *
   * @typeParam T - Host type.
   * @param host - Host object to attach the script to.
   * @param module - Module identifier to resolve and load.
   * @param config - Optional configuration passed to the script instance.
   * @returns The `RuntimeScript<T>` instance, or `null` if disabled or on failure.
   */
  async attachScript<T extends Host>(
    host: Nullable<T>,
    module: string,
    config?: Nullable<RuntimeScriptConfig>
  ) {
    return this._enabled ? await this._scriptingSystem.attachScript(host, module, config) : null;
  }
  /**
   * Attaches all serialized script declarations on a scene node subtree.
   *
   * The operation is explicit and idempotent. Repeated or concurrent calls reuse
   * instances already attached for the same declaration, while duplicate declarations
   * within one host remain distinct.
   *
   * @param root - Root node whose own declarations and descendants are processed.
   * @returns Script instances in host/declaration order. Failed declarations are omitted.
   */
  async attachScriptsInSubtree(root: SceneNode) {
    if (!this._enabled) {
      return [];
    }
    const nodes: SceneNode[] = [];
    root.iterate((node) => {
      nodes.push(node);
    });
    const results = await Promise.all(nodes.map((node) => this._attachDeclaredScripts(node)));
    return results.flat();
  }
  /**
   * Detaches a script from a host, by module ID or instance, if enabled.
   *
   * No-op when disabled.
   *
   * @typeParam T - Host type.
   * @param host - Host to detach from.
   * @param idOrInstance - Target script by module ID or instance reference.
   */
  detachScript<T extends Host>(host: T, idOrInstance: string | RuntimeScript<T>) {
    if (this._enabled) {
      this._scriptingSystem.detachScript(host, idOrInstance);
    }
  }
  /**
   * Gets all scripts attached to a host.
   *
   * Delegates to {@link ScriptingSystem.getScriptObjects}.
   *
   * @typeParam T - Expected script type.
   * @param host - Host object to query.
   * @returns Script instances attached to the host, or an empty array.
   */
  getScriptObjects<T extends RuntimeScript<any>>(host: unknown) {
    return this._scriptingSystem.getScriptObjects(host) as T[];
  }
  /**
   * Ticks all attached scripts by calling their `onUpdate` hooks, if enabled.
   *
   * @param deltaTime - Time since last update in Seconds.
   * @param elapsedTime - Total elapsed time in Seconds.
   */
  update(deltaTime: number, elapsedTime: number) {
    this._ui._update(deltaTime);
    if (this._enabled) {
      this._scriptingSystem.update(deltaTime, elapsedTime);
    }
  }
  /**
   * Calls the `onFixedUpdate` hooks of scripts, if enabled. Driven by a physics
   * world before each of its fixed steps.
   *
   * @param fixedDeltaTime - Length of the step in seconds.
   * @param filter - Only scripts whose host passes are called.
   */
  fixedUpdate(fixedDeltaTime: number, filter?: (host: unknown) => boolean) {
    if (this._enabled) {
      this._scriptingSystem.fixedUpdate(fixedDeltaTime, filter);
    }
  }
  /**
   * Calls the `onLateUpdate` hooks of scripts, if enabled. Driven by a scene once
   * per frame, after its physics world has stepped.
   *
   * @param deltaTime - Time since last frame in seconds.
   * @param filter - Only scripts whose host passes are called.
   */
  lateUpdate(deltaTime: number, filter?: (host: unknown) => boolean) {
    if (this._enabled) {
      this._scriptingSystem.lateUpdate(deltaTime, filter);
    }
  }
  /**
   * Loads a scene from a file path.
   *
   * Concurrent requests for the same normalized path share the same loading promise.
   * Once a load has settled, the next call reads the file again and returns a new scene;
   * hold the scene with a `DRef` to reuse it.
   * Scripts declared on the scene and its nodes are attached after the scene is loaded.
   *
   * @param path - Scene file path in the current VFS.
   * @returns The loaded scene, or `null` when loading fails.
   */
  async loadSceneFromFile(path: string) {
    path = this.VFS.normalizePath(path);
    let P = this._loadingScenes[path];
    if (!P) {
      // Only in-flight loads are shared. Keeping settled ones would hand out a scene that
      // has since been disposed, or one already changed by play, and pin a failed load.
      P = this._loadScene(path).finally(() => {
        if (this._loadingScenes[path] === P) {
          delete this._loadingScenes[path];
        }
      });
      this._loadingScenes[path] = P;
    }
    return P;
  }
  /**
   * Sets or clears the renderable for a render layer.
   *
   * Passing `null` clears the layer. Object renderables are held through a strong reference wrapper,
   * while render functions are stored directly.
   *
   * @param renderable - Renderable object or render function to assign, or `null` to clear.
   * @param layer - Render layer index. Defaults to `0`.
   * @param hook - Optional render hook invoked before and after this layer renders.
   */
  setRenderable(renderable: Nullable<IRenderable | RenderFunc>, layer = 0, hook?: IRenderHook) {
    const entry = this._activeRenderables[layer];
    if (!entry) {
      this._activeRenderables[layer] = {
        renderable: renderable
          ? typeof renderable === 'function'
            ? renderable
            : new DRef<IRenderable>(renderable)
          : null,
        hook: hook ?? null
      };
    } else {
      if (entry.renderable) {
        if (entry.renderable instanceof DRef) {
          entry.renderable.dispose();
        }
        entry.renderable = null;
      }
      if (typeof renderable === 'function') {
        entry.renderable = renderable;
      } else if (renderable) {
        entry.renderable = new DRef<IRenderable>(renderable);
      }
      entry.hook = hook ?? null;
    }
    this._ui._renderablesChanged(
      this._activeRenderables.map((info) => (info?.renderable instanceof DRef ? info.renderable.get() : null))
    );
  }
  /**
   * Gets the renderable of a render layer.
   *
   * @param layer - Render layer index. Defaults to `0`.
   * @returns The object or render function set with {@link Engine.setRenderable}, or `null` when the
   * layer is empty.
   */
  getRenderable(layer = 0): Nullable<IRenderable | RenderFunc> {
    const renderable = this._activeRenderables[layer]?.renderable ?? null;
    return renderable instanceof DRef ? renderable.get() : renderable;
  }
  /**
   * Indices of the render layers that hold a renderable, in rendering order.
   */
  get renderLayers(): number[] {
    const layers: number[] = [];
    this._activeRenderables.forEach((info, layer) => {
      if (info?.renderable) {
        layers.push(layer);
      }
    });
    return layers;
  }
  /**
   * Reads a file from the current VFS.
   *
   * @typeParam T - Requested read encoding.
   * @param path - File path to read.
   * @param encoding - Optional read encoding. Defaults to `binary`.
   * @returns The file content, or `null` when the read fails.
   */
  async readFile<T extends ReadOptions['encoding'] = 'binary'>(path: string, encoding?: T) {
    try {
      const content = await this.VFS.readFile(path, { encoding: encoding ?? 'binary' });
      return content as T extends 'binary' ? ArrayBuffer : string;
    } catch (err) {
      console.error(`Read file '${path}' failed: ${err}`);
      return null;
    }
  }
  /**
   * Starts the runtime by running a startup script and loading the startup scene.
   *
   * @remarks
   * A loading screen covering the startup belongs to the page (an HTML overlay shown
   * before any script loads): hide it once this resolves and
   * {@link Application.nextFrame} reports the startup scene drawn.
   *
   * @param startupScene - Optional scene path rendered on layer `0` after startup completes.
   * @param startupScript - Optional startup script module path. A trailing `.ts` or `.js`
   * extension is removed before loading.
   */
  async startup(startupScene?: Nullable<string>, startupScript?: Nullable<string>) {
    if (startupScript) {
      const path =
        startupScript.toLowerCase().endsWith('.ts') || startupScript.toLowerCase().endsWith('.js')
          ? startupScript.slice(0, -3)
          : startupScript;
      await this.attachScript(null, path);
    }
    if (startupScene) {
      const scene = await this.loadSceneFromFile(startupScene);
      this.setRenderable(scene, 0);
    }
  }
  /**
   * Renders all active render layers, then the user interface on top of them.
   *
   * Each layer's `beforeRender` hook can return `false` to skip rendering that layer.
   * The `afterRender` hook is invoked after the render attempt.
   */
  render() {
    this._activeRenderables.forEach((info) => {
      if (!info.renderable) {
        return;
      }
      const render = info.hook?.beforeRender
        ? (info.hook.beforeRender(
            typeof info.renderable === 'function' ? info.renderable : info.renderable.get()
          ) ?? true)
        : true;
      if (render) {
        if (typeof info.renderable === 'function') {
          info.renderable();
        } else {
          info.renderable.get()?.render();
        }
      }
      if (info.hook?.afterRender) {
        info.hook.afterRender(
          typeof info.renderable === 'function' ? info.renderable : info.renderable.get()
        );
      }
    });
    this._ui._render();
  }
  /** Main camera of the scene in the lowest render layer holding one, which hears 3D sounds */
  private findListenerCamera(): Nullable<Camera> {
    for (const info of this._activeRenderables) {
      const renderable = info?.renderable;
      const obj = renderable instanceof DRef ? renderable.get() : null;
      const camera = (obj as Nullable<{ mainCamera?: Nullable<Camera> }>)?.mainCamera;
      if (camera) {
        return camera;
      }
    }
    return null;
  }
  private async ensureBuiltinVFS() {
    if (!this._builtinsVFS) {
      this._builtinsVFS = await this.createBuiltinVFS();
    }
    this.VFS.unmount('/assets/@builtins');
    this.VFS.mount('/assets/@builtins', this._builtinsVFS);
  }
  private async createBuiltinVFS() {
    const fs = new MemoryFS();
    const shapeClsMap = {
      '/primitives/box.zmsh': BoxShape,
      '/primitives/sphere.zmsh': SphereShape,
      '/primitives/cylinder.zmsh': CylinderShape,
      '/primitives/plane.zmsh': PlaneShape,
      '/primitives/torus.zmsh': TorusShape,
      '/primitives/tetrahedron.zmsh': TetrahedronShape,
      '/primitives/capsule.zmsh': CapsuleShape,
      '/materials/unlit.zmtl': UnlitMaterial,
      '/materials/lambert.zmtl': LambertMaterial,
      '/materials/blinnphong.zmtl': BlinnMaterial,
      '/materials/pbr_metallic_roughness.zmtl': PBRMetallicRoughnessMaterial,
      '/materials/pbr_specular_glossiness.zmtl': PBRSpecularGlossinessMaterial,
      '/materials/sprite_std.zmtl': StandardSpriteMaterial,
      '/materials/sss.zmtl': SSSMaterial,
      '/materials/hair.zmtl': HairMaterial,
      '/materials/eye.zmtl': EyeMaterial,
      '/materials/openpbr.zmtl': OpenPBRMaterial
    } as const;
    for (const [key] of objectEntries(shapeClsMap)) {
      const obj = new shapeClsMap[key]();
      await this.writeSerializableObject(fs, 'Default', obj, key);
      obj.dispose();
    }
    const glass = new OpenPBRMaterial();
    glass.specularRoughness = 0;
    glass.transmissionWeight = 1;
    glass.geometryThickness = 1;
    await this.writeSerializableObject(fs, 'Default', glass, '/materials/openpbr_glass.zmtl');
    glass.dispose();
    fs.readOnly = true;
    return fs;
  }
  private async writeSerializableObject(VFS: VFS, type: string, obj: any, path: string) {
    try {
      const data = await this.resourceManager.serializeObject(obj);
      const content = JSON.stringify({ type, data }, null, 2);
      await VFS.writeFile(path, content, { encoding: 'utf8', create: true });
    } catch (err) {
      console.error(`Write file '${path}' failed: ${err}`);
    }
  }
  private async _loadScene(path: string) {
    try {
      const scene = await this._resourceManager.loadScene(path);
      if (scene) {
        if (this._enabled) {
          // Before the scripts, which look for elements in them
          await this._ui._loadSceneDocuments(scene);
        }
        await this._attachDeclaredScripts(scene);
        await this.attachScriptsInSubtree(scene.rootNode);
      }
      return scene;
    } catch (err) {
      console.error(`Load scene from '${path}' failed: ${err}`);
      return null;
    }
  }
  /** @internal */
  async _attachDeclaredScripts<
    T extends Host & {
      scripts: readonly { script: string; config: unknown }[];
      script?: string;
      scriptConfig?: unknown;
    }
  >(host: T) {
    if (!this._enabled) {
      return [];
    }
    const attachments =
      host.scripts.length > 0
        ? host.scripts
        : host.script
          ? [{ script: host.script, config: host.scriptConfig }]
          : [];
    const occurrences = new Map<string, number>();
    const declarationKeys = new Set<string>();
    const requests = attachments
      .filter((attachment) => !!attachment.script)
      .map((attachment) => {
        const config = (attachment.config ?? null) as RuntimeScriptConfig | null;
        const signature = createDeclarativeScriptSignature(attachment.script, config);
        const occurrence = occurrences.get(signature) ?? 0;
        occurrences.set(signature, occurrence + 1);
        declarationKeys.add(`${signature}\n${occurrence}`);
        return this._scriptingSystem
          .attachDeclarativeScript(host, attachment.script, config, occurrence)
          .catch((err) => {
            console.error(`Attach script '${attachment.script}' failed: ${err}`);
            return null;
          });
      });
    this._scriptingSystem.synchronizeDeclarativeScripts(host, declarationKeys);
    const instances = await Promise.all(requests);
    return instances.filter((instance): instance is RuntimeScript<T> => !!instance);
  }
}

export { MSDFTextAtlasManager };
