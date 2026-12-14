import type { TypedArray, Immutable, Nullable } from '@zephyr3d/base';
import { DEPTH_CLEAR_VALUE } from '@zephyr3d/base';
import type {
  FrameBufferOptions,
  SamplerOptions,
  Texture2D,
  VertexLayout,
  GPUDataBuffer,
  FrameBuffer,
  GPUProgram,
  BindGroupLayout,
  BindGroup,
  TextureMipmapData,
  TextureImageElement,
  TextureCreationOptions,
  BufferCreationOptions,
  VertexLayoutOptions,
  GPUProgramConstructParams,
  DeviceCaps,
  DeviceOptions,
  DeviceProfile,
  RenderStateSet,
  PBStructTypeInfo,
  PrimitiveType,
  TextureFormat,
  DeviceBackend,
  DeviceViewport,
  BaseTexture,
  FrameBufferClearColors,
  PipelineCacheData,
  PipelinePrecompileOptions,
  RenderBundle
} from '@zephyr3d/device';
import { getTextureFormatBlockSize, BaseDevice, GPUResourceUsageFlags } from '@zephyr3d/device';
import { WebGPUProgram } from './gpuprogram_webgpu';
import { checkRenderBundleStencilReference } from './bundle_stencil_check';
import { WebGPUBindGroup } from './bindgroup_webgpu';
import { WebGPUTexture2D } from './texture2d_webgpu';
import { WebGPUTexture2DArray } from './texture2darray_webgpu';
import { WebGPUTexture3D } from './texture3d_webgpu';
import { WebGPUTextureCube } from './texturecube_webgpu';
import { WebGPUTextureVideo } from './texturevideo_webgpu';
import {
  WebGPUTextureCaps,
  WebGPUFramebufferCaps,
  WebGPUMiscCaps,
  WebGPUShaderCaps
} from './capabilities_webgpu';
import { WebGPUVertexLayout } from './vertexlayout_webgpu';
import { PipelineCache } from './pipeline_cache';
import { WebGPUPipelineRecorder } from './pipeline_recorder';
import { WebGPUPipelinePrecompiler } from './pipeline_precompiler';
import {
  WebGPUBlendingState,
  WebGPUColorState,
  WebGPUDepthState,
  WebGPURasterizerState,
  WebGPURenderStateSet,
  WebGPUStencilState
} from './renderstates_webgpu';
import { WebGPUBuffer } from './buffer_webgpu';
import { WebGPUFrameBuffer } from './framebuffer_webgpu';
import { WebGPUIndexBuffer } from './indexbuffer_webgpu';
import { BindGroupCache } from './bindgroup_cache';
import { VertexLayoutCache } from './vertexlayout_cache';
import { SamplerCache } from './sampler_cache';
import { CommandQueueImmediate } from './commandqueue';
import { WebGPUStructuredBuffer } from './structuredbuffer_webgpu';
import { textureFormatInvMap } from './constants_webgpu';
import { WebGPUBaseTexture } from './basetexture_webgpu';
import { WebGPUTimestampQueryManager } from './timestamp_query';
import { UploadStaging } from './upload_staging';
import { GPUResourceDebugStats } from './debug_stats';
import type { GPUResourceDebugSnapshot } from './debug_stats';
import type {
  TimestampQueryFilter,
  TimestampQueryHandle,
  TimestampQueryOptions,
  TimestampQueryResult
} from './timestamp_query';

type WebGPURenderBundle = {
  dc: number;
  encoder: GPURenderBundleEncoder;
  renderBundle: Nullable<GPURenderBundle>;
  /**
   * Stencil reference the captured draws test or write with. A bundle cannot set it,
   * it replays with the pass's current one, so it is set on the pass before replay.
   */
  stencilRef?: number;
};

let warnedStencilRefConflict = false;

/** @internal */
export type WebGPUShaderModuleEntry = {
  module: GPUShaderModule;
  /** Compile messages of the module, empty when there are none */
  messages: Promise<string>;
};

/** Logs the compile messages of a shader module, and resolves with their text */
function reportCompileMessages(module: GPUShaderModule, code: string): Promise<string> {
  const getInfo: ((this: GPUShaderModule) => Promise<GPUCompilationInfo>) | undefined =
    (module as any).getCompilationInfo ?? (module as any).compilationInfo;
  if (!getInfo) {
    return Promise.resolve('');
  }
  return getInfo.call(module).then(
    (info) => {
      let text = '';
      for (const message of info?.messages ?? []) {
        const msg = `Line ${message.lineNum}:${message.linePos} - ${code.slice(
          message.offset,
          message.offset + message.length
        )}\n${message.message}\n`;
        if (message.type === 'error') {
          console.error(msg);
        } else if (message.type === 'warning') {
          console.warn(msg);
        } else {
          console.info(msg);
        }
        text += msg;
      }
      return text;
    },
    () => ''
  );
}

export class WebGPUDevice extends BaseDevice {
  private _context!: GPUCanvasContext;
  private _device!: GPUDevice;
  private _adapter!: GPUAdapter;
  private _deviceCaps!: DeviceCaps;
  private _reverseWindingOrder: boolean;
  private _autoFlushScheduled = false;
  private _canRender!: boolean;
  /** Frames submitted whose onSubmittedWorkDone has not yet resolved. */
  private _framesInFlight = 0;
  private _backBufferFormat!: GPUTextureFormat;
  private _depthFormat!: GPUTextureFormat;
  private _defaultMSAAColorTexture: Nullable<GPUTexture>;
  private _defaultMSAAColorTextureView: Nullable<GPUTextureView>;
  private _defaultDepthTexture!: GPUTexture;
  private _defaultDepthTextureView!: GPUTextureView;
  private _pipelineCache!: PipelineCache;
  private readonly _pipelineRecorder: WebGPUPipelineRecorder;
  private readonly _pipelinePrecompiler: WebGPUPipelinePrecompiler;
  /** Shader modules by source hash */
  private readonly _shaderModules: Map<string, WebGPUShaderModuleEntry>;
  private _bindGroupCache!: BindGroupCache;
  private _vertexLayoutCache!: VertexLayoutCache;
  private readonly _samplerCache: SamplerCache;
  private _backbufferTexture: Nullable<GPUTexture>;
  /** Image frames render to while they are shown at a later refresh, see setDeferredPresent. */
  private _presentProxy: Nullable<GPUTexture>;
  private _deferredPresent: boolean;
  private _currentProgram: Nullable<WebGPUProgram>;
  private _currentVertexData: Nullable<WebGPUVertexLayout>;
  private _currentStateSet: Nullable<WebGPURenderStateSet>;
  private _currentBindGroups: WebGPUBindGroup[];
  private _currentBindGroupOffsets: Nullable<Iterable<number>>[];
  private _commandQueue!: CommandQueueImmediate;
  private _uploadStaging!: UploadStaging;
  private _gpuObjectHashCounter: number;
  private readonly _gpuObjectHasher: WeakMap<GPUObjectBase, number>;
  private _defaultRenderPassDesc!: GPURenderPassDescriptor;
  private readonly _sampleCount: number;
  private _emptyBindGroup!: GPUBindGroup;
  private _captureRenderBundle: Nullable<WebGPURenderBundle>;
  private _adapterInfo: any;
  private _timestampQueries!: WebGPUTimestampQueryManager;
  private _latestGPUFrameId: number;
  private _debugStats: Nullable<GPUResourceDebugStats>;
  private readonly _profile: Nullable<DeviceProfile>;
  constructor(backend: DeviceBackend, cvs: HTMLCanvasElement, options?: DeviceOptions) {
    super(cvs, backend, options?.dpr);
    this._reverseWindingOrder = false;
    this._defaultMSAAColorTexture = null;
    this._defaultMSAAColorTextureView = null;
    this._currentProgram = null;
    this._currentVertexData = null;
    this._currentStateSet = null;
    this._currentBindGroups = [];
    this._currentBindGroupOffsets = [];
    this._sampleCount = options?.msaa ? 4 : 1;
    this._gpuObjectHasher = new WeakMap();
    this._gpuObjectHashCounter = 1;
    this._captureRenderBundle = null;
    this._samplerCache = new SamplerCache(this);
    this._pipelineRecorder = new WebGPUPipelineRecorder(this);
    this._pipelinePrecompiler = new WebGPUPipelinePrecompiler(this);
    this._shaderModules = new Map();
    this._adapterInfo = {};
    this._latestGPUFrameId = -1;
    this._backbufferTexture = null;
    this._presentProxy = null;
    this._deferredPresent = false;
    this._debugStats = null;
    this._profile = options?.profile ?? null;
  }
  /**
   * Starts counting the GPU objects created from now on, including the staging, readback and
   * query buffers that bypass the resource wrappers, the mapAsync() calls pending on them and the
   * frames the GPU has not finished. Debug only: it patches the tracked objects.
   * @internal
   */
  enableResourceDebugStats() {
    this._debugStats ??= new GPUResourceDebugStats();
  }
  /**
   * Counters started by {@link WebGPUDevice.enableResourceDebugStats}, null when not enabled.
   * @internal
   */
  getResourceDebugStats(): Nullable<GPUResourceDebugSnapshot> {
    return this._debugStats?.snapshot() ?? null;
  }
  get context() {
    return this._context;
  }
  getFrameBufferSampleCount() {
    return this.getFramebuffer()?.getSampleCount() ?? this._sampleCount;
  }
  get device() {
    return this._device;
  }
  get adapter() {
    return this._adapter;
  }
  get backbufferTexture(): GPUTexture {
    if (this._deferredPresent) {
      return this.presentProxy;
    }
    const frameid = this._frameInfo.frameCounter;
    const label = this.inFrame() ? `swapchain-frame-${frameid}` : `swapchain-out-${frameid}`;
    const tex = this._context.getCurrentTexture();
    if (tex !== this._backbufferTexture) {
      this._backbufferTexture = tex;
      this._backbufferTexture.label = label;
      if (!this.inFrame()) {
        console.log(`backbuffer ouside a frame: ${this._backbufferTexture.label}`);
      }
    }
    return this._backbufferTexture!;
  }
  get commandQueue() {
    return this._commandQueue;
  }
  /** @internal */
  get uploadStaging() {
    return this._uploadStaging;
  }
  /** The held image, the size of the canvas; made when first needed and after a resize. */
  private get presentProxy(): GPUTexture {
    const width = Math.max(1, this.canvas.width);
    const height = Math.max(1, this.canvas.height);
    let tex = this._presentProxy;
    if (!tex || tex.width !== width || tex.height !== height) {
      tex?.destroy();
      tex = this.gpuCreateTexture({
        label: 'present-proxy',
        size: { width, height, depthOrArrayLayers: 1 },
        format: this._backBufferFormat,
        dimension: '2d',
        mipLevelCount: 1,
        sampleCount: 1,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST
      });
      this._presentProxy = tex;
    }
    return tex;
  }
  /** @internal */
  protected setDeferredPresent(on: boolean): boolean {
    this._deferredPresent = !!(on && this._canRender);
    return this._deferredPresent;
  }
  /** @internal */
  protected onPresentDeferredFrame() {
    const proxy = this._presentProxy;
    if (!proxy || !this._canRender) {
      return;
    }
    const target = this._context.getCurrentTexture();
    if (target.width !== proxy.width || target.height !== proxy.height) {
      // Resized since the frame was rendered: nothing of the right size to show.
      return;
    }
    this._commandQueue.copyTexture(proxy, target, 0, 0, proxy.width, proxy.height, 1);
    this._commandQueue.flush();
  }
  get drawingBufferWidth() {
    return this.getDrawingBufferWidth();
  }
  get drawingBufferHeight() {
    return this.getDrawingBufferHeight();
  }
  get clientWidth() {
    return this.canvas.clientWidth;
  }
  get clientHeight() {
    return this.canvas.clientHeight;
  }
  /**
   * The profile the device stands in for, null if it has all the adapter supports
   * @internal
   */
  get profile() {
    return this._profile;
  }
  get pipelineCache() {
    return this._pipelineCache;
  }
  /** @internal */
  get pipelineRecorder() {
    return this._pipelineRecorder;
  }
  getPipelineRecorder() {
    return this._pipelineRecorder;
  }
  precompilePipelines(data: PipelineCacheData | PipelineCacheData[], options?: PipelinePrecompileOptions) {
    return this._pipelinePrecompiler.submit(Array.isArray(data) ? data : [data], options);
  }
  getPipelineCacheStats() {
    return this._pipelineCache.getStats();
  }
  /** @internal */
  get bindGroupCache() {
    return this._bindGroupCache;
  }
  /**
   * Gets the shader module of a source, made the first time it is asked for: programs
   * with the same source and pipelines compiled ahead of time share it
   * @internal
   */
  fetchShaderModule(code: string, hash: string, label?: string) {
    let entry = this._shaderModules.get(hash);
    if (!entry) {
      const module = this._device.createShaderModule({ label, code });
      entry = { module, messages: reportCompileMessages(module, code) };
      this._shaderModules.set(hash, entry);
    }
    return entry;
  }
  /**
   * Gets the pipeline layout of bind group layouts given by their content keys
   * @internal
   */
  fetchPipelineLayout(hashes: string[], getLayouts: () => GPUBindGroupLayout[]) {
    return this._bindGroupCache.fetchPipelineLayout(hashes, getLayouts);
  }
  get backbufferFormat() {
    return this._backBufferFormat;
  }
  get backbufferDepthFormat() {
    return this._depthFormat;
  }
  get defaultDepthTexture() {
    return this._defaultDepthTexture;
  }
  get defaultDepthTextureView() {
    return this._defaultDepthTextureView;
  }
  get defaultMSAAColorTextureView() {
    return this._defaultMSAAColorTextureView;
  }
  get defaultRenderPassDesc() {
    return this._defaultRenderPassDesc;
  }
  get sampleCount() {
    return this._sampleCount;
  }
  get currentPass() {
    return this._commandQueue.currentPass;
  }
  get emptyBindGroup() {
    return this._emptyBindGroup;
  }
  getAdapterInfo() {
    return this._adapterInfo;
  }
  isContextLost() {
    return false;
  }
  getDeviceCaps(): Immutable<DeviceCaps> {
    return this._deviceCaps;
  }
  get clipSpaceZeroToOne(): boolean {
    return true;
  }
  /** The features of the adapter, those of the profile only when the device stands in for one */
  private getRequiredFeatures() {
    const features = [...this._adapter.features] as GPUFeatureName[];
    const allowed = this._profile?.features;
    return allowed ? features.filter((feature) => allowed.includes(feature)) : features;
  }
  /** The limits asked for, none better than in the profile the device stands in for */
  private getRequiredLimits(limits: Record<string, number>) {
    const target = this._profile?.limits;
    if (target) {
      for (const name of Object.keys(limits)) {
        const value = target[name];
        if (typeof value === 'number') {
          // Alignments are minimums, better the lower they are
          limits[name] = name.startsWith('min')
            ? Math.max(limits[name], value)
            : Math.min(limits[name], value);
        }
      }
    }
    return limits;
  }
  getDrawingBufferWidth() {
    return this.getFramebuffer()?.getWidth() || this.canvas.width;
  }
  getDrawingBufferHeight() {
    return this.getFramebuffer()?.getHeight() || this.canvas.height;
  }
  getBackBufferWidth() {
    return this.canvas.width;
  }
  getBackBufferHeight() {
    return this.canvas.height;
  }
  async initContext() {
    if (!navigator.gpu) {
      throw new Error('No browser support for WebGPU');
    }
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) {
      throw new Error('WebGPU: requestAdapter() failed');
    }
    this._adapter = adapter;
    this._adapterInfo = this._adapter.info ?? {};
    this._device = await this._adapter.requestDevice({
      requiredFeatures: this.getRequiredFeatures(),
      requiredLimits: this.getRequiredLimits({
        maxBufferSize: this._adapter.limits.maxBufferSize,
        maxBindingsPerBindGroup: this._adapter.limits.maxBindingsPerBindGroup,
        maxTextureDimension2D: this._adapter.limits.maxTextureDimension2D,
        maxComputeWorkgroupSizeX: this._adapter.limits.maxComputeWorkgroupSizeX,
        maxComputeWorkgroupSizeY: this._adapter.limits.maxComputeWorkgroupSizeY,
        maxComputeWorkgroupSizeZ: this._adapter.limits.maxComputeWorkgroupSizeZ,
        maxSampledTexturesPerShaderStage: this._adapter.limits.maxSampledTexturesPerShaderStage,
        maxSamplersPerShaderStage: this._adapter.limits.maxSamplersPerShaderStage,
        maxStorageBuffersPerShaderStage: this._adapter.limits.maxStorageBuffersPerShaderStage,
        maxStorageTexturesPerShaderStage: this._adapter.limits.maxStorageTexturesPerShaderStage,
        maxUniformBuffersPerShaderStage: this._adapter.limits.maxUniformBuffersPerShaderStage,
        maxUniformBufferBindingSize: this._adapter.limits.maxUniformBufferBindingSize,
        maxStorageBufferBindingSize: this._adapter.limits.maxStorageBufferBindingSize,
        maxInterStageShaderVariables: this._adapter.limits.maxInterStageShaderVariables,
        maxColorAttachments: this._adapter.limits.maxColorAttachments,
        maxColorAttachmentBytesPerSample: this._adapter.limits.maxColorAttachmentBytesPerSample,
        maxComputeWorkgroupStorageSize: this._adapter.limits.maxComputeWorkgroupStorageSize,
        maxComputeInvocationsPerWorkgroup: this._adapter.limits.maxComputeInvocationsPerWorkgroup,
        maxComputeWorkgroupsPerDimension: this._adapter.limits.maxComputeWorkgroupsPerDimension
      })
    });
    if (this._profile) {
      console.info(`WebGPU device stands in for ${this._profile.name}: features and limits restricted`);
    }
    console.info('WebGPU device features:');
    for (const feature of this._device.features) {
      console.info(` - ${feature}`);
    }
    this.device.lost.then((info) => {
      console.error(`WebGPU device was lost: ${info.message}`);
      this._canRender = false;
    });
    this._emptyBindGroup = this.device.createBindGroup({
      layout: this.device.createBindGroupLayout({ entries: [] }),
      entries: []
    });
    const context = (this.canvas.getContext('webgpu') as unknown as GPUCanvasContext) || null;
    if (!context) {
      this._canRender = false;
      throw new Error('WebGPU: getContext() failed');
    }
    this._context = context;
    this.canvas.width = this.canvas.clientWidth;
    this.canvas.height = this.canvas.clientHeight;
    const bundleStencilReference = await checkRenderBundleStencilReference(this.device);
    if (!bundleStencilReference) {
      console.warn(
        'WebGPU: draws replayed from render bundles ignore the stencil reference on this browser ' +
          '(miscCaps.supportRenderBundleStencilReference is false); screen-space reflections will render nothing'
      );
    }
    this._deviceCaps = {
      textureCaps: new WebGPUTextureCaps(this),
      framebufferCaps: new WebGPUFramebufferCaps(this),
      miscCaps: new WebGPUMiscCaps(this, bundleStencilReference),
      shaderCaps: new WebGPUShaderCaps(this)
    };
    this.configure();

    this._pipelineCache = new PipelineCache(this);
    this._bindGroupCache = new BindGroupCache(this);
    this._vertexLayoutCache = new VertexLayoutCache();
    this._uploadStaging = new UploadStaging(this);
    this._commandQueue = new CommandQueueImmediate(this);
    this._timestampQueries = new WebGPUTimestampQueryManager(this);
    this._canRender = true;
    this.setViewport(null);
    this.setScissor(null);

    await this.initResizer();
  }
  protected _handleResize(
    _cssWidth: number,
    _cssHeight: number,
    deviceWidth: number,
    deviceHeight: number
  ): void {
    const lastWidth = this.canvas.clientWidth;
    const lastHeight = this.canvas.clientHeight;
    this.canvas.width = deviceWidth;
    this.canvas.height = deviceHeight;
    if (
      (this.canvas.clientWidth !== lastWidth && this.canvas.clientWidth === this.canvas.width) ||
      (this.canvas.clientHeight !== lastHeight && this.canvas.clientHeight === this.canvas.height)
    ) {
      console.warn(
        '[Engine] Canvas intrinsic size affected layout. CSS size locked to prevent feedback loop.'
      );
      this.canvas.style.width = `${lastWidth}px`;
      this.canvas.style.height = `${lastHeight}px`;
    }
    this.createDefaultRenderAttachments();
    this.setViewport(null);
    this.setScissor(null);
  }
  nextFrame(callback: () => void) {
    this._commandQueue.finish().then(callback);
    return 0;
  }
  cancelNextFrame(_handle: number) {
    return;
  }
  clearFrameBuffer(
    clearColor: FrameBufferClearColors,
    clearDepth: Nullable<number>,
    clearStencil: Nullable<number>
  ) {
    this._commandQueue.clear(clearColor, clearDepth, clearStencil);
  }
  // factory
  createGPUTimer() {
    // throw new Error('not implemented');
    return null;
  }
  beginTimestampQuery(label?: string, options?: TimestampQueryOptions): number {
    return this._timestampQueries.begin(label, options);
  }
  endTimestampQuery(id: number): void {
    this._timestampQueries.end(id);
  }
  get debugGroupsEnabled(): boolean {
    return this._debugGroupsEnabled;
  }
  set debugGroupsEnabled(val: boolean) {
    this._debugGroupsEnabled = !!val;
    if (!this._debugGroupsEnabled) {
      // Pops are ignored from now on: groups still open would never close
      this._commandQueue?.clearDebugGroups();
    }
  }
  pushDebugGroup(label: string): void {
    if (this._debugGroupsEnabled) {
      this._commandQueue.pushDebugGroup(label);
    }
  }
  popDebugGroup(): void {
    if (this._debugGroupsEnabled) {
      this._commandQueue.popDebugGroup();
    }
  }
  pollTimestampQuery(query: TimestampQueryHandle): Nullable<TimestampQueryResult> {
    return this._timestampQueries.poll(query);
  }
  resolveTimestampQuery(query: TimestampQueryHandle): Promise<TimestampQueryResult> {
    return this._timestampQueries.resolve(query);
  }
  collectTimestampQueries(filter?: TimestampQueryFilter): TimestampQueryResult[] {
    return this._timestampQueries.collect(filter);
  }
  createRenderStateSet() {
    return new WebGPURenderStateSet(this);
  }
  createBlendingState() {
    return new WebGPUBlendingState();
  }
  createColorState() {
    return new WebGPUColorState();
  }
  createRasterizerState() {
    return new WebGPURasterizerState();
  }
  createDepthState() {
    return new WebGPUDepthState();
  }
  createStencilState() {
    return new WebGPUStencilState();
  }
  createSampler(options: SamplerOptions) {
    return this.fetchSampler(options);
  }
  createTextureFromMipmapData<T extends BaseTexture>(
    data: TextureMipmapData,
    sRGB: boolean,
    options?: TextureCreationOptions
  ) {
    if (!data) {
      console.error(`Device.createTextureFromMipmapData() failed: invalid data`);
      return null;
    }
    if (data.isCubemap) {
      const tex = new WebGPUTextureCube(this);
      tex.createWithMipmapData(data, sRGB, this.parseTextureOptions(options));
      tex.samplerOptions = options?.samplerOptions ?? null;
      return tex as unknown as T;
    } else if (data.isVolume) {
      const tex = new WebGPUTexture3D(this);
      tex.createWithMipmapData(data, this.parseTextureOptions(options));
      tex.samplerOptions = options?.samplerOptions ?? null;
      return tex as unknown as T;
    } else if (data.isArray) {
      const tex = new WebGPUTexture2DArray(this);
      tex.createWithMipmapData(data, this.parseTextureOptions(options));
      tex.samplerOptions = options?.samplerOptions ?? null;
      return tex as unknown as T;
    } else {
      const tex = new WebGPUTexture2D(this);
      tex.createWithMipmapData(data, sRGB, this.parseTextureOptions(options));
      tex.samplerOptions = options?.samplerOptions ?? null;
      return tex as unknown as T;
    }
  }
  createTexture2D(format: TextureFormat, width: number, height: number, options?: TextureCreationOptions) {
    const tex = (options?.texture as WebGPUTexture2D) ?? new WebGPUTexture2D(this);
    if (!tex.isTexture2D()) {
      console.error('createTexture2D() failed: options.texture must be 2d texture');
      return null;
    }
    tex.createEmpty(format, width, height, this.parseTextureOptions(options));
    tex.samplerOptions = options?.samplerOptions ?? null;
    return tex;
  }
  createTexture2DFromImage(element: TextureImageElement, sRGB: boolean, options?: TextureCreationOptions) {
    const tex = (options?.texture as WebGPUTexture2D) ?? new WebGPUTexture2D(this);
    if (!tex.isTexture2D()) {
      console.error('createTexture2DFromImage() failed: options.texture must be 2d texture');
      return null;
    }
    tex.loadFromElement(element, sRGB, this.parseTextureOptions(options));
    tex.samplerOptions = options?.samplerOptions ?? null;
    return tex;
  }
  createTexture2DArray(
    format: TextureFormat,
    width: number,
    height: number,
    depth: number,
    options?: TextureCreationOptions
  ) {
    const tex = (options?.texture as WebGPUTexture2DArray) ?? new WebGPUTexture2DArray(this);
    if (!tex.isTexture2DArray()) {
      console.error('createTexture2DArray() failed: options.texture must be 2d array texture');
      return null;
    }
    tex.createEmpty(format, width, height, depth, this.parseTextureOptions(options));
    tex.samplerOptions = options?.samplerOptions ?? null;
    return tex;
  }
  createTexture2DArrayFromImages(
    elements: TextureImageElement[],
    sRGB: boolean,
    options?: TextureCreationOptions
  ) {
    if (!elements || elements.length === 0) {
      console.error('createTexture2DArrayFromImages() failed: Invalid image elements');
      return null;
    }
    let width = 0;
    let height = 0;
    for (const element of elements) {
      if (width === 0 || height === 0) {
        width = element.width;
        height = element.height;
      } else if (width !== element.width || height !== element.height) {
        console.error('createTexture2DArrayFromImages() failed: Image elements must have the same size');
        return null;
      }
    }
    if (options?.texture && !options.texture.isTexture2DArray()) {
      console.error('createTexture2DArrayFromImages() failed: options.texture must be 2d array texture');
      return null;
    }
    let tex: Nullable<WebGPUTexture2DArray> = options?.texture as WebGPUTexture2DArray;
    if (tex) {
      if (tex.depth !== elements.length) {
        console.error(
          'createTexture2DArrayFromImages() failed: Layer count of options.texture not match the given image elements'
        );
        return null;
      }
      if (tex.width !== width || tex.height !== height) {
        console.error(
          'createTexture2DArrayFromImages() failed: Size of options.texture not match the given image elements'
        );
        return null;
      }
    } else {
      tex = this.createTexture2DArray(
        sRGB ? 'rgba8unorm-srgb' : 'rgba8unorm',
        width,
        height,
        elements.length,
        options
      );
      if (!tex) {
        return null;
      }
      for (let i = 0; i < elements.length; i++) {
        tex.updateFromElement(elements[i], 0, 0, i, 0, 0, width, height);
      }
    }
    tex.samplerOptions = options?.samplerOptions ?? null;
    return tex;
  }
  createTexture3D(
    format: TextureFormat,
    width: number,
    height: number,
    depth: number,
    options?: TextureCreationOptions
  ) {
    const tex = (options?.texture as WebGPUTexture3D) ?? new WebGPUTexture3D(this);
    if (!tex.isTexture3D()) {
      console.error('createTexture3D() failed: options.texture must be 3d texture');
      return null;
    }
    tex.createEmpty(format, width, height, depth, this.parseTextureOptions(options));
    tex.samplerOptions = options?.samplerOptions ?? null;
    return tex;
  }
  createCubeTexture(format: TextureFormat, size: number, options?: TextureCreationOptions) {
    const tex = (options?.texture as WebGPUTextureCube) ?? new WebGPUTextureCube(this);
    if (!tex.isTextureCube()) {
      console.error('createCubeTexture() failed: options.texture must be cube texture');
      return null;
    }
    tex.createEmpty(format, size, this.parseTextureOptions(options));
    tex.samplerOptions = options?.samplerOptions ?? null;
    return tex;
  }
  createTextureVideo(el: HTMLVideoElement, samplerOptions?: SamplerOptions) {
    const tex = new WebGPUTextureVideo(this, el);
    tex.samplerOptions = samplerOptions ?? null;
    return tex;
  }
  copyFramebufferToTexture2D(src: FrameBuffer, index: number, dst: Texture2D, level: number) {
    if (!src?.isFramebuffer() || !dst?.isTexture2D()) {
      console.error('copyFramebufferToTexture2D(): invalid texture');
      return;
    }
    const srcTex = src.getColorAttachments()?.[index];
    if (!srcTex || !srcTex.isTexture2D()) {
      console.error('copyFramebufferToTexture2D(): Color attachment is not a 2D texture');
      return;
    }
    this.copyTexture2D(srcTex, src.getColorAttachmentMipLevel(index), dst, level);
  }
  copyTexture2D(src: Texture2D, srcLevel: number, dst: Texture2D, dstLevel: number) {
    if (!src?.isTexture2D() || !dst?.isTexture2D()) {
      console.error('CopyTexture2D(): invalid texture');
      return;
    }
    if (!Number.isInteger(srcLevel) || srcLevel < 0 || srcLevel >= src.mipLevelCount) {
      console.error('CopyTexture2D(): invalid source mipmap level');
      return;
    }
    if (!Number.isInteger(dstLevel) || dstLevel < 0 || dstLevel >= dst.mipLevelCount) {
      console.error('CopyTexture2D(): invalid destination mipmap level');
      return;
    }
    const srcWidth = Math.max(src.width >> srcLevel, 1);
    const srcHeight = Math.max(src.height >> srcLevel, 1);
    const dstWidth = Math.max(dst.width >> dstLevel, 1);
    const dstHeight = Math.max(dst.height >> dstLevel, 1);
    if (srcWidth !== dstWidth || srcHeight !== dstHeight) {
      console.error('Source texture and destination texture must have same size');
      return;
    }
    if (src.format !== dst.format) {
      console.error('CopyTexture2D(): Source texture and destination texture must have same format');
      return;
    }
    const srcTex = src as WebGPUTexture2D;
    const dstTex = dst as WebGPUTexture2D;
    this._commandQueue.copyTexture(
      srcTex.object!,
      dstTex.object!,
      srcLevel,
      dstLevel,
      srcWidth,
      srcHeight,
      1
    );
  }
  createGPUProgram(params: GPUProgramConstructParams) {
    return new WebGPUProgram(this, params);
  }
  createBindGroup(layout: Immutable<BindGroupLayout>) {
    return new WebGPUBindGroup(this, layout);
  }
  createBuffer(sizeInBytes: number, options: BufferCreationOptions) {
    return new WebGPUBuffer(this, this.parseBufferOptions(options), sizeInBytes);
  }
  copyBuffer(
    sourceBuffer: GPUDataBuffer<unknown>,
    destBuffer: GPUDataBuffer<unknown>,
    srcOffset: number,
    dstOffset: number,
    bytes: number
  ) {
    this._commandQueue.copyBuffer(
      sourceBuffer as WebGPUBuffer,
      destBuffer as WebGPUBuffer,
      srcOffset,
      dstOffset,
      bytes
    );
  }
  createIndexBuffer(
    data: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>,
    options?: BufferCreationOptions
  ) {
    return new WebGPUIndexBuffer(this, data, this.parseBufferOptions(options, 'index'));
  }
  createStructuredBuffer(structureType: PBStructTypeInfo, options: BufferCreationOptions, data?: TypedArray) {
    return new WebGPUStructuredBuffer(this, structureType, this.parseBufferOptions(options), data);
  }
  createVertexLayout(options: VertexLayoutOptions) {
    return new WebGPUVertexLayout(this, options);
  }
  createFrameBuffer(
    colorAttachments: BaseTexture[],
    depthAttachement: BaseTexture,
    options?: FrameBufferOptions
  ) {
    return new WebGPUFrameBuffer(this, colorAttachments, depthAttachement, options);
  }
  setBindGroup(index: number, bindGroup: BindGroup, dynamicOffsets?: Nullable<Iterable<number>>) {
    this._currentBindGroups[index] = bindGroup as WebGPUBindGroup;
    this._currentBindGroupOffsets[index] = dynamicOffsets ?? bindGroup?.getDynamicOffsets() ?? null;
  }
  getBindGroup(index: number): [BindGroup, Nullable<Iterable<number>>] {
    return [this._currentBindGroups[index], this._currentBindGroupOffsets[index]];
  }
  // render related
  setViewport(vp: Nullable<Immutable<number[] | DeviceViewport>>) {
    this._commandQueue.setViewport(vp);
  }
  getViewport(): Immutable<DeviceViewport> {
    return this._commandQueue.getViewport();
  }
  setScissor(scissor: Nullable<Immutable<number[] | DeviceViewport>>) {
    this._commandQueue.setScissor(scissor);
  }
  getScissor(): Immutable<DeviceViewport> {
    return this._commandQueue.getScissor();
  }
  setProgram(program: Nullable<GPUProgram>) {
    this._currentProgram = program as WebGPUProgram;
  }
  getProgram() {
    return this._currentProgram;
  }
  setVertexLayout(vertexData: Nullable<VertexLayout>) {
    this._currentVertexData = vertexData as WebGPUVertexLayout;
  }
  getVertexLayout() {
    return this._currentVertexData;
  }
  setRenderStates(stateSet: Nullable<RenderStateSet>) {
    this._currentStateSet = stateSet as WebGPURenderStateSet;
  }
  getRenderStates() {
    return this._currentStateSet;
  }
  getFramebuffer() {
    return this._commandQueue.getFramebuffer();
  }
  reverseVertexWindingOrder(reverse: boolean): void {
    this._reverseWindingOrder = !!reverse;
  }
  isWindingOrderReversed(): boolean {
    return this._reverseWindingOrder;
  }
  /** @internal */
  isBufferUploading(buffer: WebGPUBuffer) {
    return this._commandQueue.isBufferUploading(buffer);
  }
  /** @internal */
  isTextureUploading(tex: WebGPUBaseTexture) {
    return this._commandQueue.isTextureUploading(tex);
  }
  /** @internal */
  getFramebufferInfo() {
    return this._commandQueue.getFramebufferInfo();
  }
  /** @internal */
  gpuGetObjectHash(obj: GPUObjectBase) {
    return this._gpuObjectHasher.get(obj) ?? null;
  }
  /** @internal */
  gpuSetObjectHash(obj: GPUObjectBase, count: number) {
    return this._gpuObjectHasher.set(obj, count);
  }
  /** @internal */
  gpuRemoveObjectHash(obj: GPUObjectBase) {
    this._gpuObjectHasher.delete(obj);
  }
  /** @internal */
  gpuCreateTexture(desc: GPUTextureDescriptor) {
    const tex = this._device!.createTexture(desc);
    if (tex) {
      this.gpuSetObjectHash(tex, ++this._gpuObjectHashCounter);
      this._debugStats?.trackTexture(tex);
    }
    return tex;
  }
  /** @internal */
  gpuImportExternalTexture(el: HTMLVideoElement) {
    const tex = this._device!.importExternalTexture({ source: el });
    if (tex) {
      this.gpuSetObjectHash(tex, ++this._gpuObjectHashCounter);
    }
    return tex;
  }
  /** @internal */
  gpuCreateSampler(desc: GPUSamplerDescriptor) {
    const sampler = this._device!.createSampler(desc);
    if (sampler) {
      this.gpuSetObjectHash(sampler, ++this._gpuObjectHashCounter);
    }
    return sampler;
  }
  /** @internal */
  gpuCreateBindGroup(desc: GPUBindGroupDescriptor) {
    const bindGroup = this._device!.createBindGroup(desc);
    if (bindGroup) {
      this.gpuSetObjectHash(bindGroup, ++this._gpuObjectHashCounter);
      this._debugStats?.trackBindGroup(bindGroup, desc.label ?? '(no label)');
    }
    return bindGroup;
  }
  /**
   * @internal
   * @param category - Name the buffer is counted under by the resource debug stats
   */
  gpuCreateBuffer(desc: GPUBufferDescriptor, category = 'WrappedBuffer') {
    const buffer = this._device!.createBuffer(desc);
    if (buffer) {
      this.gpuSetObjectHash(buffer, ++this._gpuObjectHashCounter);
      this._debugStats?.trackBuffer(buffer, desc.size, category);
    }
    return buffer;
  }
  /** @internal */
  gpuCreateTextureView(texture: GPUTexture, desc?: GPUTextureViewDescriptor) {
    const view = texture?.createView(desc);
    if (view) {
      this.gpuSetObjectHash(view, ++this._gpuObjectHashCounter);
    }
    return view;
  }
  /** @internal */
  gpuCreateRenderPipeline(desc: GPURenderPipelineDescriptor) {
    const pipeline = this._device!.createRenderPipeline(desc);
    if (pipeline) {
      this.gpuSetObjectHash(pipeline, ++this._gpuObjectHashCounter);
    }
    return pipeline;
  }
  /** @internal */
  gpuCreateComputePipeline(desc: GPUComputePipelineDescriptor) {
    const pipeline = this._device!.createComputePipeline(desc);
    if (pipeline) {
      this.gpuSetObjectHash(pipeline, ++this._gpuObjectHashCounter);
    }
    return pipeline;
  }
  /** @internal */
  fetchVertexLayout(hash: string) {
    return this._vertexLayoutCache.fetchVertexLayout(hash);
  }
  /** @internal */
  fetchSampler(options: SamplerOptions) {
    return this._samplerCache.fetchSampler(options);
  }
  /** @internal */
  fetchBindGroupLayout(desc: Immutable<BindGroupLayout>) {
    return this._bindGroupCache.fetchBindGroupLayout(desc);
  }
  flush(): void {
    this._commandQueue.flush();
  }
  /** @internal Submit pending GPU work only if there is any, without forcing an empty submit. */
  flushIfPending(): void {
    if (this._commandQueue.hasActiveWork()) {
      this._commandQueue.flush();
    }
  }
  /**
   * @internal
   * Schedule a microtask that submits any pending GPU work. Used by readbacks so a standalone
   * copy (issued outside a render frame) still gets submitted, while inside a render frame the
   * microtask runs after the normal end-of-frame submit and becomes a no-op — i.e. it never
   * introduces a mid-frame submit.
   */
  scheduleAutoFlush(): void {
    if (this._autoFlushScheduled) {
      return;
    }
    this._autoFlushScheduled = true;
    queueMicrotask(() => {
      this._autoFlushScheduled = false;
      this.flushIfPending();
    });
  }
  async readPixels(index: number, x: number, y: number, w: number, h: number, buffer: TypedArray) {
    const fb = this.getFramebuffer();
    const format = fb ? fb.getColorAttachment(index)?.format : textureFormatInvMap[this._backBufferFormat];
    if (format) {
      const pixelSize = getTextureFormatBlockSize(format);
      const bufferSize = w * h * pixelSize;
      const stagingBuffer = this.createBuffer(bufferSize, {
        usage: 'read'
      });
      try {
        this.readPixelsToBuffer(index, x, y, w, h, stagingBuffer);
        const data = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        await stagingBuffer.getBufferSubData(data);
      } finally {
        stagingBuffer.dispose();
      }
    } else {
      console.error('readPixels() failed: missing color attachment or unrecognized format');
    }
  }
  readPixelsToBuffer(index: number, x: number, y: number, w: number, h: number, buffer: GPUDataBuffer) {
    const fb = this.getFramebuffer();
    const attachment = fb?.getColorAttachment(index);
    const colorAttachment = fb ? (attachment?.object as GPUTexture) : this.backbufferTexture;
    const texFormat = fb ? attachment?.format : textureFormatInvMap[this._backBufferFormat];
    if (colorAttachment && texFormat) {
      const layer =
        !fb || !attachment
          ? 0
          : attachment.isTextureCube()
            ? fb.getColorAttachmentCubeFace(index)
            : attachment.isTexture2DArray() || attachment.isTexture3D()
              ? fb.getColorAttachmentLayer(index)
              : 0;
      const level = fb?.getColorAttachmentMipLevel(index) ?? 0;
      WebGPUBaseTexture.copyTexturePixelsToBuffer(
        this,
        colorAttachment,
        texFormat,
        x,
        y,
        w,
        h,
        layer,
        level,
        buffer
      );
    } else {
      console.error('readPixelsToBuffer() failed: missing color attachment or unrecognized format');
    }
  }
  looseContext() {
    // not implemented
  }
  restoreContext() {
    // not implemented
  }
  beginCapture() {
    if (this._captureRenderBundle) {
      throw new Error('Device.beginCapture() failed: device is already capturing draw commands');
    }
    const frameBuffer = this.getFramebufferInfo();
    const desc: GPURenderBundleEncoderDescriptor = {
      colorFormats: frameBuffer.colorFormats,
      depthStencilFormat: frameBuffer.depthFormat,
      sampleCount: frameBuffer.sampleCount
    };
    this._captureRenderBundle = {
      dc: 0,
      encoder: this._device!.createRenderBundleEncoder(desc),
      renderBundle: null
    };
  }
  endCapture() {
    if (!this._captureRenderBundle) {
      throw new Error('Device.endCapture() failed: device is not capturing draw commands');
    }
    this._captureRenderBundle.renderBundle = this._captureRenderBundle.encoder.finish();
    const ret = this._captureRenderBundle;
    this._captureRenderBundle = null;
    return ret;
  }
  protected _executeRenderBundle(renderBundle: RenderBundle) {
    this._commandQueue.executeRenderBundle(
      (renderBundle as WebGPURenderBundle).renderBundle as GPURenderBundle,
      (renderBundle as WebGPURenderBundle).stencilRef
    );
    return (renderBundle as WebGPURenderBundle).dc;
  }
  /**
   * Notes the stencil reference of a draw being captured. Draws the pass sets it for
   * one at a time cannot each have their own in a bundle, so a bundle mixing them
   * replays all with the first.
   */
  private captureStencilRef() {
    const stencil = this._currentStateSet?.stencilState;
    if (!stencil?.enabled) {
      return;
    }
    const capture = this._captureRenderBundle!;
    if (capture.stencilRef === undefined) {
      capture.stencilRef = stencil.ref;
    } else if (capture.stencilRef !== stencil.ref && !warnedStencilRefConflict) {
      warnedStencilRefConflict = true;
      console.warn(
        `Render bundle captures draws with stencil references ${capture.stencilRef} and ${stencil.ref}; it replays all of them with ${capture.stencilRef}`
      );
    }
  }
  bufferUpload(buffer: WebGPUBuffer, offset: number, size: number) {
    this._commandQueue.bufferUpload(buffer, offset, size);
  }
  textureUpload(tex: WebGPUBaseTexture) {
    this._commandQueue.textureUpload(tex);
  }
  flushUploads() {
    this._commandQueue.flushUploads();
  }
  /** @internal */
  createTimestampResolveCommandBuffer() {
    return this._timestampQueries.createResolveCommandBuffer();
  }
  /** @internal */
  onTimestampCommandBuffersSubmitted() {
    this._timestampQueries.onSubmitted();
  }
  /** @internal */
  protected _setFramebuffer(rt: FrameBuffer) {
    this._commandQueue.setFramebuffer(rt as WebGPUFrameBuffer);
  }
  /** @internal */
  protected onBeginFrame() {
    if (this._canRender) {
      this._commandQueue.beginFrame();
      if (this._beginFrameCounter === 1) {
        this._timestampQueries.beginFrame();
      }
      return true;
    } else {
      return false;
    }
  }
  /** @internal */
  protected shouldSkipFrame(): boolean {
    return this._maxFramesInFlight > 0 && this._framesInFlight >= this._maxFramesInFlight;
  }
  protected onEndFrame() {
    const frameTime = this._timestampQueries.endFrame();
    this._timestampQueries.autoCloseOpenScopes();
    this._commandQueue.endFrame();
    this._debugStats?.frameSubmitted(this._device.queue);
    if (this._deferredPresent) {
      // When the held frame was done, for auto pacing.
      const vsyncTime = this.deferredFrameVsync;
      const hold = this.deferredFrameHold;
      void this._device.queue.onSubmittedWorkDone().then(
        () => this.reportDeferredFrameDone(vsyncTime, hold, performance.now()),
        () => undefined
      );
    }
    // Track the frame until the GPU reports it finished. Only counted when a
    // bound is set, so an unbounded device does not accumulate callbacks; the
    // count is also what shouldSkipFrame compares against, so it must be
    // advanced here, after the frame's submit, and never for a skipped frame.
    if (this._maxFramesInFlight > 0) {
      this._framesInFlight++;
      void this._device.queue.onSubmittedWorkDone().then(
        () => {
          this._framesInFlight--;
        },
        () => {
          this._framesInFlight--;
        }
      );
    }

    void frameTime?.then((result) => {
      if (result.frameId >= this._latestGPUFrameId) {
        this._latestGPUFrameId = result.frameId;
        this._frameInfo.elapsedTimeGPU = result.status === 'resolved' ? result.durationMs : 0;
      }
    });
  }
  /** @internal */
  protected _draw(primitiveType: PrimitiveType, first: number, count: number) {
    this._commandQueue.draw(
      this._currentProgram!,
      this._currentVertexData!,
      this._currentStateSet!,
      this._currentBindGroups,
      this._currentBindGroupOffsets,
      primitiveType,
      first,
      count,
      1
    );
    if (this._captureRenderBundle) {
      this._captureRenderBundle.dc++;
      this.captureStencilRef();
      this._commandQueue.capture(
        this._captureRenderBundle.encoder,
        this._currentProgram!,
        this._currentVertexData!,
        this._currentStateSet!,
        this._currentBindGroups,
        this._currentBindGroupOffsets,
        primitiveType,
        first,
        count,
        1
      );
    }
  }
  /** @internal */
  protected _drawInstanced(primitiveType: PrimitiveType, first: number, count: number, numInstances: number) {
    this._commandQueue.draw(
      this._currentProgram!,
      this._currentVertexData!,
      this._currentStateSet!,
      this._currentBindGroups,
      this._currentBindGroupOffsets,
      primitiveType,
      first,
      count,
      numInstances
    );
    if (this._captureRenderBundle) {
      this._captureRenderBundle.dc++;
      this.captureStencilRef();
      this._commandQueue.capture(
        this._captureRenderBundle.encoder,
        this._currentProgram!,
        this._currentVertexData!,
        this._currentStateSet!,
        this._currentBindGroups,
        this._currentBindGroupOffsets,
        primitiveType,
        first,
        count,
        numInstances
      );
    }
  }
  /** @internal */
  protected _drawIndirect(
    primitiveType: PrimitiveType,
    indirectBuffer: GPUDataBuffer,
    indirectOffset: number
  ) {
    this.drawIndirectInternal(primitiveType, indirectBuffer, indirectOffset, false);
  }
  /** @internal */
  protected _drawIndexedIndirect(
    primitiveType: PrimitiveType,
    indirectBuffer: GPUDataBuffer,
    indirectOffset: number
  ) {
    this.drawIndirectInternal(primitiveType, indirectBuffer, indirectOffset, true);
  }
  /** @internal */
  private drawIndirectInternal(
    primitiveType: PrimitiveType,
    indirectBuffer: GPUDataBuffer,
    indirectOffset: number,
    indexed: boolean
  ) {
    const buffer = indirectBuffer as unknown as WebGPUBuffer;
    if (!(indirectBuffer.usage & GPUResourceUsageFlags.BF_INDIRECT)) {
      console.error(
        `${indexed ? 'drawIndexedIndirect' : 'drawIndirect'}(): indirect buffer must be created with 'indirect' usage`
      );
      return;
    }
    if (indirectOffset % 4 !== 0) {
      console.error(
        `${indexed ? 'drawIndexedIndirect' : 'drawIndirect'}(): indirect offset must be a multiple of 4`
      );
      return;
    }
    const requiredSize = indirectOffset + (indexed ? 20 : 16);
    if (requiredSize > indirectBuffer.byteLength) {
      console.error(
        `${indexed ? 'drawIndexedIndirect' : 'drawIndirect'}(): indirect buffer too small, requires ${requiredSize} bytes but buffer is ${indirectBuffer.byteLength} bytes`
      );
      return;
    }
    const object = buffer.object;
    if (!object) {
      return;
    }
    const indirect = { buffer: object, offset: indirectOffset, indexed };
    this._commandQueue.drawIndirect(
      this._currentProgram!,
      this._currentVertexData!,
      this._currentStateSet!,
      this._currentBindGroups,
      this._currentBindGroupOffsets,
      primitiveType,
      indirect
    );
    if (this._captureRenderBundle) {
      // Render bundles replay indirect draws reading the arguments as they are at execution
      this._captureRenderBundle.dc++;
      this.captureStencilRef();
      this._commandQueue.captureIndirect(
        this._captureRenderBundle.encoder,
        this._currentProgram!,
        this._currentVertexData!,
        this._currentStateSet!,
        this._currentBindGroups,
        this._currentBindGroupOffsets,
        primitiveType,
        indirect
      );
    }
  }
  /** @internal */
  protected _compute(workgroupCountX: number, workgroupCountY: number, workgroupCountZ: number) {
    this._commandQueue.compute(
      this._currentProgram!,
      this._currentBindGroups,
      this._currentBindGroupOffsets,
      workgroupCountX,
      workgroupCountY,
      workgroupCountZ
    );
  }
  protected _computeIndirect(indirectBuffer: GPUDataBuffer, indirectOffset: number) {
    const buffer = indirectBuffer as unknown as WebGPUBuffer;
    if (!(indirectBuffer.usage & GPUResourceUsageFlags.BF_INDIRECT)) {
      console.error(`computeIndirect(): indirect buffer must be created with 'indirect' usage`);
      return;
    }
    if (indirectOffset % 4 !== 0) {
      console.error(`computeIndirect(): indirect offset must be a multiple of 4`);
      return;
    }
    const requiredSize = indirectOffset + 12;
    if (requiredSize > indirectBuffer.byteLength) {
      console.error(
        `computeIndirect(): indirect buffer too small, requires ${requiredSize} bytes but buffer is ${indirectBuffer.byteLength} bytes`
      );
      return;
    }
    if (!buffer.object) {
      return;
    }
    this._commandQueue.computeIndirect(
      this._currentProgram!,
      this._currentBindGroups,
      this._currentBindGroupOffsets,
      buffer,
      indirectOffset
    );
  }
  private configure() {
    this._backBufferFormat = navigator.gpu.getPreferredCanvasFormat();
    this._depthFormat = this._deviceCaps.framebufferCaps.supportDepth32floatStencil8
      ? 'depth32float-stencil8'
      : 'depth24plus-stencil8';
    this._context!.configure({
      device: this._device!,
      format: this._backBufferFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
      alphaMode: 'opaque',
      colorSpace: 'srgb'
    });
    this.createDefaultRenderAttachments();
  }
  private createDefaultRenderAttachments() {
    const width = Math.max(1, this.canvas.width);
    const height = Math.max(1, this.canvas.height);
    this._defaultMSAAColorTexture?.destroy();
    this._defaultMSAAColorTexture = null;
    this._defaultMSAAColorTextureView = null;
    this._defaultDepthTexture?.destroy();
    if (this._sampleCount > 1) {
      this._defaultMSAAColorTexture = this.gpuCreateTexture({
        size: {
          width,
          height,
          depthOrArrayLayers: 1
        },
        format: this._backBufferFormat,
        dimension: '2d',
        mipLevelCount: 1,
        sampleCount: this._sampleCount,
        usage: GPUTextureUsage.RENDER_ATTACHMENT
      });
      this._defaultMSAAColorTextureView = this._defaultMSAAColorTexture.createView();
    }
    this._defaultDepthTexture = this.gpuCreateTexture({
      size: {
        width,
        height,
        depthOrArrayLayers: 1
      },
      format: this._depthFormat,
      dimension: '2d',
      mipLevelCount: 1,
      sampleCount: this._sampleCount,
      usage: GPUTextureUsage.RENDER_ATTACHMENT
    });
    this._defaultDepthTextureView = this._defaultDepthTexture.createView();
    this._defaultRenderPassDesc = {
      label: `mainRenderPass:${this._sampleCount}`,
      colorAttachments: [
        {
          view: this._sampleCount > 1 ? this._defaultMSAAColorTextureView : null,
          resolveTarget: undefined,
          loadOp: 'clear',
          clearValue: [0, 0, 0, 0],
          storeOp: 'store'
        } as GPURenderPassColorAttachment
      ],
      depthStencilAttachment: {
        view: this._defaultDepthTextureView,
        depthLoadOp: 'clear',
        depthClearValue: DEPTH_CLEAR_VALUE,
        depthStoreOp: 'store',
        stencilLoadOp: 'clear',
        stencilClearValue: 0,
        stencilStoreOp: 'store'
      }
    };
  }
}
