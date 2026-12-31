/**
 * Project settings and builds over MCP: project_get_settings, project_set_settings and
 * project_build, which builds the project into its dist folder and on the desktop runs the build
 * in a hidden window to report whether its startup scene comes up and what it logged.
 */
import type { Editor } from '../core/editor';
import { ProjectService, type ProjectSettings } from '../core/services/project';
import { ElectronFS } from '../core/services/electronfs';
import { getDesktopAPI, type DesktopBuildCheckMessage } from '../core/services/desktop';

/** Render scales the project settings take; 0 follows the device pixel ratio */
const RENDER_SCALES = [0, 1, 1.25, 1.5, 2];
const RHI_NAMES: Record<string, string> = { webgpu: 'WebGPU', webgl2: 'WebGL2', webgl: 'WebGL2' };
const SCRIPT_EXTENSIONS = ['.ts', '.js'];
const TOUCH_CONTROLS = ['auto', 'always', 'never'];
const AUDIO_UNLOCK_PROMPTS = ['auto', 'always', 'never'];

/** Project settings as the tools name them */
function describeSettings(settings: ProjectSettings) {
  return {
    title: settings.title ?? '',
    favicon: settings.favicon ?? '',
    startup_scene: settings.startupScene ?? '',
    startup_script: settings.startupScript ?? '',
    ui_theme: settings.uiTheme ?? '',
    touch_controls: settings.touchControls ?? 'auto',
    languages: [...(settings.languages ?? [])],
    default_splash: settings.defaultSplash !== false,
    splash_background: settings.splashBackground ?? '',
    audio_unlock_prompt: settings.audioUnlockPrompt ?? 'auto',
    preferred_rhi: [...(settings.preferredRHI ?? [])],
    enable_msaa: !!settings.enableMSAA,
    render_scale: settings.renderScale ?? 0,
    precompile_pipelines: settings.precompilePipelines !== false,
    morph_target_limit: settings.morphTargetLimit ?? null,
    active_morph_target_limit: settings.activeMorphTargetLimit ?? null,
    skin_influence_limit: settings.skinInfluenceLimit ?? null,
    build: {
      minify: !!settings.build?.minify,
      debug_overlay_hotkey: settings.build?.debugOverlayHotkey ?? ''
    },
    // An array: package names are not keys the bridge may rewrite
    dependencies: Object.entries(settings.dependencies ?? {}).map(([name, version]) => ({ name, version }))
  };
}

export async function getProjectSettingsTool(editor: Editor) {
  if (!editor.currentProject) {
    return { settings: null, err: 'No project is open; open or create a project first' };
  }
  return { settings: describeSettings(await editor.getProjectSettings()), err: null };
}

/** Checks an asset path setting: '' clears it, otherwise the file must exist with one of the extensions */
async function assetPathSetting(name: string, value: unknown, extensions: string[]) {
  if (typeof value !== 'string') {
    throw new Error(`${name} must be a string, '' to clear it`);
  }
  const path = value.trim();
  if (!path) {
    return '';
  }
  if (!path.startsWith('/assets/')) {
    throw new Error(`${name} must be a path under /assets, got ${path}`);
  }
  if (extensions.length > 0 && !extensions.some((ext) => path.toLowerCase().endsWith(ext))) {
    throw new Error(`${name} must end with ${extensions.join(' or ')}, got ${path}`);
  }
  if (!(await ProjectService.VFS.exists(path))) {
    throw new Error(`${name}: file not found: ${path}`);
  }
  return path;
}

function booleanSetting(name: string, value: unknown) {
  if (typeof value !== 'boolean') {
    throw new Error(`${name} must be true or false`);
  }
  return value;
}

function limitSetting(name: string, value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a whole number of at least 0`);
  }
  return value;
}

/**
 * Changes the given project settings and leaves the others as they are. Nothing changes when
 * one of them is invalid.
 */
export async function setProjectSettingsTool(editor: Editor, params: any) {
  if (!editor.currentProject) {
    return { settings: null, changed: [], err: 'No project is open; open or create a project first' };
  }
  if (editor.isProjectReadOnly()) {
    return { settings: null, changed: [], err: 'The project is read-only' };
  }
  const settings = await editor.getProjectSettings();
  const changed: string[] = [];
  const has = (key: string) => params?.[key] !== undefined && params?.[key] !== null;
  try {
    if (has('title')) {
      if (typeof params.title !== 'string') {
        throw new Error("title must be a string, '' for the project name");
      }
      settings.title = params.title.trim() || undefined;
      changed.push('title');
    }
    if (has('favicon')) {
      settings.favicon = (await assetPathSetting('favicon', params.favicon, [])) || undefined;
      changed.push('favicon');
    }
    if (has('startup_scene')) {
      settings.startupScene =
        (await assetPathSetting('startup_scene', params.startup_scene, ['.zscn'])) || undefined;
      changed.push('startup_scene');
    }
    if (has('startup_script')) {
      settings.startupScript =
        (await assetPathSetting('startup_script', params.startup_script, SCRIPT_EXTENSIONS)) || undefined;
      changed.push('startup_script');
    }
    if (has('ui_theme')) {
      settings.uiTheme = (await assetPathSetting('ui_theme', params.ui_theme, ['.ztheme'])) || undefined;
      changed.push('ui_theme');
    }
    if (has('touch_controls')) {
      if (!TOUCH_CONTROLS.includes(params.touch_controls)) {
        throw new Error(`touch_controls must be one of ${TOUCH_CONTROLS.join(', ')}`);
      }
      settings.touchControls = params.touch_controls === 'auto' ? undefined : params.touch_controls;
      changed.push('touch_controls');
    }
    if (has('default_splash')) {
      settings.defaultSplash = booleanSetting('default_splash', params.default_splash);
      changed.push('default_splash');
    }
    if (has('splash_background')) {
      const color = String(params.splash_background).trim();
      if (!/^#[0-9a-f]{6}$/i.test(color)) {
        throw new Error(`splash_background must be a #rrggbb color, got ${params.splash_background}`);
      }
      settings.splashBackground = color;
      changed.push('splash_background');
    }
    if (has('audio_unlock_prompt')) {
      if (!AUDIO_UNLOCK_PROMPTS.includes(params.audio_unlock_prompt)) {
        throw new Error(`audio_unlock_prompt must be one of ${AUDIO_UNLOCK_PROMPTS.join(', ')}`);
      }
      settings.audioUnlockPrompt =
        params.audio_unlock_prompt === 'auto' ? undefined : params.audio_unlock_prompt;
      changed.push('audio_unlock_prompt');
    }
    if (has('preferred_rhi')) {
      const list = Array.isArray(params.preferred_rhi) ? params.preferred_rhi : [params.preferred_rhi];
      const rhi: string[] = [];
      for (const item of list) {
        const name = RHI_NAMES[String(item).trim().toLowerCase()];
        if (!name) {
          throw new Error(`preferred_rhi takes WebGPU and WebGL2, got ${item}`);
        }
        if (!rhi.includes(name)) {
          rhi.push(name);
        }
      }
      if (rhi.length === 0) {
        throw new Error('preferred_rhi needs at least one of WebGPU and WebGL2');
      }
      settings.preferredRHI = rhi;
      changed.push('preferred_rhi');
    }
    if (has('enable_msaa')) {
      settings.enableMSAA = booleanSetting('enable_msaa', params.enable_msaa);
      changed.push('enable_msaa');
    }
    if (has('render_scale')) {
      const scale = Number(params.render_scale);
      if (!RENDER_SCALES.includes(scale)) {
        throw new Error(`render_scale takes ${RENDER_SCALES.join(', ')}, got ${params.render_scale}`);
      }
      settings.renderScale = scale;
      changed.push('render_scale');
    }
    if (has('precompile_pipelines')) {
      settings.precompilePipelines = booleanSetting('precompile_pipelines', params.precompile_pipelines);
      changed.push('precompile_pipelines');
    }
    if (has('morph_target_limit')) {
      settings.morphTargetLimit = limitSetting('morph_target_limit', params.morph_target_limit);
      changed.push('morph_target_limit');
    }
    if (has('active_morph_target_limit')) {
      settings.activeMorphTargetLimit = limitSetting(
        'active_morph_target_limit',
        params.active_morph_target_limit
      );
      changed.push('active_morph_target_limit');
    }
    if (has('skin_influence_limit')) {
      settings.skinInfluenceLimit = limitSetting('skin_influence_limit', params.skin_influence_limit);
      changed.push('skin_influence_limit');
    }
    if (has('build')) {
      const build = params.build;
      if (typeof build !== 'object' || Array.isArray(build)) {
        throw new Error('build must be an object of { minify, debug_overlay_hotkey }');
      }
      settings.build = { ...settings.build };
      if (build.minify !== undefined) {
        settings.build.minify = booleanSetting('build.minify', build.minify);
        changed.push('build.minify');
      }
      if (build.debug_overlay_hotkey !== undefined) {
        if (typeof build.debug_overlay_hotkey !== 'string') {
          throw new Error("build.debug_overlay_hotkey must be a KeyboardEvent.key such as 'F3', '' for none");
        }
        settings.build.debugOverlayHotkey = build.debug_overlay_hotkey.trim() || undefined;
        changed.push('build.debug_overlay_hotkey');
      }
    }
  } catch (err) {
    return { settings: null, changed: [], err: err instanceof Error ? err.message : `${err}` };
  }
  if (changed.length > 0) {
    await editor.saveProjectSettings(settings);
  }
  return { settings: describeSettings(await editor.getProjectSettings()), changed, err: null };
}

/** Joins a name to a directory path on disk, with the separator the path uses */
function joinDiskPath(dir: string, name: string) {
  const separator = dir.includes('\\') ? '\\' : '/';
  return `${dir.replace(/[\\/]+$/, '')}${separator}${name}`;
}

/** Most messages of each kind a build check reports */
const MAX_CHECK_MESSAGES = 20;
const MAX_MESSAGE_LENGTH = 1000;

function trimMessages(list: DesktopBuildCheckMessage[] | undefined) {
  return (list ?? []).slice(0, MAX_CHECK_MESSAGES).map((entry) => ({
    message:
      entry.message.length > MAX_MESSAGE_LENGTH
        ? `${entry.message.slice(0, MAX_MESSAGE_LENGTH)}...`
        : entry.message,
    source: entry.source,
    line: entry.line
  }));
}

/**
 * Builds the project into /dist with the build options of the project settings, overridden by
 * `minify`, and runs the build to check it unless `check` is false.
 *
 * @param savedScene - The open scene, when it was saved for the build
 */
export async function buildProjectTool(editor: Editor, params: any, savedScene: string | null) {
  const settings = await editor.getProjectSettings();
  if (!settings.startupScene && !settings.startupScript) {
    return {
      err: 'The project has no startup scene or startup script to build from; set startup_scene with project_set_settings'
    };
  }
  const vfs = ProjectService.VFS;
  if (vfs.readOnly) {
    return { err: 'The project is read-only; it cannot be built' };
  }
  const options = {
    ...settings.build,
    openDistFolder: false,
    ...(typeof params?.minify === 'boolean' ? { minify: params.minify } : {})
  };
  const begin = performance.now();
  const build = await editor.buildProjectToDist(undefined, options);
  if (!build) {
    return { err: 'The project has no startup scene or startup script to build from' };
  }
  const buildMs = Math.round(performance.now() - begin);
  let files = 0;
  let bytes = 0;
  try {
    const entries = await vfs.glob('/dist/**/*', {
      includeHidden: true,
      includeDirs: false,
      includeFiles: true,
      recursive: true
    });
    for (const entry of entries) {
      if (entry.type === 'file') {
        files++;
        bytes += entry.size ?? 0;
      }
    }
  } finally {
    build.release();
  }
  const info = await ProjectService.getCurrentProjectInfo();
  const result: Record<string, unknown> = {
    dist: '/dist',
    distPath: info?.path ? joinDiskPath(info.path, 'dist') : null,
    startupScene: settings.startupScene ?? null,
    startupScript: settings.startupScript ?? null,
    savedScene,
    files,
    bytes,
    buildMs,
    minified: !!options.minify,
    assetSummary: build.report?.summary ?? null,
    scriptSummary: build.scriptSummary || null,
    scriptsNotMinified: (build.scriptReport?.failed ?? []).map((f) => ({ path: f.path, error: f.error })),
    check: null,
    checkSkipped: null,
    err: null
  };
  if (params?.check === false) {
    result.checkSkipped = 'check is false';
    return result;
  }
  const checker = getDesktopAPI()?.build;
  if (!checker || !(vfs instanceof ElectronFS)) {
    result.checkSkipped = 'Builds are only checked in the desktop editor';
    return result;
  }
  const check = await checker.check({
    scope: vfs.desktopScope,
    timeoutMs: Number(params?.check_timeout_ms) > 0 ? Number(params.check_timeout_ms) : 60000,
    width: Number(params?.width) || 1280,
    height: Number(params?.height) || 720
  });
  if (check.err) {
    result.checkSkipped = check.err;
    return result;
  }
  result.check = {
    // The engine logs what fails to load and goes on: a build that starts can still be broken
    ok:
      check.status === 'started' &&
      (check.errors?.length ?? 0) === 0 &&
      (check.missingFiles?.length ?? 0) === 0,
    status: check.status,
    startedMs: check.startedMs ?? null,
    elapsedMs: check.elapsedMs ?? null,
    startupMessage: check.startupMessage ?? null,
    crashReason: check.crashReason ?? null,
    loadFailure: check.loadFailure ?? null,
    errorCount: check.errors?.length ?? 0,
    warningCount: check.warnings?.length ?? 0,
    errors: trimMessages(check.errors),
    warnings: trimMessages(check.warnings),
    missingFiles: check.missingFiles ?? []
  };
  return result;
}
