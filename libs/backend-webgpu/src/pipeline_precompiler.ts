import type {
  PipelineCacheData,
  PipelinePrecompileJob,
  PipelinePrecompileOptions,
  PipelinePrecompilePriority,
  PipelinePrecompileProgress,
  PipelinePrecompileResult
} from '@zephyr3d/device';
import type { Nullable } from '@zephyr3d/base';
import type { WebGPUDevice } from './device';
import type { WebGPUComputePipelineRecord, WebGPURenderPipelineRecord } from './pipeline_cache';
import type { WebGPUDeviceProfileRecord, WebGPUPipelineLayoutRecord } from './pipeline_recorder';
import { getDeviceProfileRecord, getRenderRecordKey, PIPELINE_CACHE_VERSION } from './pipeline_recorder';
import { textureFormatInvMap } from './constants_webgpu';

/** Pipelines compiling at once */
const FOREGROUND_CONCURRENCY = 8;
const BACKGROUND_CONCURRENCY = 2;
/** Main thread time (ms) spent starting compiles before yielding, since shader module creation blocks */
const FOREGROUND_SLICE_MS = 8;
const BACKGROUND_SLICE_MS = 2;
/** Delay before the background goes on after using up its slice, about a frame */
const BACKGROUND_RESUME_MS = 16;
/** Failed pipelines logged one by one, the rest only counted */
const MAX_LOGGED_FAILURES = 8;
/** WGSL extensions a shader enables, and the device features they need */
const WGSL_EXTENSION_FEATURES: Record<string, string> = {
  f16: 'shader-f16',
  clip_distances: 'clip-distances',
  dual_source_blending: 'dual-source-blending',
  subgroups: 'subgroups',
  primitive_index: 'primitive-index'
};
/** The directives and comments a WGSL module starts with */
const WGSL_DIRECTIVES = /^(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?:enable|requires|diagnostic)\b[^;]*;)*/;
/** Formats blending needs float32-blendable for */
const FLOAT32_FORMATS = new Set<string>(['r32float', 'rg32float', 'rgba32float']);

type WorkItem =
  | { kind: 'render'; key: string; record: WebGPURenderPipelineRecord; data: PipelineCacheData }
  | { kind: 'compute'; key: string; record: WebGPUComputePipelineRecord; data: PipelineCacheData };

/** What a recorded pipeline needs that the device lacks, null if nothing */
type SupportCheck = {
  render(record: WebGPURenderPipelineRecord): string | null;
  compute(record: WebGPUComputePipelineRecord): string | null;
};

class WebGPUPipelinePrecompileJob implements PipelinePrecompileJob {
  readonly progress: PipelinePrecompileProgress;
  readonly result: Promise<PipelinePrecompileResult>;
  /** @internal */
  readonly items: WorkItem[];
  /** @internal Next item to start */
  next: number;
  /** @internal Items compiling */
  inflight: number;
  private _priority: PipelinePrecompilePriority;
  private _done: boolean;
  private _cancelled: boolean;
  private readonly _start: number;
  private _resolve!: (result: PipelinePrecompileResult) => void;
  private readonly _onProgress: PipelinePrecompileOptions['onProgress'];
  private readonly _precompiler: WebGPUPipelinePrecompiler;
  constructor(
    precompiler: WebGPUPipelinePrecompiler,
    items: WorkItem[],
    skipped: number,
    options?: PipelinePrecompileOptions
  ) {
    this._precompiler = precompiler;
    this.items = items;
    this.next = 0;
    this.inflight = 0;
    this.progress = { total: items.length + skipped, completed: 0, failed: 0, skipped };
    this._priority = options?.priority ?? 'foreground';
    this._onProgress = options?.onProgress;
    this._done = false;
    this._cancelled = false;
    this._start = performance.now();
    this.result = new Promise((resolve) => {
      this._resolve = resolve;
    });
  }
  get done() {
    return this._done;
  }
  get priority() {
    return this._priority;
  }
  set priority(priority: PipelinePrecompilePriority) {
    if (priority !== this._priority) {
      this._priority = priority;
      this._precompiler.pump();
    }
  }
  /** @internal */
  hasWork() {
    return this.next < this.items.length;
  }
  cancel() {
    if (!this._done && this.hasWork()) {
      this._cancelled = true;
      this.progress.skipped += this.items.length - this.next;
      this.next = this.items.length;
      this.report();
      this.checkDone();
    }
  }
  /** @internal */
  account(outcome: 'completed' | 'failed' | 'skipped') {
    this.progress[outcome]++;
    this.report();
  }
  /** @internal */
  checkDone() {
    if (!this._done && this.inflight === 0 && !this.hasWork()) {
      this._done = true;
      this._precompiler.remove(this);
      this._resolve({
        ...this.progress,
        cancelled: this._cancelled,
        elapsedMs: performance.now() - this._start
      });
    }
  }
  private report() {
    try {
      this._onProgress?.({ ...this.progress });
    } catch (err) {
      console.error(err);
    }
  }
}

/**
 * Compiles recorded pipelines ahead of time with the asynchronous pipeline creation of
 * WebGPU, into the pipeline cache of the device
 * @internal
 */
export class WebGPUPipelinePrecompiler {
  private readonly _device: WebGPUDevice;
  private readonly _jobs: WebGPUPipelinePrecompileJob[];
  /** Content keys of the pipelines compiling */
  private readonly _compiling: Set<string>;
  private _inflight: number;
  private _resumeTimer: ReturnType<typeof setTimeout> | null;
  private _failures: number;
  constructor(device: WebGPUDevice) {
    this._device = device;
    this._jobs = [];
    this._compiling = new Set();
    this._inflight = 0;
    this._resumeTimer = null;
    this._failures = 0;
  }
  submit(dataList: PipelineCacheData[], options?: PipelinePrecompileOptions): PipelinePrecompileJob {
    const cache = this._device.pipelineCache;
    const items: WorkItem[] = [];
    const queued = new Set<string>();
    let skipped = 0;
    // Pipelines left out for what this device lacks, by what that is
    const unsupported = new Map<string, number>();
    const leftOut = (lack: Nullable<string>) => {
      if (lack) {
        unsupported.set(lack, (unsupported.get(lack) ?? 0) + 1);
        skipped++;
      }
      return !!lack;
    };
    for (const data of dataList) {
      if (!this.isReadable(data)) {
        skipped += (data?.render?.length ?? 0) + (data?.compute?.length ?? 0);
        continue;
      }
      const check = this.getSupportCheck(data);
      // Pipelines recorded only for other devices are not part of the job
      const profiles = this.chooseProfiles(data);
      const forThisDevice = (record: { profiles?: string[] }) =>
        !profiles || !record.profiles || record.profiles.some((id) => profiles.has(id));
      for (const record of data.render as WebGPURenderPipelineRecord[]) {
        const key = getRenderRecordKey(record, this._device);
        if (!forThisDevice(record)) {
          continue;
        }
        if (queued.has(key) || this._compiling.has(key) || cache.hasRenderPipeline(key)) {
          skipped++;
        } else if (!leftOut(check.render(record))) {
          queued.add(key);
          items.push({ kind: 'render', key, record, data });
        }
      }
      for (const record of data.compute as WebGPUComputePipelineRecord[]) {
        const key = record.program;
        if (!forThisDevice(record)) {
          continue;
        }
        if (
          queued.has(`compute:${key}`) ||
          this._compiling.has(`compute:${key}`) ||
          cache.hasComputePipeline(key)
        ) {
          skipped++;
        } else if (!leftOut(check.compute(record))) {
          queued.add(`compute:${key}`);
          items.push({ kind: 'compute', key, record, data });
        }
      }
    }
    if (unsupported.size > 0) {
      const count = [...unsupported.values()].reduce((sum, n) => sum + n, 0);
      console.info(
        `Pipeline cache: ${count} pipelines skipped, recorded on a device with features this one lacks (${[
          ...unsupported.keys()
        ].join(', ')})`
      );
    }
    const job = new WebGPUPipelinePrecompileJob(this, items, skipped, options);
    this._jobs.push(job);
    job.checkDone();
    this.pump();
    return job;
  }
  /** Starts compiles while the concurrency and the time slice of the most urgent job allow */
  pump() {
    const sliceStart = performance.now();
    for (;;) {
      const job =
        this._jobs.find((job) => job.priority === 'foreground' && job.hasWork()) ??
        this._jobs.find((job) => job.hasWork());
      if (!job) {
        return;
      }
      const foreground = job.priority === 'foreground';
      if (this._inflight >= (foreground ? FOREGROUND_CONCURRENCY : BACKGROUND_CONCURRENCY)) {
        // A compile finishing pumps again
        return;
      }
      if (performance.now() - sliceStart >= (foreground ? FOREGROUND_SLICE_MS : BACKGROUND_SLICE_MS)) {
        this.resume(foreground ? 0 : BACKGROUND_RESUME_MS);
        return;
      }
      this.start(job, job.items[job.next++]);
    }
  }
  /** @internal */
  remove(job: WebGPUPipelinePrecompileJob) {
    const index = this._jobs.indexOf(job);
    if (index >= 0) {
      this._jobs.splice(index, 1);
    }
  }
  private resume(delay: number) {
    if (this._resumeTimer === null) {
      this._resumeTimer = setTimeout(() => {
        this._resumeTimer = null;
        this.pump();
      }, delay);
    }
  }
  private start(job: WebGPUPipelinePrecompileJob, item: WorkItem) {
    const cache = this._device.pipelineCache;
    const compilingKey = item.kind === 'render' ? item.key : `compute:${item.key}`;
    if (
      this._compiling.has(compilingKey) ||
      (item.kind === 'render' ? cache.hasRenderPipeline(item.key) : cache.hasComputePipeline(item.key))
    ) {
      // A draw or another job compiled it since the job was made
      job.account('skipped');
      job.checkDone();
      return;
    }
    const gpu = this._device.device;
    // Shader modules and layouts the descriptor creates report their errors here, to the
    // failure log, rather than to the page as uncaptured errors
    gpu.pushErrorScope('validation');
    let compiling: Nullable<Promise<void>> = null;
    let thrown: unknown = null;
    try {
      compiling =
        item.kind === 'render'
          ? gpu
              .createRenderPipelineAsync(this.getRenderPipelineDescriptor(item.key, item.record, item.data))
              .then((pipeline) => cache.addPrecompiledRenderPipeline(item.key, pipeline, item.record))
          : gpu
              .createComputePipelineAsync(this.getComputePipelineDescriptor(item.record, item.data))
              .then((pipeline) => cache.addPrecompiledComputePipeline(item.key, pipeline, item.record));
    } catch (err) {
      thrown = err;
    }
    const scopeError = gpu.popErrorScope().catch(() => null);
    if (!compiling) {
      this.logFailure(item, thrown);
      job.account('failed');
      job.checkDone();
      return;
    }
    job.inflight++;
    this._inflight++;
    this._compiling.add(compilingKey);
    compiling
      .then(
        () => job.account('completed'),
        async (err) => {
          // An invalid layout or module fails the pipeline too, with less to say about why
          const error = await scopeError;
          this.logFailure(item, error ? error.message : err);
          job.account('failed');
        }
      )
      .finally(() => {
        job.inflight--;
        this._inflight--;
        this._compiling.delete(compilingKey);
        job.checkDone();
        this.pump();
      });
  }
  private isReadable(data: PipelineCacheData) {
    if (
      data?.format !== 'zephyr3d-pso' ||
      data.backend !== 'webgpu' ||
      data.version !== PIPELINE_CACHE_VERSION
    ) {
      console.warn(
        `Pipeline cache of ${data?.backend} version ${data?.version} skipped: this device reads webgpu version ${PIPELINE_CACHE_VERSION}`
      );
      return false;
    }
    return true;
  }
  /**
   * The device profiles, of those the pipelines were recorded under, closest to this device:
   * fewest features this device lacks, then fewest it has besides, then fewest limits differing.
   * Each profile holds the pipelines the engine uses on a device like it. Null to compile all,
   * for caches recorded under one profile.
   */
  private chooseProfiles(data: PipelineCacheData): Nullable<Set<string>> {
    const stored = (data.profiles ?? {}) as Record<string, WebGPUDeviceProfileRecord>;
    const ids = Object.keys(stored);
    if (ids.length < 2) {
      return null;
    }
    const device = getDeviceProfileRecord(this._device);
    const score = (profile: WebGPUDeviceProfileRecord) => {
      const lacking = profile.features.filter((feature) => !device.features.includes(feature)).length;
      const besides = device.features.filter((feature) => !profile.features.includes(feature)).length;
      const differing = Object.keys(profile.limits ?? {}).filter(
        (name) => name in device.limits && device.limits[name] !== profile.limits[name]
      ).length;
      return [lacking, besides, differing];
    };
    const scores = ids.map((id) => score(stored[id]));
    const compare = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    const best = scores.reduce((a, b) => (compare(b, a) < 0 ? b : a));
    // Equally close profiles all count
    const chosen = ids.filter((_, i) => compare(scores[i], best) === 0);
    console.info(
      `Pipeline cache: compiling the pipelines recorded for ${chosen
        .map((id) => stored[id].name)
        .join(', ')}, of profiles ${ids.map((id) => stored[id].name).join(', ')}`
    );
    return new Set(chosen);
  }
  /**
   * What each recorded pipeline needs that this device lacks. A cache recorded on a device with
   * more features holds pipelines this device cannot create, with storage textures of formats it
   * cannot write, targets it cannot draw to, or shader extensions it does not have; on this
   * device the engine takes other paths instead. Checked whatever device recorded the cache, as a
   * safety net under choosing the profile closest to this device.
   */
  private getSupportCheck(data: PipelineCacheData): SupportCheck {
    const features = this._device.device.features;
    const caps = this._device.getDeviceCaps().textureCaps;
    const formatInfo = (format: GPUTextureFormat) => {
      const textureFormat = textureFormatInvMap[format];
      return textureFormat ? caps.getTextureFormatInfo(textureFormat) : null;
    };
    const layoutLacks = new Map<string, Nullable<string>>();
    const sourceLacks = new Map<string, Nullable<string>>();
    const checkLayouts = (hashes: string[]) => {
      for (const hash of hashes) {
        let lack = layoutLacks.get(hash);
        if (lack === undefined) {
          lack = null;
          const layout = data.layouts[hash] as WebGPUPipelineLayoutRecord;
          for (const entry of layout?.desc.entries ?? []) {
            const storage = entry.storageTexture;
            if (storage) {
              const access = storage.access ?? 'write-only';
              const info = formatInfo(storage.format);
              if (info && !(access === 'read-write' ? info.readWritable : info.writable)) {
                lack = `${access} storage ${storage.format}`;
                break;
              }
            }
          }
          layoutLacks.set(hash, lack);
        }
        if (lack) {
          return lack;
        }
      }
      return null;
    };
    const checkSource = (hash: string) => {
      let lack = sourceLacks.get(hash);
      if (lack === undefined) {
        lack = null;
        const code = data.sources[hash];
        // Directives come before any declaration: only the head of the module is read
        const head = typeof code === 'string' ? WGSL_DIRECTIVES.exec(code)![0] : '';
        for (const directive of head.matchAll(/\benable\s+([^;]+);/g)) {
          const missing = directive[1]
            .split(',')
            .map((name) => WGSL_EXTENSION_FEATURES[name.trim()])
            .find((feature) => feature && !features.has(feature));
          if (missing) {
            lack = missing;
            break;
          }
        }
        sourceLacks.set(hash, lack);
      }
      return lack;
    };
    const checkTargets = (record: WebGPURenderPipelineRecord) => {
      for (let i = 0; i < record.targets.length; i++) {
        const target = record.targets[i];
        // The canvas target takes this device's canvas format
        if (!target || (record.backbuffer && i === 0)) {
          continue;
        }
        if (formatInfo(target.format)?.renderable === false) {
          return `render target ${target.format}`;
        }
        if (target.blend && FLOAT32_FORMATS.has(target.format) && !features.has('float32-blendable')) {
          return 'float32-blendable';
        }
      }
      const depth = record.backbuffer ? null : record.depthStencil?.format;
      return depth === 'depth32float-stencil8' && !features.has(depth) ? depth : null;
    };
    return {
      render: (record) =>
        checkLayouts(record.layouts) ??
        checkSource(record.vs) ??
        checkSource(record.fs) ??
        checkTargets(record),
      compute: (record) => checkLayouts(record.layouts) ?? checkSource(record.cs)
    };
  }
  private getShaderModule(hash: string, data: PipelineCacheData) {
    const code = data.sources[hash];
    if (typeof code !== 'string') {
      throw new Error(`Shader source ${hash} missing`);
    }
    return this._device.fetchShaderModule(code, hash).module;
  }
  private getPipelineLayout(hashes: string[], data: PipelineCacheData) {
    const layouts = hashes.map((hash) => {
      const layout = data.layouts[hash] as WebGPUPipelineLayoutRecord;
      if (!layout) {
        throw new Error(`Bind group layout ${hash} missing`);
      }
      return layout;
    });
    return this._device.fetchPipelineLayout(
      layouts.map((layout) => layout.key),
      () =>
        layouts.map(
          (layout) => this._device.bindGroupCache.fetchRecordedBindGroupLayout(layout.key, layout.desc)[1]
        )
    );
  }
  private getRenderPipelineDescriptor(
    key: string,
    record: WebGPURenderPipelineRecord,
    data: PipelineCacheData
  ): GPURenderPipelineDescriptor {
    let targets = record.targets;
    let depthStencil = record.depthStencil;
    if (record.backbuffer) {
      // The canvas formats are those of this device
      targets = targets.map((target, index) =>
        index === 0 ? { ...target, format: this._device.backbufferFormat } : target
      );
      depthStencil = depthStencil
        ? { ...depthStencil, format: this._device.backbufferDepthFormat }
        : undefined;
    }
    let primitive = record.primitive;
    if (primitive.unclippedDepth !== undefined && !this._device.device.features.has('depth-clip-control')) {
      // Dropped without depth-clip-control, as on-demand pipelines do
      primitive = { ...primitive };
      delete primitive.unclippedDepth;
    }
    return {
      label: key,
      layout: this.getPipelineLayout(record.layouts, data),
      vertex: {
        module: this.getShaderModule(record.vs, data),
        entryPoint: 'main',
        ...(record.vertexBuffers ? { buffers: record.vertexBuffers } : {})
      },
      primitive,
      depthStencil,
      multisample: record.multisample,
      fragment: {
        module: this.getShaderModule(record.fs, data),
        entryPoint: 'main',
        targets
      }
    };
  }
  private getComputePipelineDescriptor(
    record: WebGPUComputePipelineRecord,
    data: PipelineCacheData
  ): GPUComputePipelineDescriptor {
    return {
      layout: this.getPipelineLayout(record.layouts, data),
      compute: {
        module: this.getShaderModule(record.cs, data),
        entryPoint: 'main'
      }
    };
  }
  private logFailure(item: WorkItem, err: unknown) {
    this._failures++;
    if (this._failures <= MAX_LOGGED_FAILURES) {
      console.error(
        `Precompiling ${item.kind} pipeline ${item.key} failed: ${err instanceof Error ? err.message : err}`
      );
    } else if (this._failures === MAX_LOGGED_FAILURES + 1) {
      console.error('More pipelines failed to precompile, no longer logged one by one');
    }
  }
}
