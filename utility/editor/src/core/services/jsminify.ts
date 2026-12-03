import type { VFS } from '@zephyr3d/base';
import { DERIVED_CACHE_ROOT } from './derivedassets';
import type { JSMinifyRequest, JSMinifyResponse } from '../../workers/js_minify';

/**
 * Minifies the JavaScript of a build, for Build Project's "Minify JavaScript".
 *
 * Every ES module of the build is minified with terser in workers: the bundled entry, the engine
 * modules and the project's scripts. Classic scripts are left as they are; the only ones a build
 * holds are Emscripten glue (the Basis and Draco decoders), minified already and fragile about
 * their globals. Results are cached in the project by the content they were made from, so the
 * engine modules, the bulk of it, are minified once and every later build reuses them.
 */

/** Changes whenever the minifier or its options do, which retires every cached result */
const MINIFIER_ID = 'terser-5;module;es2020;keep_classnames;comments=some;v1';
const CACHE_DIR = `${DERIVED_CACHE_ROOT}/minified`;
/** Average line length past which a file is taken as minified already */
const MINIFIED_LINE_LENGTH = 400;

export type ScriptMinifyReport = {
  /** JavaScript files in the build */
  files: number;
  /** Minified, by the minifier or from the cache */
  minified: number;
  /** Of those, taken from the cache */
  cached: number;
  /** Left as they were: classic scripts and files minified already */
  skipped: number;
  /** Failed to minify, shipped as they were */
  failed: { path: string; error: string }[];
  /** Bytes of JavaScript before and after */
  sourceBytes: number;
  shippedBytes: number;
};

/** One line on the scripts of a build, for the build report */
export function summarizeScriptReport(report: ScriptMinifyReport) {
  const mb = (bytes: number) => `${(bytes / (1 << 20)).toFixed(1)} MB`;
  const failed = report.failed.length > 0 ? `, ${report.failed.length} failed (see the console)` : '';
  return (
    `JavaScript: ${mb(report.sourceBytes)} -> ${mb(report.shippedBytes)}, ` +
    `${report.minified} of ${report.files} files minified (${report.cached} from the cache)${failed}`
  );
}

/** Whether a script is an ES module that is not minified yet */
export function isMinifiableScript(code: string): boolean {
  if (!/^\s*(?:import|export)\b/m.test(code)) {
    return false;
  }
  let lines = 1;
  for (let i = code.indexOf('\n'); i >= 0; i = code.indexOf('\n', i + 1)) {
    lines++;
  }
  return code.length / lines < MINIFIED_LINE_LENGTH;
}

async function sha1Hex(text: string) {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const byteLength = (text: string) => new Blob([text]).size;

/** One worker running one minification at a time; replaced when it crashes */
class MinifyWorker {
  private worker: Worker | null = null;
  private nextId = 1;

  minify(code: string): Promise<string> {
    this.worker ??= new Worker(new URL('../../workers/js_minify.ts', import.meta.url), { type: 'module' });
    const worker = this.worker;
    const id = this.nextId++;
    return new Promise<string>((resolve, reject) => {
      worker.onmessage = (e: MessageEvent<JSMinifyResponse>) => {
        if (e.data.id !== id) {
          return;
        }
        if (e.data.type === 'result') {
          resolve(e.data.code ?? '');
        } else {
          reject(new Error(e.data.message));
        }
      };
      worker.onerror = (e) => {
        this.terminate();
        reject(new Error(e.message || 'The minifier worker crashed'));
      };
      worker.postMessage({ id, code } satisfies JSMinifyRequest);
    });
  }

  terminate() {
    this.worker?.terminate();
    this.worker = null;
  }
}

/**
 * Minifies, in place, the JavaScript files under a build folder.
 *
 * @param vfs - File system holding the build and, unless read-only, the cache
 * @param distDir - Build folder
 * @param onProgress - Called as files are done
 */
export async function minifyBuildScripts(
  vfs: VFS,
  distDir: string,
  onProgress?: (message: string, current: number, total: number) => void
): Promise<ScriptMinifyReport> {
  const report: ScriptMinifyReport = {
    files: 0,
    minified: 0,
    cached: 0,
    skipped: 0,
    failed: [],
    sourceBytes: 0,
    shippedBytes: 0
  };
  const entries = await vfs.glob(vfs.join(distDir, '**/*'), {
    includeHidden: true,
    includeDirs: false,
    includeFiles: true,
    recursive: true
  });
  const tasks: { path: string; code: string; bytes: number }[] = [];
  for (const entry of entries) {
    if (entry.type !== 'file' || !/\.m?js$/i.test(entry.path)) {
      continue;
    }
    const code = (await vfs.readFile(entry.path, { encoding: 'utf8' })) as string;
    const bytes = byteLength(code);
    report.files++;
    report.sourceBytes += bytes;
    if (isMinifiableScript(code)) {
      tasks.push({ path: entry.path, code, bytes });
    } else {
      report.skipped++;
      report.shippedBytes += bytes;
    }
  }
  // Largest first, so the big engine modules are not left for the end with the other workers idle
  tasks.sort((a, b) => b.bytes - a.bytes);
  const cacheable = !vfs.readOnly;
  if (cacheable && tasks.length > 0) {
    await vfs.makeDirectory(CACHE_DIR, true);
  }
  const workerCount = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 2) - 1));
  const workers = Array.from({ length: Math.min(workerCount, tasks.length) }, () => new MinifyWorker());
  let next = 0;
  let done = 0;
  onProgress?.('Minifying JavaScript...', 0, tasks.length);
  try {
    await Promise.all(
      workers.map(async (worker) => {
        while (next < tasks.length) {
          const task = tasks[next++];
          let output = task.code;
          try {
            const cachePath = `${CACHE_DIR}/${await sha1Hex(`${MINIFIER_ID}\n${task.code}`)}.js`;
            if (cacheable && (await vfs.exists(cachePath))) {
              output = (await vfs.readFile(cachePath, { encoding: 'utf8' })) as string;
              report.cached++;
            } else {
              output = await worker.minify(task.code);
              if (cacheable) {
                await vfs.writeFile(cachePath, output, { encoding: 'utf8', create: true });
              }
            }
            await vfs.writeFile(task.path, output, { encoding: 'utf8', create: true });
            report.minified++;
          } catch (err) {
            output = task.code;
            const error = err instanceof Error ? err.message : String(err);
            report.failed.push({ path: task.path, error });
            console.warn(`Shipping ${task.path} unminified: ${error}`);
          }
          report.shippedBytes += output === task.code ? task.bytes : byteLength(output);
          done++;
          onProgress?.(`Minifying ${vfs.relative(task.path, distDir)}`, done, tasks.length);
        }
      })
    );
  } finally {
    for (const worker of workers) {
      worker.terminate();
    }
  }
  return report;
}
