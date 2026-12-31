import type { EditorMode } from '@zephyr3d/scene';
import { Application, getDevice, getEngine, getInput } from '@zephyr3d/scene';
import { imGuiInit } from '@zephyr3d/imgui';
import { Editor } from './core/editor';
import { initLeakDetector } from './helpers/leakdetector';
import { initEmojiMapping } from './helpers/emoji';
import { installEditorMCPBridge } from './helpers/mcpbridge';
import { flushPendingCaptures } from './helpers/capture';
import { runHeadlessCapture } from './helpers/headless';
import { readPlaySessionOptions, runPlaySession } from './helpers/playbridge';
import type { ProjectSettings } from './core/services/project';
import { ProjectService } from './core/services/project';
import { LanguageSessions } from './core/services/languagesessions';
import { isDesktopApp } from './core/services/desktop';
import {
  parseDeviceProfile,
  PipelineRecordingSession,
  RECORD_PROFILE_PARAM
} from './core/services/pipelinecache';
import { startPreview } from './core/services/previewstartup';
import type { Nullable } from '@zephyr3d/base';
import { GenericHtmlDirectoryReader } from '@zephyr3d/base';
import type { DeviceBackend } from '@zephyr3d/device';
import {
  AlembicHairImporter,
  FBXImporter,
  GLTFImporter,
  HairFileImporter,
  OBJImporter
} from '@zephyr3d/loaders';
import { initPhysics, PhysicsSimulation } from '@zephyr3d/physics';
import { rapierPhysics } from '@zephyr3d/physics-rapier';
import { initNavigation } from '@zephyr3d/navigation';

const searchParams = new URL(window.location.href).searchParams;
const project = searchParams.get('project');
const open = searchParams.get('open') !== null;
const remote = searchParams.get('remote') !== null;
const previewScene = searchParams.get('scene');
const recordPipelines = searchParams.get('recordPSO') !== null;
// The browser a preview recording pipelines stands in for, none for this one as it is
const recordProfile = recordPipelines ? parseDeviceProfile(searchParams.get(RECORD_PROFILE_PARAM)) : null;
// Headless capture uses a fixed-timestep preview loop.
const headless = searchParams.get('headless') !== null;
const headlessFrames = Number(searchParams.get('frames')) || 64;
const headlessFixedDtParam = searchParams.get('fixedDt');
const headlessFixedDt =
  headlessFixedDtParam === null
    ? 1000 / 60
    : Number(headlessFixedDtParam) > 0
      ? Number(headlessFixedDtParam)
      : null;
const headlessDpr = Number(searchParams.get('dpr')) > 0 ? Number(searchParams.get('dpr')) : 1;
// A preview run by the MCP play tools
const playOptions = project && !open && !headless ? readPlaySessionOptions(searchParams) : null;
// Fail fast on uncaught headless boot errors; controlled capture handles later errors.
let headlessBootFailed = false;
const reportHeadlessBootFailure = (err: unknown) => {
  if (headlessBootFailed) {
    return;
  }
  headlessBootFailed = true;
  const error = err instanceof Error ? (err.stack ?? err.message) : String(err);
  void window.zephyrEditorDesktop?.headless?.reportResult({ ok: false, error: `boot failed: ${error}` });
};
const onHeadlessBootError = (ev: ErrorEvent) => reportHeadlessBootFailure(ev.error ?? ev.message);
const onHeadlessBootRejection = (ev: PromiseRejectionEvent) => reportHeadlessBootFailure(ev.reason);
if (headless) {
  window.addEventListener('error', onHeadlessBootError);
  window.addEventListener('unhandledrejection', onHeadlessBootRejection);
}
let rhiList: string[] = [];
let settings: Nullable<ProjectSettings> = null;
let editorMode: EditorMode;
if (project && !open) {
  editorMode = 'editor-preview';
  const setFavicon = (href: string, options: { rels?: string[]; type: string; sizes?: string }) => {
    const { rels = ['icon', 'shortcut icon', 'apple-touch-icon'], type, sizes } = options;
    const head = document.head || document.getElementsByTagName('head')[0];
    const url = href;
    rels.forEach((rel) => {
      [...document.querySelectorAll(`link[rel="${rel}"]`)].forEach((el) => el.parentNode!.removeChild(el));
      const link = document.createElement('link');
      link.rel = rel;
      link.href = url;
      if (type) {
        link.type = type;
      }
      if (sizes) {
        link.sizes = sizes;
      }
      head.appendChild(link);
    });
  };

  const info = remote
    ? await ProjectService.openRemoteProject(project, new GenericHtmlDirectoryReader())
    : await ProjectService.openProject(project);
  if (!info) {
    throw new Error('Open remote project failed');
  }
  settings = await ProjectService.getCurrentProjectSettings();
  if (!settings) {
    throw new Error('Get project settings failed');
  }
  ProjectService.applyRuntimeSettings(settings);
  rhiList = settings.preferredRHI?.map((val) => val.toLowerCase()) ?? [];
  if (headless || playOptions) {
    const deviceType = searchParams.get('device');
    if (deviceType) {
      rhiList = [deviceType.toLowerCase()];
    }
  }
  document.title = settings.title ?? info.name;
  if (settings.favicon) {
    const content = (await ProjectService.VFS.readFile(settings.favicon, {
      encoding: 'binary'
    })) as ArrayBuffer;
    const type = ProjectService.VFS.guessMIMEType(settings.favicon);
    const url = URL.createObjectURL(new Blob([content], { type }));
    setFavicon(url, { type });
  }
} else {
  editorMode = 'editor';
  ProjectService.applyRuntimeSettings(null);
  const deviceType = searchParams.get('device');
  if (deviceType) {
    rhiList = [deviceType];
  } else {
    rhiList = ['webgpu', 'webgl2'];
  }
}
// WebGL1 is no longer supported: a 'webgl' request falls back to WebGL2
rhiList = rhiList.map((val) => (val === 'webgl' ? 'webgl2' : val));
let backend: Nullable<DeviceBackend> = null;
if (rhiList.includes('webgpu')) {
  backend = (await import('@zephyr3d/backend-webgpu')).backendWebGPU;
  if (!(await backend.supported())) {
    backend = null;
  }
}
if (!backend && rhiList.includes('webgl2')) {
  backend = (await import('@zephyr3d/backend-webgl')).backendWebGL2;
  if (!(await backend.supported())) {
    backend = null;
  }
}
if (!backend) {
  throw new Error('No supported rendering device found');
}

const renderScale =
  typeof settings?.renderScale === 'number' && Number.isFinite(settings.renderScale)
    ? settings.renderScale
    : 0;

const editorApp = new Application({
  backend,
  canvas: document.querySelector('#canvas')!,
  enableMSAA: !!settings?.enableMSAA,
  // In headless mode and play sessions the pixel ratio is pinned (default 1) so
  // the canvas backing store exactly matches the requested window content size.
  pixelRatio: headless || playOptions ? headlessDpr : renderScale <= 0 ? undefined : renderScale,
  deviceProfile: project ? recordProfile : null,
  runtimeOptions: {
    VFS: ProjectService.VFS,
    scriptsRoot: '/assets',
    editorMode,
    enabled: !!project,
    // Captures run without anyone listening
    audio: headless ? { enabled: false } : undefined
  }
});

function isEditableShortcutTarget(target: EventTarget | null) {
  const element = target instanceof HTMLElement ? target : null;
  if (!element) {
    return false;
  }
  if (element.isContentEditable) {
    return true;
  }
  const tagName = element.tagName.toLowerCase();
  if (tagName === 'input' || tagName === 'textarea' || tagName === 'select') {
    return true;
  }
  return !!element.closest('.monaco-editor, .monaco-inputbox');
}

editorApp.ready().then(async () => {
  ProjectService.attachDerivedData();
  getEngine().ui.theme = settings?.uiTheme ?? '';
  getEngine().ui.touchControls = settings?.touchControls ?? 'auto';
  if (editorMode !== 'editor') {
    const { locale } = getEngine();
    // All projects are shown at the same address
    locale.storageKey = `zephyr3d.language:${project}`;
    // The language chosen for previews in the editor, or for a play session; else as in the finished game
    await locale.setLanguages(settings?.languages ?? [], searchParams.get('language') ?? undefined);
  }
  getEngine().resourceManager.setModelLoader('model/gltf+json', new GLTFImporter());
  getEngine().resourceManager.setModelLoader('model/gltf-binary', new GLTFImporter());
  getEngine().resourceManager.setModelLoader('model/fbx', new FBXImporter());
  getEngine().resourceManager.setModelLoader('model/obj', new OBJImporter());
  // Alembic archives from XGen are authored in centimetres and hold far more
  // strands than a CPU-tessellated ribbon mesh should carry, so thin them out.
  getEngine().resourceManager.setModelLoader(
    'model/alembic',
    new AlembicHairImporter({ scale: 0.01, strandStride: 8, segmentsPerStrand: 12, minWidth: 0.0004 })
  );
  // HAIR files get the same thinning, but no unit conversion: the format records
  // no unit, so scaling on import would only be a guess. Scale the imported node
  // instead, where the number is visible and adjustable.
  getEngine().resourceManager.setModelLoader(
    'model/hair',
    new HairFileImporter({ strandStride: 8, segmentsPerStrand: 12 })
  );
  // The edited scene is never simulated; the editor still loads the engine, to
  // show colliders as the simulation builds them. Play and preview simulate.
  if (editorMode === 'editor') {
    PhysicsSimulation.simulationEnabled = false;
  }
  const physicsLoading = initPhysics(rapierPhysics).catch((err) => {
    console.error(`Physics is unavailable: ${err}`);
  });
  // The editor builds nav meshes and tries paths on them; play and preview find ways with it
  const navigationLoading = initNavigation().catch((err) => {
    console.error(`Navigation is unavailable: ${err}`);
  });
  if (editorMode !== 'editor') {
    await Promise.all([physicsLoading, navigationLoading]);
  }
  // With ?gpumarkers in the URL: the GPU commands are named by render graph pass and
  // profile scope in frame captures (PIX, RenderDoc). WebGPU only.
  if (searchParams.has('gpumarkers')) {
    getDevice().debugGroupsEnabled = true;
  }
  if (editorMode === 'editor') {
    await initLeakDetector();
    const device = getDevice();
    // With ?gpustats in the URL: counts the GPU objects the WebGPU backend creates, the
    // staging/readback/query buffers that bypass the resource wrappers included, and logs
    // them every 10 s (bind groups by label and by creating caller too).
    const gpuDebug = device as unknown as {
      enableResourceDebugStats?: () => void;
      getResourceDebugStats?: () => {
        buffers: Record<string, { alive: number; bytes: number; created: number; collected: number }>;
        textures: { alive: number; created: number; collected: number };
        bindGroups: { alive: number; created: number; collected: number };
        topBindGroupLabels: { label: string; alive: number; created: number }[];
        topBindGroupCallers: { callers: string; samples: number }[];
        pendingMaps: Record<string, number>;
        framesInFlight: number;
        maxFramesInFlight: number;
      } | null;
    };
    if (searchParams.has('gpustats') && gpuDebug.enableResourceDebugStats && gpuDebug.getResourceDebugStats) {
      gpuDebug.enableResourceDebugStats();
      setInterval(() => {
        const s = gpuDebug.getResourceDebugStats!();
        if (!s) {
          return;
        }
        const mb = (n: number) => (n / (1024 * 1024)).toFixed(1);
        const buffers = Object.entries(s.buffers)
          .map(([k, v]) => `${k} ${v.alive}/${mb(v.bytes)}MB(+${v.created},gc${v.collected})`)
          .join(' ');
        const maps = Object.entries(s.pendingMaps)
          .filter(([, v]) => v !== 0)
          .map(([k, v]) => `${k} ${v}`)
          .join(' ');
        const heap = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
        console.info(
          `[gpustats] frame ${device.frameInfo.frameCounter} inflight ${s.framesInFlight} (max ${s.maxFramesInFlight})` +
            ` | ${buffers} | maps ${maps || '-'}` +
            ` | tex ${s.textures.alive}(gc${s.textures.collected}) bindgroups ${s.bindGroups.alive}(+${s.bindGroups.created},gc${s.bindGroups.collected})` +
            (heap ? ` | heap ${mb(heap.usedJSHeapSize)}MB` : '')
        );
        console.info(
          `[gpustats] bindgroup labels: ${s.topBindGroupLabels.map((l) => `${l.label} ${l.alive}(+${l.created})`).join(', ')}`
        );
        for (const c of s.topBindGroupCallers) {
          console.info(`[gpustats] bindgroup caller x${c.samples}: ${c.callers}`);
        }
      }, 10000);
    }
    let fontSize: number;
    if (device.getScaleY() > 1) {
      fontSize = 24;
    } else {
      fontSize = 12;
    }
    await imGuiInit(device, `'Segoe UI', Tahoma, Geneva, Verdana, sans-serif`, 12, fontSize);
    initEmojiMapping();
    const editor = new Editor();
    await editor.init(fontSize);
    editor.registerModules();
    await editor.loadBuiltinPlugins();
    installEditorMCPBridge(editor);
    LanguageSessions.start();
    getInput().use(editor.handleEvent.bind(editor));

    if (isDesktopApp()) {
      const forwardDesktopShortcut = (ev: KeyboardEvent) => {
        if (!(ev.ctrlKey || ev.metaKey) || ev.defaultPrevented || isEditableShortcutTarget(ev.target)) {
          return;
        }
        if (editor.handleEvent(ev)) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
        }
      };
      window.addEventListener('keydown', forwardDesktopShortcut, true);
      window.addEventListener('keyup', forwardDesktopShortcut, true);
    }

    document.addEventListener('contextmenu', function (e) {
      e.preventDefault();
    });

    editorApp.on('resize', (width, height) => {
      editor.resize(width, height);
    });

    editorApp.on('tick', () => {
      editor.update(device.frameInfo.elapsedFrame);
      editor.render();
      // Serve queued screenshot requests in the same JS task as the frame's
      // final draw. The editor registers no Engine renderables, so
      // editor.render() above is the last draw of this frame; if that ever
      // changes, move this flush to a post-frame hook.
      flushPendingCaptures(device.canvas as HTMLCanvasElement);
    });

    document.getElementById('zephyr-loading')?.remove();
    if (!headless) {
      // Start rendering before opening a project. Project/plugin initialization
      // is asynchronous; keeping the frame loop alive lets the welcome page or
      // project progress dialog provide immediate feedback instead of a black
      // canvas during startup.
      editorApp.run();
    }

    if (project) {
      if (remote) {
        await editor.openRemoteProject(project);
      } else {
        await editor.openProject(project);
      }
    }
    if (!headless) {
      return;
    }
  } else if (playOptions) {
    // The play session renders the frames itself: in step mode only when asked to
    document.getElementById('zephyr-loading')?.remove();
    runPlaySession(
      editorApp,
      playOptions,
      previewScene ?? settings!.startupScene ?? '',
      settings!.startupScript ?? ''
    );
    return;
  } else if (headless) {
    // One-shot headless capture: await startup (scene graph + attached runtime
    // scripts ready), render exactly N deterministic frames via stepFrame(),
    // then report the capture back to the Electron main process. The run loop
    // is intentionally never started.
    window.removeEventListener('error', onHeadlessBootError);
    window.removeEventListener('unhandledrejection', onHeadlessBootRejection);
    try {
      await getEngine().startup(previewScene ?? settings!.startupScene, settings!.startupScript);
      const result = await runHeadlessCapture(editorApp, {
        frames: headlessFrames,
        fixedDt: headlessFixedDt
      });
      await window.zephyrEditorDesktop?.headless?.reportResult({ ok: true, ...result });
    } catch (err) {
      const error = err instanceof Error ? (err.stack ?? err.message) : String(err);
      await window.zephyrEditorDesktop?.headless?.reportResult({ ok: false, error });
    }
    return;
  } else {
    // `?recordPSO` records the pipelines of the preview into the project, from before the
    // first frame: render bundles replay their draws without asking for pipelines again
    if (recordPipelines) {
      await PipelineRecordingSession.start(editorApp, ProjectService.VFS, recordProfile);
    }
    // Loads as a build does: splash screen, recorded pipelines and assets first; a failed
    // startup leaves the loading screen up showing the error
    void startPreview(editorApp, ProjectService.VFS, settings!, previewScene);
  }
  if (headless) {
    // Persistent headless (hidden window): rAF never fires for windows that
    // were never shown (~1Hz fallback), so pace the frame loop with timers
    // instead. backgroundThrottling:false keeps timers running at full speed
    // in hidden windows, and stepFrame() preserves the exact
    // beginFrame/frame/endFrame sequence of the regular run loop.
    const stepMs = 1000 / 60;
    // Nothing paces a hidden window to the GPU: without a bound, frames queue up
    // whenever the GPU falls behind, and a screenshot waits for all of them
    if (getDevice().maxFramesInFlight === 0) {
      getDevice().maxFramesInFlight = 2;
    }
    const loop = () => {
      editorApp.stepFrame();
      window.setTimeout(loop, stepMs);
    };
    loop();
  } else {
    // The editor-mode frame loop starts before project loading above. Preview
    // mode still starts here after its startup scene has been initialized.
    editorApp.run();
  }
});
