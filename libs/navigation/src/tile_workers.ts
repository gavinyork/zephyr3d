import type { LoadedNavigation } from './init';
import type { NavWorkerRequest, NavWorkerResponse } from './nav_worker';
import type { TileInput, TileOutput } from './tile_builder';
import { buildTile } from './tile_builder';

/** Tiles handed over for each worker: one takes less than a frame, unless its ground is hilly */
const TILES_PER_WORKER = 3;

/** A tile to be built, and who waits for it. */
interface TileJob {
  input: TileInput;
  resolve: (output: TileOutput | null) => void;
  reject: (reason: unknown) => void;
}

/** Starts a worker, also from a script on another site, which browsers only allow by way of an import. */
function startWorker(url: string) {
  if (new URL(url, location.href).origin === location.origin) {
    return new Worker(url, { type: 'module' });
  }
  const script = new Blob([`import ${JSON.stringify(url)};`], { type: 'text/javascript' });
  const scriptUrl = URL.createObjectURL(script);
  const worker = new Worker(scriptUrl, { type: 'module' });
  setTimeout(() => URL.revokeObjectURL(scriptUrl), 60000);
  return worker;
}

/** How many workers there are at most unless told otherwise: one processor is left to the page. */
export function getWorkerLimit(most: number) {
  return Math.min(most, Math.max(1, (globalThis.navigator?.hardwareConcurrency ?? 4) - 1));
}

/** Builds tiles in workers, which it starts as they are needed. */
export class TileWorkers {
  private readonly _navigation: LoadedNavigation;
  private readonly _limit: number;
  /** The workers there are with what each is at */
  private readonly _workers: Map<Worker, TileJob | null>;
  private readonly _waiting: TileJob[];
  /** @param limit - Most workers at a time. With 0, tiles are built on this thread. */
  constructor(navigation: LoadedNavigation, limit: number) {
    this._navigation = navigation;
    this._limit = limit;
    this._workers = new Map();
    this._waiting = [];
  }
  /** How many tiles to have built at a time, which keeps the workers busy from one frame to the next. */
  get capacity() {
    return Math.max(1, this._limit * TILES_PER_WORKER);
  }
  /** Ends the workers. What they were at is never heard of again. */
  destroy() {
    this._workers.forEach((_, worker) => worker.terminate());
    this._workers.clear();
    this._waiting.length = 0;
  }
  /** Builds a tile. Its triangles are gone from here afterwards. */
  build(input: TileInput): Promise<TileOutput | null> {
    if (this._limit === 0) {
      return Promise.resolve().then(() => buildTile(input));
    }
    return new Promise((resolve, reject) => {
      this._waiting.push({ input, resolve, reject });
      this.assign();
    });
  }
  /** Gives what waits to workers that have nothing to do. */
  private assign() {
    while (this._waiting.length > 0) {
      const worker = [...this._workers].find(([, job]) => !job)?.[0] ?? this.start();
      if (!worker) {
        return;
      }
      const job = this._waiting.shift()!;
      this._workers.set(worker, job);
      const request: NavWorkerRequest = { type: 'tile', input: job.input };
      worker.postMessage(request, [job.input.triangles.buffer]);
    }
  }
  /** Starts another worker, or returns null if there are as many as there may be. */
  private start() {
    if (this._workers.size >= this._limit) {
      return null;
    }
    const { module, workerUrl } = this._navigation;
    const worker = startWorker(workerUrl);
    worker.onmessage = ({ data }: MessageEvent<NavWorkerResponse>) => {
      const job = this._workers.get(worker);
      if (this._workers.has(worker)) {
        this._workers.set(worker, null);
      }
      if (data.type === 'error') {
        job?.reject(new Error(data.message));
      } else {
        job?.resolve(data.output);
      }
      this.assign();
    };
    worker.onerror = (e) => {
      e.preventDefault();
      const job = this._workers.get(worker);
      this._workers.delete(worker);
      worker.terminate();
      const reason = e.message || `could not load ${workerUrl}`;
      job?.reject(new Error(`A worker building the nav mesh failed: ${reason}`));
      this.assign();
    };
    const request: NavWorkerRequest = { type: 'init', module };
    worker.postMessage(request);
    this._workers.set(worker, null);
    return worker;
  }
}
