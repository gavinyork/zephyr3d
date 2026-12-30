import type { GlyphFieldJob } from './kernel';
import { createGlyphFieldKernel } from './kernel';
import { runGlyphFieldJob } from './generator';

type Texels = Uint8Array<ArrayBuffer>;

type PendingJob = {
  job: GlyphFieldJob;
  resolve: (texels: Texels) => void;
  reject: (err: Error) => void;
};

type GlyphWorker = {
  worker: Worker;
  jobs: Map<number, PendingJob>;
};

/** Time the main thread works on glyphs before it lets other tasks run */
const MAIN_THREAD_BUDGET_MS = 4;

/**
 * Computes glyph distance fields in workers.
 *
 * Where workers cannot be created, because the environment has none or a content security policy
 * forbids them, the jobs run on the main thread, a few milliseconds at a time.
 *
 * @internal
 */
export class GlyphFieldQueue {
  private static _instance: GlyphFieldQueue | null = null;
  /** Null until the first job, empty when the main thread does the work */
  private _workers: GlyphWorker[] | null;
  private _scriptUrl: string;
  private readonly _mainThreadTasks: (() => void)[];
  private _mainThreadScheduled: boolean;
  private _nextId: number;
  constructor() {
    this._workers = null;
    this._scriptUrl = '';
    this._mainThreadTasks = [];
    this._mainThreadScheduled = false;
    this._nextId = 1;
  }
  static get instance() {
    return (this._instance ??= new GlyphFieldQueue());
  }
  /**
   * Computes the RGBA8 texels of a job.
   *
   * @param createJob - Called later on the main thread, so that a text full of new glyphs does not
   * prepare all of them at once.
   */
  run(createJob: () => GlyphFieldJob): Promise<Texels> {
    return new Promise((resolve, reject) => {
      this.addMainThreadTask(() => {
        try {
          this.dispatch({ job: createJob(), resolve, reject });
        } catch (err) {
          reject(toError(err));
        }
      });
    });
  }
  /** Terminates the workers; jobs still running are finished on the main thread */
  dispose() {
    this.useMainThread();
    this._workers = null;
  }
  private dispatch(pending: PendingJob) {
    this._workers ??= this.createWorkers();
    if (this._workers.length === 0) {
      this.computeOnMainThread(pending);
      return;
    }
    const target = this._workers.reduce((a, b) => (b.jobs.size < a.jobs.size ? b : a));
    const id = this._nextId++;
    target.jobs.set(id, pending);
    target.worker.postMessage({ id, job: pending.job });
  }
  private createWorkers(): GlyphWorker[] {
    if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || !URL.createObjectURL) {
      return [];
    }
    const workers: GlyphWorker[] = [];
    try {
      const url = URL.createObjectURL(new Blob([getWorkerSource()], { type: 'application/javascript' }));
      this._scriptUrl = url;
      const count = Math.max(1, Math.min(2, (globalThis.navigator?.hardwareConcurrency ?? 2) - 1));
      for (let i = 0; i < count; i++) {
        const entry: GlyphWorker = { worker: new Worker(url), jobs: new Map() };
        entry.worker.onmessage = (ev: MessageEvent) => this.onMessage(entry, ev.data);
        entry.worker.onerror = (ev: ErrorEvent) => {
          ev.preventDefault?.();
          this.useMainThread(ev.message);
        };
        workers.push(entry);
      }
    } catch {
      workers.forEach((entry) => entry.worker.terminate());
      this.releaseScript();
      return [];
    }
    return workers;
  }
  private onMessage(entry: GlyphWorker, msg: { id: number; texels?: Texels; error?: string }) {
    const pending = entry.jobs.get(msg.id);
    if (!pending) {
      return;
    }
    entry.jobs.delete(msg.id);
    if (msg.texels) {
      pending.resolve(msg.texels);
    } else {
      pending.reject(new Error(`Glyph generation failed: ${msg.error}`));
    }
  }
  private releaseScript() {
    if (this._scriptUrl) {
      URL.revokeObjectURL(this._scriptUrl);
      this._scriptUrl = '';
    }
  }
  /** Gives up on the workers and takes over what they had to do */
  private useMainThread(reason?: string) {
    const workers = this._workers ?? [];
    this._workers = [];
    if (reason !== undefined && workers.length > 0) {
      console.warn(`Glyph workers are not available, using the main thread: ${reason}`);
    }
    for (const entry of workers) {
      entry.worker.terminate();
      entry.jobs.forEach((pending) => this.computeOnMainThread(pending));
      entry.jobs.clear();
    }
    this.releaseScript();
  }
  private computeOnMainThread({ job, resolve, reject }: PendingJob) {
    this.addMainThreadTask(() => {
      try {
        resolve(runGlyphFieldJob(job));
      } catch (err) {
        reject(toError(err));
      }
    });
  }
  private addMainThreadTask(task: () => void) {
    this._mainThreadTasks.push(task);
    this.scheduleMainThread();
  }
  private scheduleMainThread() {
    if (this._mainThreadScheduled || this._mainThreadTasks.length === 0) {
      return;
    }
    this._mainThreadScheduled = true;
    postTask(() => {
      this._mainThreadScheduled = false;
      const start = performance.now();
      while (this._mainThreadTasks.length > 0 && performance.now() - start < MAIN_THREAD_BUDGET_MS) {
        this._mainThreadTasks.shift()!();
      }
      this.scheduleMainThread();
    });
  }
}

function toError(err: unknown) {
  return err instanceof Error ? err : new Error(String(err));
}

/** Runs a function as a task of its own. Unlike timers, messages are not slowed down in hidden pages */
function postTask(task: () => void) {
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    channel.port1.close();
    task();
  };
  channel.port2.postMessage(null);
}

/**
 * Script of a glyph worker: the kernel's own source text, so there is no second file for a bundler
 * or a server to find.
 *
 * @internal
 */
export function getWorkerSource() {
  // Some minifiers wrap functions in a __name() helper that only exists in the bundle
  return `var __name = function (f) { return f; };
var run = (${createGlyphFieldKernel.toString()})();
self.onmessage = function (ev) {
  var id = ev.data.id;
  try {
    var texels = run(ev.data.job);
    self.postMessage({ id: id, texels: texels }, [texels.buffer]);
  } catch (err) {
    self.postMessage({ id: id, error: String((err && err.message) || err) });
  }
};
`;
}
