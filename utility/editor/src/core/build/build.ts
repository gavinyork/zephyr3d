import type * as TS from 'typescript';
import { rollup } from '@rollup/browser';
import { vfsAndUrlPlugin } from './plugins/vfsurl';
import { tsTranspilePlugin } from './plugins/tstranspile';
import type { VFS } from '@zephyr3d/base';
import { depsResolvePlugin } from './plugins/depresolve';
import { ProjectService } from '../services/project';
import { DEFAULT_SPLASH_BACKGROUND, generateIndexHTML, libDir, projectFileName } from './templates';
import { isAssetMetaPath, ASSET_MANIFEST_FILE, MESH_SDF_DIR, readZmshBinary } from '@zephyr3d/scene';
import { getVertexFormatSize } from '@zephyr3d/device';
import type { VertexAttribFormat } from '@zephyr3d/device';
import type { AssetManifest, AssetSourceKind } from '@zephyr3d/scene';
import { DerivedAssetService, getDerivedAssetKind } from '../services/derivedassets';
import { shipPipelineCache } from '../services/pipelinecache';
import { isScenePreloadPath, recordAllScenePreloads, shipScenePreloads } from '../services/assetpreload';
import { REDIRECTS_PATH } from '../services/assetreferences';
import { isAssistantCheckpointPath } from '../services/checkpoints';
import { minifyBuildScripts } from '../services/jsminify';
import type { ScriptMinifyReport } from '../services/jsminify';

function rewriteImports(code: string): string {
  const reStatic = /\b(?:import|export)\s+[^"']*?from\s+(['"])([^'"]+)\1/g;
  const reDynamic = /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g;

  const replaceAsync = (input: string, re: RegExp) => {
    let out = '';
    let last = 0;
    for (;;) {
      const m = re.exec(input);
      if (!m) {
        break;
      }
      out += input.slice(last, m.index);

      const quote = m[1];
      const spec = m[2];
      let replacement = spec;

      if ((spec.startsWith('./') || spec.startsWith('../')) && !spec.endsWith('.js')) {
        if (spec.endsWith('.ts')) {
          replacement = `${spec.slice(0, -3)}.js`;
        } else {
          replacement = `${spec}.js`;
        }
      }

      const replaced = m[0].replace(`${quote}${spec}${quote}`, `${quote}${replacement}${quote}`);
      out += replaced;
      last = m.index + m[0].length;
    }
    out += input.slice(last);
    return out;
  };

  let out = replaceAsync(code, reStatic);
  out = replaceAsync(out, reDynamic);
  return out;
}

function transpileTS(fileName: string, code: string) {
  const ts = (window as any).ts as typeof TS;
  if (!ts) {
    throw new Error('TypeScript runtime (window.ts) not found. Load typescript.js first.');
  }

  const res = ts.transpileModule(code, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.ESNext,
      sourceMap: true,
      inlineSources: true,
      experimentalDecorators: true,
      useDefineForClassFields: false
    },
    fileName
  });

  let out = res.outputText || '';
  if (res.sourceMapText) {
    const mapBase64 = btoa(unescape(encodeURIComponent(res.sourceMapText)));
    out += `\n//# sourceMappingURL=data:application/json;base64,${mapBase64}`;
  }
  out += `\n//# sourceURL=${fileName}`;
  return out;
}

// Decoders a bundled package fetches relative to its own module at runtime (KTX2
// transcoder, Draco); the editor's build places them beside its module copies
const RUNTIME_DECODERS: Record<string, { dir: string; files: string[] }> = {
  scene: { dir: 'basis', files: ['basis_transcoder.js', 'basis_transcoder.wasm', 'LICENSE'] },
  loaders: { dir: 'draco', files: ['draco_wasm_wrapper_gltf.js', 'draco_decoder_gltf.wasm', 'LICENSE'] },
  'physics-rapier': { dir: 'rapier', files: ['rapier_wasm3d_bg.wasm', 'LICENSE'] },
  navigation: { dir: 'recast', files: ['recast-navigation.wasm.wasm', 'nav_worker.js', 'LICENSE'] }
};

/** Engine packages only the projects that use them ship */
export type OptionalPackages = {
  /** `@zephyr3d/physics` and `@zephyr3d/physics-rapier` */
  physics: boolean;
  /** `@zephyr3d/navigation` */
  navigation: boolean;
};

// What uses each of them: its data in saved scenes and prefabs, its import in scripts
const OPTIONAL_PACKAGE_PATTERNS: Record<keyof OptionalPackages, { data: RegExp; script: RegExp }> = {
  physics: {
    data: /"ClassName"\s*:\s*"NodePhysics"/,
    script: /['"]@zephyr3d\/physics(?:-rapier)?['"]/
  },
  navigation: {
    data: /"ClassName"\s*:\s*"NavMeshVolume"/,
    script: /['"]@zephyr3d\/navigation['"]/
  }
};

/**
 * Which optional packages a build has to ship: those a scene or prefab holds data of, or a script
 * imports.
 */
export async function getUsedPackages(vfs: VFS): Promise<OptionalPackages> {
  const used: OptionalPackages = { physics: false, navigation: false };
  const names = Object.keys(used) as (keyof OptionalPackages)[];
  const files = await vfs.glob('assets/**/*', {
    includeHidden: true,
    includeDirs: false,
    includeFiles: true,
    recursive: true
  });
  for (const file of files) {
    if (
      file.type !== 'file' ||
      file.path.startsWith('/assets/@builtins/') ||
      isAssistantCheckpointPath(file.path)
    ) {
      continue;
    }
    const isData = file.path.endsWith('.zscn') || file.path.endsWith('.zprefab');
    const isScript = /\.(?:ts|js|mjs)$/.test(file.path);
    if (!isData && !isScript) {
      continue;
    }
    const content = (await vfs.readFile(file.path, { encoding: 'utf8' })) as string;
    for (const name of names) {
      const patterns = OPTIONAL_PACKAGE_PATTERNS[name];
      used[name] ||= (isData ? patterns.data : patterns.script).test(content);
    }
    if (names.every((name) => used[name])) {
      break;
    }
  }
  return used;
}

/**
 * Fetches a file the editor ships for builds (engine modules and decoders under ./modules). A
 * missing one fails the build: the development server answers an unknown path with the editor's
 * own page and status 200, which would otherwise land in the build as a broken module.
 */
async function fetchEditorModule(path: string) {
  const response = await fetch(`./modules/${path}`);
  const contentType = response.headers.get('content-type') ?? '';
  if (!response.ok || /text\/html/i.test(contentType)) {
    throw new Error(
      `The editor has no modules/${path}${response.ok ? '' : ` (HTTP ${response.status})`}; rebuild the editor`
    );
  }
  return response;
}

async function copyRuntimeDecoders(vfs: VFS, name: string, packageDir: string) {
  const decoders = RUNTIME_DECODERS[name];
  if (!decoders) {
    return;
  }
  for (const file of decoders.files) {
    const response = await fetchEditorModule(`${decoders.dir}/${file}`);
    await vfs.writeFile(vfs.join(packageDir, decoders.dir, file), await response.arrayBuffer(), {
      encoding: 'binary',
      create: true
    });
  }
}

async function getImportMap(
  vfs: VFS,
  distDir: string,
  writeDependencies: boolean,
  packages: OptionalPackages
) {
  const importMap: Record<string, string> = {};
  const depsDir = vfs.join(distDir, `${libDir}/deps`);
  if (writeDependencies) {
    await vfs.makeDirectory(depsDir, true);
  }
  for (const name of [
    'base',
    'device',
    'scene',
    'loaders',
    'imgui',
    'backend-webgl',
    'backend-webgpu',
    ...(packages.physics ? ['physics', 'physics-rapier'] : []),
    ...(packages.navigation ? ['navigation'] : [])
  ]) {
    const path = vfs.join(depsDir, `@zephyr3d/${name}/index.js`);
    if (writeDependencies) {
      const content = await (await fetchEditorModule(`zephyr3d_${name}.js`)).text();
      await vfs.writeFile(path, content, { encoding: 'utf8', create: true });
      await copyRuntimeDecoders(vfs, name, vfs.join(depsDir, `@zephyr3d/${name}`));
    }
    importMap[`@zephyr3d/${name}`] = `./${vfs.relative(path, distDir)}`;
  }
  if ((await vfs.exists(`/${libDir}/deps.lock.json`)) && (await vfs.exists(`/${libDir}/deps`))) {
    if (
      (await vfs.stat(`/${libDir}/deps.lock.json`)).isFile &&
      (await vfs.stat(`/${libDir}/deps`)).isDirectory
    ) {
      const content = (await vfs.readFile(`/${libDir}/deps.lock.json`, { encoding: 'utf8' })) as string;
      const packages = JSON.parse(content) as { dependencies: Record<string, { entry: string }> };
      for (const k of Object.keys(packages.dependencies)) {
        importMap[k] = packages.dependencies[k].entry;
      }
      if (writeDependencies) {
        await vfs.copyFile(`/${libDir}/deps.lock.json`, `/dist/${libDir}/deps.lock.json`);
        await vfs.copyFileEx(`/${libDir}/deps/**/*`, depsDir, { cwd: `/${libDir}/deps` });
      }
    }
  }
  return { imports: importMap };
}

/** Per-asset line of the build report, for assets the pipeline may compress */
export interface BuildAssetReport {
  kind: AssetSourceKind;
  path: string;
  shipped: string;
  sourceBytes: number;
  shippedBytes: number;
  /** Texture dimensions of a shipped KTX2, 0 otherwise */
  width: number;
  height: number;
  /** Vertex buffer bytes on the GPU of a mesh before and after compression, 0 for textures */
  gpuBytesBefore?: number;
  gpuBytesAfter?: number;
  /** Set when the asset had to ship uncompressed although settings asked for compression */
  error?: string;
}

function ktx2Dimensions(data: ArrayBuffer) {
  // KTX2 header: 12-byte identifier, vkFormat, typeSize, then pixelWidth/pixelHeight
  const view = new DataView(data);
  return data.byteLength >= 28 ? { width: view.getUint32(20, true), height: view.getUint32(24, true) } : null;
}

/** Vertex buffer sizes on the GPU of a source .zmsh and of its compressed copy */
async function meshGpuBytes(vfs: VFS, sourcePath: string, derived: ArrayBuffer) {
  try {
    const { header } = readZmshBinary(derived);
    const strideAfter = header.attributes.reduce((n, a) => n + getVertexFormatSize(a.format), 0);
    const source = JSON.parse((await vfs.readFile(sourcePath, { encoding: 'utf8' })) as string);
    const formats = Object.values(source.data.vertices as Record<string, { format: VertexAttribFormat }>);
    const strideBefore = formats.reduce((n, v) => n + getVertexFormatSize(v.format), 0);
    return {
      gpuBytesBefore: header.vertexCount * strideBefore,
      gpuBytesAfter: header.vertexCount * strideAfter
    };
  } catch {
    return null;
  }
}

/**
 * Ships a texture, mesh or audio file: its derived copy (KTX2, binary .zmsh, Ogg Opus) under a
 * content-hashed name next to where the source was, or the source itself when
 * it is not compressed. Returns the shipped path, which goes into the manifest
 * when it differs from the source.
 */
async function shipDerivedAsset(
  vfs: VFS,
  distDir: string,
  path: string,
  kind: AssetSourceKind,
  report: BuildAssetReport[]
) {
  const sourceBytes = (await vfs.stat(path)).size;
  let derived: string | null = null;
  let error: string | undefined;
  try {
    derived = await DerivedAssetService.getDerivedFile(path);
  } catch (err) {
    error = String(err);
    console.warn(`Shipping ${path} uncompressed: ${error}`);
  }
  if (!derived) {
    await vfs.copyFile(path, vfs.join(distDir, path), { overwrite: true });
    report.push({
      kind,
      path,
      shipped: path,
      sourceBytes,
      shippedBytes: sourceBytes,
      width: 0,
      height: 0,
      error
    });
    return path;
  }
  const data = (await vfs.readFile(derived, { encoding: 'binary' })) as ArrayBuffer;
  const hash = derived.slice(derived.lastIndexOf('/') + 1, derived.lastIndexOf('.')).slice(0, 8);
  const stem = path.slice(0, path.lastIndexOf('.'));
  const shipped = `${stem}.${hash}${derived.slice(derived.lastIndexOf('.'))}`;
  await vfs.writeFile(vfs.join(distDir, shipped), data, { encoding: 'binary', create: true });
  const size = kind === 'texture' ? ktx2Dimensions(data) : null;
  const gpu = kind === 'primitive' ? await meshGpuBytes(vfs, path, data) : null;
  report.push({
    ...gpu,
    kind,
    path,
    shipped,
    sourceBytes,
    shippedBytes: data.byteLength,
    width: size?.width ?? 0,
    height: size?.height ?? 0
  });
  return shipped;
}

/** Specifier of a static import (`import 'x'`, `import a from 'x'`) or re-export (`export * from 'x'`) */
const STATIC_IMPORT_RE =
  /^[ \t]*(?:import\s*(['"])([^'"\n]+)\1|(?:import|export)\b[^'";]*?\bfrom\s*(['"])([^'"\n]+)\3)/gm;

/**
 * Collects the static module graph of the build starting at index.js, as
 * page-relative URLs. Without preloading, the browser only learns of a module
 * after parsing the one importing it, so engine modules download one level of
 * the graph at a time.
 */
async function collectStaticModules(vfs: VFS, distDir: string, imports: Record<string, string>) {
  const urls: string[] = [];
  const queue = ['./index.js'];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const url = queue.shift()!;
    urls.push(url);
    const path = vfs.normalizePath(vfs.join(distDir, url));
    if (!/^\.\.?\//.test(url) || !(await vfs.exists(path))) {
      continue;
    }
    const code = (await vfs.readFile(path, { encoding: 'utf8' })) as string;
    for (const m of code.matchAll(STATIC_IMPORT_RE)) {
      const spec = m[2] ?? m[4];
      const dep = imports[spec]
        ? imports[spec]
        : spec.startsWith('./') || spec.startsWith('../')
          ? `./${vfs.relative(vfs.normalizePath(vfs.join(vfs.dirname(path), spec)), distDir)}`
          : null;
      if (dep && !seen.has(dep)) {
        seen.add(dep);
        queue.push(dep);
      }
    }
  }
  return urls;
}

/**
 * Head markup preloading the modules index.js needs, so they all download in
 * parallel with the page. The rendering backend is imported dynamically once
 * index.js runs; a small script preloads the one it is going to pick, using the
 * same order (WebGPU, then WebGL) on the RHIs the project targets.
 */
async function generateModulePreloads(
  vfs: VFS,
  distDir: string,
  imports: Record<string, string>,
  preferredRHI: string[]
) {
  const links = (await collectStaticModules(vfs, distDir, imports)).map(
    (url) => `<link rel="modulepreload" href="${encodeURI(url)}" />`
  );
  const rhi = preferredRHI.map((val) => val.toLowerCase());
  const webgpu = rhi.includes('webgpu') ? imports['@zephyr3d/backend-webgpu'] : null;
  const webgl = rhi.some((val) => val.startsWith('webgl')) ? imports['@zephyr3d/backend-webgl'] : null;
  if (webgpu || webgl) {
    links.push(`<script>
  (() => {
    const webgpu = ${JSON.stringify(webgpu ?? null)};
    const webgl = ${JSON.stringify(webgl ?? null)};
    const href = webgpu && navigator.gpu ? webgpu : webgl;
    if (href) {
      const link = document.createElement('link');
      link.rel = 'modulepreload';
      link.href = href;
      document.head.appendChild(link);
    }
  })();
</script>`);
  }
  return links.join('\n');
}

export async function buildForEndUser(options: {
  input: string | string[] | Record<string, string>;
  distDir?: string;
  alias?: Record<string, string>;
  sourcemap?: boolean | 'inline' | 'hidden';
  format?: 'es' | 'iife' | 'umd' | 'cjs';
  /** Optional packages to ship; see {@link getUsedPackages}. */
  packages: OptionalPackages;
  /** Minify the JavaScript of the build; see {@link minifyBuildScripts}. */
  minify?: boolean;
  onProgress?: (message: string, current: number, total: number) => void;
}) {
  const {
    input,
    distDir = '/dist',
    alias = {},
    sourcemap = false,
    format = 'es',
    packages,
    onProgress
  } = options;
  const vfs = ProjectService.VFS;

  const bundle = await rollup({
    input,
    plugins: [
      vfsAndUrlPlugin(vfs, { vfsRoot: '/', distDir, alias }),
      depsResolvePlugin(vfs, '/'),
      tsTranspilePlugin({ compilerOptions: { sourceMap: sourcemap !== false } })
    ]
  });

  const { output } = await bundle.generate({
    format,
    sourcemap,
    entryFileNames: 'index.js',
    chunkFileNames: 'assets/chunk-[hash].js',
    assetFileNames: 'assets/[name]-[hash][extname]'
  });

  await bundle.close();

  // What each scene fetches while it loads, recorded again from the saved scenes, so the
  // build's loading screen can load it first with a known total
  const preloadLists = await recordAllScenePreloads(vfs, onProgress);

  // copy asset files to dist
  const assetFileList = await vfs.glob('assets/**/*', {
    includeHidden: true,
    includeDirs: false,
    includeFiles: true,
    recursive: true
  });
  // .zmeta sidecars only steer the editor's asset pipeline and are not shipped
  const precompilePipelines =
    (await ProjectService.getCurrentProjectSettings()).precompilePipelines !== false;
  const assetFiles = assetFileList.filter(
    (path) =>
      path.type === 'file' &&
      !isAssetMetaPath(path.path) &&
      // In the manifest
      path.path !== REDIRECTS_PATH &&
      // Shipped below with the sizes of the shipped files
      !isScenePreloadPath(path.path) &&
      // Editor state, not the project's
      !isAssistantCheckpointPath(path.path)
  );
  const manifest: Required<AssetManifest> = {
    version: 1,
    textures: {},
    primitives: {},
    audio: {},
    meshSDFs: [],
    redirects: Object.fromEntries(vfs.redirects?.entries() ?? [])
  };
  const manifestTables: Record<AssetSourceKind, Record<string, string>> = {
    texture: manifest.textures,
    primitive: manifest.primitives,
    audio: manifest.audio
  };
  const assetReport: BuildAssetReport[] = [];
  for (let i = 0; i < assetFiles.length; i++) {
    const file = assetFiles[i];
    onProgress?.(`Packaging ${file.path}`, i, assetFiles.length);
    const kind = getDerivedAssetKind(file.path);
    if (kind && !file.path.startsWith('/assets/@builtins/')) {
      const shipped = await shipDerivedAsset(vfs, distDir, file.path, kind, assetReport);
      if (shipped !== file.path) {
        manifestTables[kind][file.path] = shipped;
      }
      continue;
    }
    const isTS = file.path.endsWith('.ts');
    if (file.path.startsWith(`${MESH_SDF_DIR}/`) && file.path.endsWith('.zsdf')) {
      manifest.meshSDFs.push(file.path);
    }
    let content = await vfs.readFile(file.path, { encoding: isTS ? 'utf8' : 'binary' });
    let path = file.path;
    if (isTS) {
      content = transpileTS(file.path, rewriteImports(content as string));
      path = `${path.slice(0, -3)}.js`;
    }
    await vfs.writeFile(vfs.join(distDir, path), content, {
      create: true,
      encoding: isTS ? 'utf8' : 'binary'
    });
  }

  onProgress?.('Writing runtime', assetFiles.length, assetFiles.length);
  // Written even when nothing is compressed: without its list of baked mesh fields,
  // the player asks the server for the field of every mesh in a scene field
  await vfs.writeFile(vfs.join(distDir, ASSET_MANIFEST_FILE), JSON.stringify(manifest, null, 2), {
    encoding: 'utf8',
    create: true
  });
  // Writes the engine modules and the project's packages into the build, so it comes before minifying
  const importMap = await getImportMap(vfs, distDir, true, packages);
  // Before the preload lists, which hold the size of every file a scene loads, scripts included
  const scriptReport: ScriptMinifyReport | null = options.minify
    ? await minifyBuildScripts(vfs, distDir, onProgress)
    : null;
  if (precompilePipelines) {
    await shipPipelineCache(vfs, distDir);
  }
  await shipScenePreloads(vfs, distDir, preloadLists, {
    ...manifest.textures,
    ...manifest.primitives,
    ...manifest.audio
  });

  const settings = await ProjectService.getCurrentProjectSettings();
  // The page and the loading screen use these before the redirects are read
  for (const key of ['favicon', 'startupScene', 'startupScript', 'uiTheme'] as const) {
    if (settings[key]) {
      settings[key] = vfs.resolvePath(settings[key]);
    }
  }
  settings.languages = settings.languages?.map((path) => vfs.resolvePath(path));
  const info = await ProjectService.getCurrentProjectInfo();
  const favicon = settings.favicon
    ? `<link rel="icon" type="${vfs.guessMIMEType(settings.favicon)}" href=".${settings.favicon}" />`
    : '';
  let htmlContent = generateIndexHTML({
    title: settings.title ?? info.name,
    head: favicon,
    splash: settings.defaultSplash !== false,
    splashBackground: settings.splashBackground ?? DEFAULT_SPLASH_BACKGROUND
  });
  htmlContent = htmlContent.replace('</body>', `  <script type="module" src="./index.js"></script>\n</body>`);
  // Module preloads must follow the import map, which a module load freezes
  const preloads = await generateModulePreloads(vfs, distDir, importMap.imports, settings.preferredRHI ?? []);
  htmlContent = htmlContent.replace(
    '</head>',
    `<script type="importmap">\n${JSON.stringify(importMap, null, 2)}\n</script>\n${preloads}\n</head>`
  );
  await vfs.writeFile(vfs.join(distDir, 'index.html'), htmlContent, {
    encoding: 'utf8',
    create: true
  });

  await vfs.writeFile(vfs.join(distDir, projectFileName), JSON.stringify(settings, null, 2), {
    encoding: 'utf8',
    create: true
  });

  return { distDir, output, assetReport, scriptReport };
}
