import type { Vector4, TypedArray, Immutable, Nullable } from '@zephyr3d/base';
import { DEPTH_CLEAR_VALUE, REVERSE_Z, makeObservable } from '@zephyr3d/base';
import type {
  FrameBufferOptions,
  SamplerOptions,
  TextureSampler,
  Texture2D,
  VertexLayout,
  GPUDataBuffer,
  FrameBuffer,
  GPUProgram,
  BindGroup,
  BindGroupLayout,
  TextureMipmapData,
  TextureImageElement,
  TextureCreationOptions,
  BufferCreationOptions,
  VertexLayoutOptions,
  BaseTexture,
  GPUProgramConstructParams,
  RenderProgramConstructParams,
  DeviceOptions,
  DeviceViewport,
  DeviceCaps,
  PrimitiveType,
  TextureFormat,
  RenderStateSet,
  PBStructTypeInfo,
  DeviceBackend,
  DeviceEventMap,
  AbstractDevice,
  FrameBufferClearColors,
  RenderBundle,
  PipelineCacheData,
  PipelinePrecompileOptions
} from '@zephyr3d/device';
import {
  hasAlphaChannel,
  hasRedChannel,
  hasGreenChannel,
  hasBlueChannel,
  isIntegerTextureFormat,
  isSignedTextureFormat,
  isFloatTextureFormat,
  getTextureFormatBlockSize,
  isCompressedTextureFormat,
  hasDepthChannel,
  BaseDevice,
  PBPrimitiveType,
  PBPrimitiveTypeInfo,
  VERTEX_ATTRIB_DIFFUSE
} from '@zephyr3d/device';
import { WebGLError } from './utils';
import { WebGLEnum } from './webgl_enum';
import { WebGLTexture2D } from './texture2d_webgl';
import { WebGLTexture2DArray } from './texture2darray_webgl';
import { WebGLTexture3D } from './texture3d_webgl';
import { WebGLTextureCube } from './texturecube_webgl';
import { WebGLTextureVideo } from './texturevideo_webgl';
import { WebGLVertexLayout } from './vertexlayout_webgl';
import { WebGLGPUBuffer } from './buffer_webgl';
import { WebGLIndexBuffer } from './indexbuffer_webgl';
import { WebGLFrameBuffer } from './framebuffer_webgl';
import {
  WebGLBlendingState,
  WebGLColorState,
  WebGLDepthState,
  WebGLRasterizerState,
  WebGLRenderStateSet,
  WebGLStencilState
} from './renderstate_webgl';
import type { DrawBuffersIndexedEXT } from './renderstate_webgl';
import { GPUTimer } from './gpu_timer';
import { WebGLPipelineRecorder } from './pipeline_recorder';
import { WebGLPipelinePrecompiler } from './pipeline_precompiler';
import { WebGLTextureCaps, WebGLFramebufferCaps, WebGLMiscCaps, WebGLShaderCaps } from './capabilities_webgl';
import { WebGLBindGroup } from './bindgroup_webgl';
import { WebGLGPUProgram } from './gpuprogram_webgl';
import { primitiveTypeMap, typeMap } from './constants_webgl';
import { SamplerCache } from './sampler_cache';
import { WebGLStructuredBuffer } from './structuredbuffer_webgl';
import type { WebGLTextureSampler } from './sampler_webgl';
import type { WebGLBaseTexture } from './basetexture_webgl';

declare global {
  interface WebGL2RenderingContext {
    _currentFramebuffer?: Nullable<WebGLFrameBuffer>;
    _currentProgram?: Nullable<WebGLGPUProgram>;
    _drawBuffersIndexedExt?: Nullable<DrawBuffersIndexedEXT>;
  }
}

type VAOObject = WebGLVertexArrayObject | WebGLVertexArrayObjectOES;

type WebGLRenderBundle = {
  program: Nullable<WebGLGPUProgram>;
  bindGroups: WebGLBindGroup[];
  bindGroupOffsets: Nullable<Iterable<number>>[];
  vertexLayout: Nullable<WebGLVertexLayout>;
  primitiveType: PrimitiveType;
  renderStateSet: Nullable<RenderStateSet>;
  first: number;
  count: number;
  numInstances: number;
}[];

export interface VertexArrayObjectEXT {
  createVertexArray: () => VAOObject;
  bindVertexArray: (arrayObject: Nullable<VAOObject>) => void;
  deleteVertexArray: (arrayObject: VAOObject) => void;
  isVertexArray: (arrayObject: VAOObject) => GLboolean;
}

export interface InstancedArraysEXT {
  drawArraysInstanced: (mode: GLenum, first: GLint, count: GLsizei, primcount: GLsizei) => void;
  drawElementsInstanced: (
    mode: GLenum,
    count: GLsizei,
    type: GLenum,
    offset: GLintptr,
    primcount: GLsizei
  ) => void;
  vertexAttribDivisor: (index: GLuint, divisor: GLuint) => void;
}

export interface DrawBuffersEXT {
  drawBuffers(buffers: number[]): void;
}

interface OESDrawBuffersIndexed {
  enableiOES(target: number, index: number): void;
  disableiOES(target: number, index: number): void;
  blendEquationSeparateiOES(index: number, modeRGB: number, modeAlpha: number): void;
  blendFuncSeparateiOES(
    index: number,
    srcRGB: number,
    dstRGB: number,
    srcAlpha: number,
    dstAlpha: number
  ): void;
  colorMaskiOES(index: number, r: boolean, g: boolean, b: boolean, a: boolean): void;
}

const typeU16 = PBPrimitiveTypeInfo.getCachedTypeInfo(PBPrimitiveType.U16);
const tempInt32Array = new Int32Array(4);
const tempUint32Array = new Uint32Array(4);

function getFrameBufferClearColor(
  clearColor: FrameBufferClearColors | undefined,
  targetIndex: number
): Nullable<Vector4> {
  if (!clearColor) {
    return null;
  }
  if (Array.isArray(clearColor)) {
    return (clearColor as readonly Nullable<Vector4>[])[targetIndex] ?? null;
  }
  return clearColor as Vector4;
}

function hasFrameBufferClearColor(
  clearColor: FrameBufferClearColors | undefined,
  targetCount: number
): boolean {
  if (!clearColor || targetCount <= 0) {
    return false;
  }
  if (Array.isArray(clearColor)) {
    for (let i = 0; i < Math.min(clearColor.length, targetCount); i++) {
      if (clearColor[i]) {
        return true;
      }
    }
    return false;
  }
  return true;
}

function validateFrameBufferClearColors(clearColor: FrameBufferClearColors | undefined, targetCount: number) {
  if (Array.isArray(clearColor) && clearColor.length > targetCount) {
    console.error(
      `clearFrameBuffer(): clear color count (${clearColor.length}) exceeds framebuffer color attachment count (${targetCount})`
    );
  }
}

function clearWebGL2ColorAttachment(
  gl: WebGL2RenderingContext,
  index: number,
  format: TextureFormat,
  clearColor: Vector4
) {
  if (isIntegerTextureFormat(format)) {
    if (isSignedTextureFormat(format)) {
      tempInt32Array[0] = clearColor[0];
      tempInt32Array[1] = clearColor[1];
      tempInt32Array[2] = clearColor[2];
      tempInt32Array[3] = clearColor[3];
      gl.clearBufferiv(WebGLEnum.COLOR, index, tempInt32Array);
    } else {
      tempUint32Array[0] = clearColor[0];
      tempUint32Array[1] = clearColor[1];
      tempUint32Array[2] = clearColor[2];
      tempUint32Array[3] = clearColor[3];
      gl.clearBufferuiv(WebGLEnum.COLOR, index, tempUint32Array);
    }
  } else {
    gl.clearBufferfv(WebGLEnum.COLOR, index, clearColor);
  }
}

export class WebGLDevice extends BaseDevice {
  private readonly _context: WebGL2RenderingContext;
  private readonly _msaaSampleCount: number;
  private readonly _loseContextExtension: Nullable<WEBGL_lose_context>;
  private _contextLost: boolean;
  private _clipSpaceZeroToOne = false;
  private _isRendering: boolean;
  private _reverseWindingOrder: boolean;
  /** Framebuffer frames render to while they are shown at a later refresh, see setDeferredPresent. */
  private _presentProxy: Nullable<FrameBuffer>;
  private _presentProgram: Nullable<GPUProgram>;
  private _presentBindGroup: Nullable<BindGroup>;
  private _presentVertexLayout: Nullable<VertexLayout>;
  private _presentStates: Nullable<RenderStateSet>;
  /** Signalled when the GPU is done with the held frame, with the frame's vsync time and hold. */
  private _presentFence: Nullable<WebGLSync>;
  private _presentFenceVsync: number;
  private _presentFenceHold: number;
  private _deferredPresent: boolean;
  private _deviceCaps!: DeviceCaps;
  private _vaoExt!: VertexArrayObjectEXT;
  private _instancedArraysExt!: InstancedArraysEXT;
  private _drawBuffersExt!: DrawBuffersEXT;
  private _drawBuffersIndexedExt: Nullable<DrawBuffersIndexedEXT>;
  private _currentProgram: Nullable<WebGLGPUProgram>;
  private _currentVertexData: Nullable<WebGLVertexLayout>;
  private _currentStateSet: Nullable<WebGLRenderStateSet>;
  private _currentBindGroups: WebGLBindGroup[];
  private _currentBindGroupOffsets: Nullable<Iterable<number>>[];
  private _currentViewport: DeviceViewport;
  private _currentScissorRect: DeviceViewport;
  private _samplerCache: SamplerCache;
  private _captureRenderBundle: Nullable<WebGLRenderBundle>;
  private _deviceUniformBuffers: WebGLBuffer[];
  private _deviceUniformBufferOffsets: number[];
  private _bindTextures: Record<number, Nullable<WebGLTexture>[]>;
  private _bindSamplers: WebGLSampler[];
  private _readFormats: Record<
    string,
    {
      format: number;
      type: number;
    }
  >;
  private readonly _adapterInfo: { vendor: string; renderer: string; version: string };
  private readonly _pipelineRecorder: WebGLPipelineRecorder;
  private readonly _pipelinePrecompiler: WebGLPipelinePrecompiler;
  constructor(backend: DeviceBackend, cvs: HTMLCanvasElement, options?: DeviceOptions) {
    super(cvs, backend, options?.dpr);
    this._pipelineRecorder = new WebGLPipelineRecorder();
    this._pipelinePrecompiler = new WebGLPipelinePrecompiler(this);
    this._isRendering = false;
    this._captureRenderBundle = null;
    this._msaaSampleCount = options?.msaa ? 4 : 1;
    const context = this.canvas.getContext('webgl2', {
      antialias: !!options?.msaa,
      depth: true,
      stencil: true,
      premultipliedAlpha: false
    });
    if (!context) {
      throw new Error('WebGL2 is not available: zephyr3d no longer supports WebGL1');
    }
    this._adapterInfo = {
      vendor: context.getParameter(context.VENDOR),
      renderer: context.getParameter(context.RENDERER),
      version: context.getParameter(context.VERSION)
    };
    this._contextLost = false;
    this._drawBuffersIndexedExt = null;
    this._reverseWindingOrder = false;
    this._presentProxy = null;
    this._presentProgram = null;
    this._presentBindGroup = null;
    this._presentVertexLayout = null;
    this._presentStates = null;
    this._presentFence = null;
    this._presentFenceVsync = 0;
    this._presentFenceHold = 1;
    this._deferredPresent = false;
    this._context = context;
    this._currentProgram = null;
    this._currentVertexData = null;
    this._currentStateSet = null;
    this._currentBindGroups = [];
    this._currentBindGroupOffsets = [];
    this._currentViewport = {
      x: 0,
      y: 0,
      width: this.deviceXToScreen(this.canvas.width),
      height: this.deviceYToScreen(this.canvas.height),
      default: true
    };
    this._currentScissorRect = {
      x: 0,
      y: 0,
      width: this.deviceXToScreen(this.canvas.width),
      height: this.deviceYToScreen(this.canvas.height),
      default: true
    };
    this._deviceUniformBuffers = [];
    this._deviceUniformBufferOffsets = [];
    this._bindTextures = {
      [WebGLEnum.TEXTURE_2D]: [],
      [WebGLEnum.TEXTURE_CUBE_MAP]: [],
      [WebGLEnum.TEXTURE_3D]: [],
      [WebGLEnum.TEXTURE_2D_ARRAY]: []
    };
    this._bindSamplers = [];
    this._samplerCache = new SamplerCache(this);
    this._loseContextExtension = this._context.getExtension('WEBGL_lose_context');
    this._readFormats = {};
    this.canvas.addEventListener(
      'webglcontextlost',
      (evt) => {
        this._contextLost = true;
        evt.preventDefault();
        this.handleContextLost();
      },
      false
    );
    this.canvas.addEventListener(
      'webglcontextrestored',
      () => {
        this._contextLost = false;
        this.handleContextRestored();
      },
      false
    );
  }
  get context() {
    return this._context;
  }
  getAdapterInfo() {
    return this._adapterInfo;
  }
  getFrameBufferSampleCount() {
    return this.getFramebuffer()?.getSampleCount() ?? this._msaaSampleCount;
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
  isContextLost() {
    return this._contextLost;
  }
  getDeviceCaps(): Immutable<DeviceCaps> {
    return this._deviceCaps;
  }
  get clipSpaceZeroToOne(): boolean {
    return this._clipSpaceZeroToOne;
  }
  get vaoExt() {
    return this._vaoExt;
  }
  get instancedArraysExt() {
    return this._instancedArraysExt;
  }
  get drawBuffersExt() {
    return this._drawBuffersExt;
  }
  get drawBuffersIndexedExt() {
    return this._drawBuffersIndexedExt;
  }
  getDrawingBufferWidth() {
    return this._context._currentFramebuffer?.getWidth() || this._context.drawingBufferWidth;
  }
  getDrawingBufferHeight() {
    return this._context._currentFramebuffer?.getHeight() || this._context.drawingBufferHeight;
  }
  getBackBufferWidth() {
    return this.canvas.width;
  }
  getBackBufferHeight() {
    return this.canvas.height;
  }
  invalidateBindingTextures() {
    this._bindTextures = {
      [WebGLEnum.TEXTURE_2D]: [],
      [WebGLEnum.TEXTURE_CUBE_MAP]: [],
      [WebGLEnum.TEXTURE_3D]: [],
      [WebGLEnum.TEXTURE_2D_ARRAY]: []
    };
  }
  bindTexture(
    target: number,
    layer: number,
    texture: Nullable<WebGLBaseTexture>,
    sampler?: Nullable<WebGLTextureSampler>
  ) {
    const tex = texture?.object ?? null;
    const gl = this._context;
    gl.activeTexture(WebGLEnum.TEXTURE0 + layer);
    if (this._bindTextures[target][layer] !== tex) {
      gl.bindTexture(target, tex);
      this._bindTextures[target][layer] = tex;
    }
    const samp = sampler?.object ?? null;
    if (samp && this._bindSamplers[layer] !== samp) {
      gl.bindSampler(layer, samp);
      this._bindSamplers[layer] = samp;
    }
  }
  bindUniformBuffer(index: number, buffer: WebGLGPUBuffer, offset: number) {
    if (
      this._deviceUniformBuffers[index] !== buffer.object ||
      this._deviceUniformBufferOffsets[index] !== offset
    ) {
      if (offset) {
        (this.context as WebGL2RenderingContext).bindBufferRange(
          WebGLEnum.UNIFORM_BUFFER,
          index,
          buffer.object,
          offset,
          buffer.byteLength - offset
        );
      } else {
        (this.context as WebGL2RenderingContext).bindBufferBase(
          WebGLEnum.UNIFORM_BUFFER,
          index,
          buffer.object
        );
      }
      this._deviceUniformBuffers[index] = buffer.object!;
      this._deviceUniformBufferOffsets[index] = offset;
    }
  }
  async initContext() {
    this.initContextState();
    await this.initResizer();
    /*
    this.on('resize', () => {
      const width = Math.max(1, Math.round(this.canvas.clientWidth * this._dpr));
      const height = Math.max(1, Math.round(this.canvas.clientHeight * this._dpr));
      if (width !== this.canvas.width || height !== this.canvas.height) {
        this.canvas.width = width;
        this.canvas.height = height;
        this.setViewport(this._currentViewport);
        this.setScissor(this._currentScissorRect);
      }
    });
    this.dispatchEvent('resize', this.canvas.clientWidth, this.canvas.clientHeight);
    */
  }
  protected _handleResize(_cssWidth: number, _cssHeight: number, deviceWidth: number, deviceHeight: number) {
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
    this.setViewport(this._currentViewport);
    this.setScissor(this._currentScissorRect);
  }
  clearFrameBuffer(
    clearColor: FrameBufferClearColors,
    clearDepth: Nullable<number>,
    clearStencil: Nullable<number>
  ) {
    const gl = this._context;
    const targetCount = gl._currentFramebuffer?.getColorAttachments().length ?? 1;
    validateFrameBufferClearColors(clearColor, targetCount);
    const colorFlag = hasFrameBufferClearColor(clearColor, targetCount) ? gl.COLOR_BUFFER_BIT : 0;
    const depthFlag = typeof clearDepth === 'number' ? gl.DEPTH_BUFFER_BIT : 0;
    const stencilFlag = typeof clearStencil === 'number' ? gl.STENCIL_BUFFER_BIT : 0;
    if (colorFlag || depthFlag || stencilFlag) {
      // Clears honour the write masks, and the masks are whatever the last draw
      // left behind. Reset them so a clear means the whole attachment, which is
      // what WebGPU's load operation does regardless of any pipeline mask.
      WebGLDepthState.applyDefaults(this._context);
      WebGLColorState.applyDefaults(this._context);
      if (gl._currentFramebuffer) {
        if (depthFlag || stencilFlag) {
          const depthAttachment = gl._currentFramebuffer.getDepthAttachment();
          if (depthAttachment) {
            gl.clearBufferfi(WebGLEnum.DEPTH_STENCIL, 0, clearDepth ?? DEPTH_CLEAR_VALUE, clearStencil ?? 0);
          }
        }
        if (colorFlag) {
          const attachments = gl._currentFramebuffer.getColorAttachments();
          for (let i = 0; i < attachments.length; i++) {
            const color = getFrameBufferClearColor(clearColor, i);
            if (color) {
              clearWebGL2ColorAttachment(gl, i, attachments[i].format, color);
            }
          }
        }
      } else {
        let clearFlag = depthFlag | stencilFlag;
        if (colorFlag) {
          const color = getFrameBufferClearColor(clearColor, 0);
          if (color) {
            gl.clearColor(color[0], color[1], color[2], color[3]);
            clearFlag |= gl.COLOR_BUFFER_BIT;
          }
        }
        if (depthFlag) {
          gl.clearDepth(clearDepth as number);
        }
        if (stencilFlag) {
          gl.clearStencil(clearStencil as number);
        }
        if (clearFlag) {
          gl.clear(clearFlag);
        }
      }
      (gl._currentFramebuffer as WebGLFrameBuffer)?.tagDraw();
      (gl._currentFramebuffer as WebGLFrameBuffer)?.invalidateMipmaps();
    }
  }
  // factory
  createGPUTimer() {
    return new GPUTimer(this);
  }
  createRenderStateSet() {
    return new WebGLRenderStateSet(this._context);
  }
  createBlendingState() {
    return new WebGLBlendingState();
  }
  createColorState() {
    return new WebGLColorState();
  }
  createRasterizerState() {
    return new WebGLRasterizerState();
  }
  createDepthState() {
    return new WebGLDepthState();
  }
  createStencilState() {
    return new WebGLStencilState();
  }
  createSampler(options: SamplerOptions) {
    return this._samplerCache.fetchSampler(options) as TextureSampler;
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
      const tex = new WebGLTextureCube(this);
      tex.createWithMipmapData(data, sRGB, this.parseTextureOptions(options));
      tex.samplerOptions = options?.samplerOptions ?? null;
      return tex as unknown as T;
    } else if (data.isVolume) {
      const tex = new WebGLTexture3D(this);
      tex.createWithMipmapData(data, this.parseTextureOptions(options));
      tex.samplerOptions = options?.samplerOptions ?? null;
      return tex as unknown as T;
    } else if (data.isArray) {
      const tex = new WebGLTexture2DArray(this);
      tex.createWithMipmapData(data, this.parseTextureOptions(options));
      tex.samplerOptions = options?.samplerOptions ?? null;
      return tex as unknown as T;
    } else {
      const tex = new WebGLTexture2D(this);
      tex.createWithMipmapData(data, sRGB, this.parseTextureOptions(options));
      tex.samplerOptions = options?.samplerOptions ?? null;
      return tex as unknown as T;
    }
  }
  createTexture2D(format: TextureFormat, width: number, height: number, options?: TextureCreationOptions) {
    const tex = (options?.texture as WebGLTexture2D) ?? new WebGLTexture2D(this);
    if (!tex.isTexture2D()) {
      console.error('createTexture2D() failed: options.texture must be 2d texture');
      return null;
    }
    tex.createEmpty(format, width, height, this.parseTextureOptions(options));
    tex.samplerOptions = options?.samplerOptions ?? null;
    return tex;
  }
  createTexture2DFromImage(element: TextureImageElement, sRGB: boolean, options?: TextureCreationOptions) {
    const tex = (options?.texture as WebGLTexture2D) ?? new WebGLTexture2D(this);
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
    const tex = (options?.texture as WebGLTexture2DArray) ?? new WebGLTexture2DArray(this);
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
    let tex: Nullable<WebGLTexture2DArray> = options?.texture as Nullable<WebGLTexture2DArray>;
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
        console.error('createTexture2DArrayFromImages() failed');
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
    const tex = (options?.texture as WebGLTexture3D) ?? new WebGLTexture3D(this);
    if (!tex.isTexture3D()) {
      console.error('createTexture3D() failed: options.texture must be 3d texture');
      return null;
    }
    tex.createEmpty(format, width, height, depth, this.parseTextureOptions(options));
    tex.samplerOptions = options?.samplerOptions ?? null;
    return tex;
  }
  createCubeTexture(format: TextureFormat, size: number, options?: TextureCreationOptions) {
    const tex = (options?.texture as WebGLTextureCube) ?? new WebGLTextureCube(this);
    if (!tex.isTextureCube()) {
      console.error('createCubeTexture() failed: options.texture must be cube texture');
      return null;
    }
    tex.createEmpty(format, size, this.parseTextureOptions(options));
    tex.samplerOptions = options?.samplerOptions ?? null;
    return tex;
  }
  createTextureVideo(el: HTMLVideoElement, samplerOptions?: SamplerOptions) {
    const tex = new WebGLTextureVideo(this, el);
    tex.samplerOptions = samplerOptions ?? null;
    return tex;
  }
  copyFramebufferToTexture2D(src: FrameBuffer, index: number, dst: Texture2D, level: number) {
    if (!src?.isFramebuffer() || !dst?.isTexture2D()) {
      console.error('copyFramebufferToTexture2D(): invalid framebuffer or texture');
      return;
    }
    if (!Number.isInteger(level) || level < 0 || level >= dst.mipLevelCount) {
      console.error('copyFramebufferToTexture2D(): invalid mipmap level');
      return;
    }
    const tex = src.getColorAttachments()[index];
    if (!tex || !tex.isTexture2D()) {
      console.error('copyFramebufferToTexture2D(): Color attachment is not a 2D texture');
      return;
    }
    const srcLevel = src.getColorAttachmentMipLevel(index);
    const srcWidth = Math.max(tex.width >> srcLevel, 1);
    const srcHeight = Math.max(tex.height >> srcLevel, 1);
    const dstWidth = Math.max(dst.width >> level, 1);
    const dstHeight = Math.max(dst.height >> level, 1);
    if (srcWidth !== dstWidth || srcHeight !== dstHeight) {
      console.error('Source texture and destination texture must have same size');
      return;
    }
    if (tex.format !== dst.format) {
      console.error(
        'copyFramebufferToTexture2D(): Color attachment must have same format with destination texture'
      );
      return;
    }
    this.pushDeviceStates();
    // If src is current framebuffer, force mipmaps to be generated
    this.setFramebuffer(null);
    this.setFramebuffer(src);
    const gl = this._context;
    gl.readBuffer(gl.COLOR_ATTACHMENT0 + index);
    this.bindTexture(gl.TEXTURE_2D, 0, dst as WebGLTexture2D);
    gl.copyTexSubImage2D(gl.TEXTURE_2D, level, 0, 0, 0, 0, srcWidth, srcHeight);
    this.popDeviceStates();
  }
  copyTexture2D(src: Texture2D, srcLevel: number, dst: Texture2D, dstLevel: number) {
    if (!src || !dst) {
      console.error('CopyTexture2D(): invalid texture');
      return;
    }
    if (!Number.isInteger(srcLevel) || srcLevel < 0 || srcLevel >= src.mipLevelCount) {
      console.error('CopyTexture2D(): invalid source mipmap level');
      return;
    }
    const fb = this.createFrameBuffer([src], null);
    fb.setColorAttachmentGenerateMipmaps(0, false);
    fb.setColorAttachmentMipLevel(0, srcLevel);
    this.copyFramebufferToTexture2D(fb, 0, dst, dstLevel);
    fb.dispose();
  }
  createGPUProgram(params: GPUProgramConstructParams) {
    if (params.type === 'compute') {
      throw new Error('device does not support compute shader');
    }
    const renderProgramParams = params.params as RenderProgramConstructParams;
    return new WebGLGPUProgram(
      this,
      renderProgramParams.vs,
      renderProgramParams.fs,
      renderProgramParams.bindGroupLayouts,
      renderProgramParams.vertexAttributes
    );
  }
  createBindGroup(layout: Immutable<BindGroupLayout>) {
    return new WebGLBindGroup(this, layout);
  }
  createBuffer(sizeInBytes: number, options: BufferCreationOptions) {
    return new WebGLGPUBuffer(this, this.parseBufferOptions(options), sizeInBytes, false);
  }
  copyBuffer(
    sourceBuffer: GPUDataBuffer<unknown>,
    destBuffer: GPUDataBuffer<unknown>,
    srcOffset: number,
    dstOffset: number,
    bytes: number
  ) {
    const gl = this._context;
    gl.bindBuffer(gl.COPY_READ_BUFFER, sourceBuffer.object!);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, destBuffer.object!);
    gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, srcOffset, dstOffset, bytes);
  }
  createIndexBuffer(
    data: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>,
    options?: BufferCreationOptions
  ) {
    return new WebGLIndexBuffer(this, data, this.parseBufferOptions(options, 'index'));
  }
  createStructuredBuffer(
    structureType: PBStructTypeInfo,
    options?: BufferCreationOptions,
    data?: TypedArray
  ) {
    return new WebGLStructuredBuffer(this, structureType, this.parseBufferOptions(options), data);
  }
  createVertexLayout(options: VertexLayoutOptions) {
    return new WebGLVertexLayout(this, options);
  }
  createFrameBuffer(
    colorAttachments: BaseTexture[],
    depthAttachement: Nullable<BaseTexture>,
    options?: FrameBufferOptions
  ) {
    return new WebGLFrameBuffer(this, colorAttachments, depthAttachement, options);
  }
  setBindGroup(index: number, bindGroup: BindGroup, bindGroupOffsets?: Nullable<Iterable<number>>) {
    this._currentBindGroups[index] = bindGroup as WebGLBindGroup;
    this._currentBindGroupOffsets[index] = bindGroupOffsets || null;
  }
  getBindGroup(index: number): [BindGroup, Nullable<Iterable<number>>] {
    return [this._currentBindGroups[index], this._currentBindGroupOffsets[index]];
  }
  // render related
  setViewport(vp: Nullable<Immutable<number[] | DeviceViewport>>) {
    if (vp === null || vp === undefined || (!Array.isArray(vp) && (vp as DeviceViewport).default)) {
      this._currentViewport = {
        x: 0,
        y: 0,
        width: this.deviceXToScreen(this.drawingBufferWidth),
        height: this.deviceYToScreen(this.drawingBufferHeight),
        default: true
      };
    } else {
      if (Array.isArray(vp)) {
        this._currentViewport = {
          x: vp[0],
          y: vp[1],
          width: vp[2],
          height: vp[3],
          default: false
        };
      } else {
        this._currentViewport = Object.assign({ default: false }, vp as DeviceViewport);
      }
    }
    this._context.viewport(
      this.screenXToDevice(this._currentViewport.x),
      this.screenYToDevice(this._currentViewport.y),
      this.screenXToDevice(this._currentViewport.width),
      this.screenYToDevice(this._currentViewport.height)
    );
  }
  getViewport(): Immutable<DeviceViewport> {
    return this._currentViewport;
  }
  setScissor(scissor: Nullable<Immutable<number[] | DeviceViewport>>) {
    if (
      scissor === null ||
      scissor === undefined ||
      (!Array.isArray(scissor) && (scissor as DeviceViewport).default)
    ) {
      this._currentScissorRect = {
        x: 0,
        y: 0,
        width: this.deviceXToScreen(this.drawingBufferWidth),
        height: this.deviceYToScreen(this.drawingBufferHeight),
        default: true
      };
    } else {
      if (Array.isArray(scissor)) {
        this._currentScissorRect = {
          x: scissor[0],
          y: scissor[1],
          width: scissor[2],
          height: scissor[3],
          default: false
        };
      } else {
        this._currentScissorRect = Object.assign({ default: false }, scissor as DeviceViewport);
      }
    }
    this._context.scissor(
      this.screenXToDevice(this._currentScissorRect.x),
      this.screenYToDevice(this._currentScissorRect.y),
      this.screenXToDevice(this._currentScissorRect.width),
      this.screenYToDevice(this._currentScissorRect.height)
    );
  }
  getScissor(): Immutable<DeviceViewport> {
    return this._currentScissorRect;
  }
  setProgram(program: Nullable<GPUProgram>) {
    this._currentProgram = program as WebGLGPUProgram;
  }
  getProgram() {
    return this._currentProgram;
  }
  setVertexLayout(vertexData: Nullable<VertexLayout>) {
    this._currentVertexData = vertexData as WebGLVertexLayout;
  }
  getVertexLayout() {
    return this._currentVertexData;
  }
  setRenderStates(stateSet: Nullable<RenderStateSet>) {
    this._currentStateSet = stateSet as WebGLRenderStateSet;
  }
  getRenderStates() {
    return this._currentStateSet;
  }
  getFramebuffer() {
    const fb = this._context._currentFramebuffer ?? null;
    // Drawing to the held frame is drawing to the canvas as far as callers can tell.
    return fb && fb === this._presentProxy ? null : fb;
  }
  reverseVertexWindingOrder(reverse: boolean) {
    if (this._reverseWindingOrder !== !!reverse) {
      this._reverseWindingOrder = !!reverse;
      this._context.frontFace(reverse ? this._context.CW : this._context.CCW);
    }
  }
  isWindingOrderReversed() {
    return this._reverseWindingOrder;
  }
  flush() {
    this.context.flush();
  }
  async readPixels(index: number, x: number, y: number, w: number, h: number, buffer: TypedArray) {
    const fb = this.getFramebuffer();
    const colorAttachment = fb ? fb.getColorAttachments()[index] : null;
    const format = colorAttachment ? colorAttachment.format : 'rgba8unorm';
    let formatInfo = this._readFormats[format];
    if (!formatInfo) {
      formatInfo = {
        format: this.context.getParameter(WebGLEnum.IMPLEMENTATION_COLOR_READ_FORMAT),
        type: this.context.getParameter(WebGLEnum.IMPLEMENTATION_COLOR_READ_TYPE)
      };
      this._readFormats[format] = formatInfo;
    }
    const glFormat = formatInfo.format;
    const glType = formatInfo.type;
    const pixelSize = getTextureFormatBlockSize(format);
    const byteSize = w * h * pixelSize;
    if (buffer.byteLength < byteSize) {
      throw new Error(`readPixels() failed: destination buffer must have at least ${byteSize} bytes`);
    }
    const stagingBuffer = this.createBuffer(byteSize, {
      usage: 'pack-pixel',
      managed: false
    });
    this.context.bindBuffer(WebGLEnum.PIXEL_PACK_BUFFER, stagingBuffer.object!);
    this.context.readBuffer(fb ? WebGLEnum.COLOR_ATTACHMENT0 + index : WebGLEnum.COLOR_ATTACHMENT0);
    //this.flush();
    this.context.readPixels(x, y, w, h, glFormat, glType, 0);
    this.context.bindBuffer(WebGLEnum.PIXEL_PACK_BUFFER, null);
    const data = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    await stagingBuffer.getBufferSubData(data);
    stagingBuffer.dispose();
  }
  readPixelsToBuffer(index: number, x: number, y: number, w: number, h: number, buffer: GPUDataBuffer) {
    const fb = this.getFramebuffer();
    const colorAttachment = fb ? fb.getColorAttachments()[index] : null;
    const format = colorAttachment ? colorAttachment.format : 'rgba8unorm';
    let glFormat: number = WebGLEnum.NONE;
    let glType: number = WebGLEnum.NONE;
    if (isCompressedTextureFormat(format) || hasDepthChannel(format)) {
      throw new Error(`readPixels() failed: invalid format: ${format}`);
    }
    const r = hasRedChannel(format);
    const g = hasGreenChannel(format);
    const b = hasBlueChannel(format);
    const a = hasAlphaChannel(format);
    const numChannels = (r ? 1 : 0) + (g ? 1 : 0) + (b ? 1 : 0) + (a ? 1 : 0);
    const size = getTextureFormatBlockSize(format) / numChannels;
    const integer = isIntegerTextureFormat(format);
    const float = isFloatTextureFormat(format);
    const signed = isSignedTextureFormat(format);
    if (r && g && b && a) {
      glFormat = integer ? WebGLEnum.RGBA_INTEGER : WebGLEnum.RGBA;
    } else if (r && g) {
      glFormat = integer ? WebGLEnum.RG_INTEGER : WebGLEnum.RG;
    } else if (r) {
      glFormat = integer ? WebGLEnum.RED_INTEGER : WebGLEnum.RED;
    }
    if (size === 1) {
      glType = signed ? WebGLEnum.BYTE : WebGLEnum.UNSIGNED_BYTE;
    } else if (size === 2) {
      glType = float ? WebGLEnum.HALF_FLOAT : signed ? WebGLEnum.SHORT : WebGLEnum.UNSIGNED_SHORT;
    } else if (size === 4) {
      glType = float ? WebGLEnum.FLOAT : signed ? WebGLEnum.INT : WebGLEnum.UNSIGNED_INT;
    }
    this.context.bindBuffer(WebGLEnum.PIXEL_PACK_BUFFER, buffer.object!);
    this.context.readBuffer(fb ? WebGLEnum.COLOR_ATTACHMENT0 + index : WebGLEnum.COLOR_ATTACHMENT0);
    this.context.readPixels(x, y, w, h, glFormat, glType, 0);
    this.context.bindBuffer(WebGLEnum.PIXEL_PACK_BUFFER, null);
  }
  looseContext() {
    if (!this.context.isContextLost()) {
      this._loseContextExtension?.loseContext();
    }
  }
  restoreContext() {
    if (this.context.isContextLost()) {
      this.clearErrors();
      this._loseContextExtension?.restoreContext();
      const err = this.getError();
      if (err) {
        console.error(err);
      }
    }
  }
  /** @internal */
  get pipelineRecorder() {
    return this._pipelineRecorder;
  }
  /** @internal */
  get pipelinePrecompiler() {
    return this._pipelinePrecompiler;
  }
  getPipelineRecorder() {
    return this._pipelineRecorder;
  }
  precompilePipelines(data: PipelineCacheData | PipelineCacheData[], options?: PipelinePrecompileOptions) {
    return this._pipelinePrecompiler.submit(Array.isArray(data) ? data : [data], options);
  }
  getPipelineCacheStats() {
    return this._pipelinePrecompiler.getStats();
  }
  beginCapture() {
    if (this._captureRenderBundle) {
      throw new Error('Device.beginCapture() failed: device is already capturing draw commands');
    }
    this._captureRenderBundle = [];
  }
  endCapture() {
    if (!this._captureRenderBundle) {
      throw new Error('Device.endCapture() failed: device is not capturing draw commands');
    }
    const result = this._captureRenderBundle;
    this._captureRenderBundle = null;
    return result;
  }
  protected _executeRenderBundle(renderBundle: RenderBundle): number {
    for (const drawcall of renderBundle as WebGLRenderBundle) {
      this.setProgram(drawcall.program);
      this.setVertexLayout(drawcall.vertexLayout);
      this.setRenderStates(drawcall.renderStateSet);
      for (let i = 0; i < 4; i++) {
        this.setBindGroup(i, drawcall.bindGroups[i], drawcall.bindGroupOffsets[i]);
      }
      if (drawcall.numInstances === 0) {
        this.draw(drawcall.primitiveType, drawcall.first, drawcall.count);
      } else {
        this.drawInstanced(drawcall.primitiveType, drawcall.first, drawcall.count, drawcall.numInstances);
      }
    }
    return (renderBundle as WebGLRenderBundle).length;
  }
  /** @internal */
  protected _setFramebuffer(rt: Nullable<FrameBuffer>) {
    const target = rt ?? (this._deferredPresent ? this._presentProxy : null);
    if (target !== this._context._currentFramebuffer) {
      this._context._currentFramebuffer?.unbind();
      target?.bind();
    }
  }
  /** @internal */
  protected setDeferredPresent(on: boolean): boolean {
    const gl = this._context;
    this._deferredPresent = false;
    if (!on || this._contextLost) {
      if (gl._currentFramebuffer && gl._currentFramebuffer === this._presentProxy) {
        gl._currentFramebuffer.unbind();
      }
      return false;
    }
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    let proxy = this._presentProxy;
    if (proxy && (proxy.getWidth() !== width || proxy.getHeight() !== height)) {
      this.disposePresentProxy();
      proxy = null;
    }
    if (!proxy) {
      const nearest: SamplerOptions = {
        minFilter: 'nearest',
        magFilter: 'nearest',
        mipFilter: 'none',
        addressU: 'clamp',
        addressV: 'clamp'
      };
      const color = this.createTexture2D('rgba8unorm', width, height, {
        mipmapping: false,
        samplerOptions: nearest
      });
      const depth = this.createTexture2D('d24s8', width, height, {
        mipmapping: false,
        samplerOptions: nearest
      });
      if (!color || !depth) {
        color?.dispose();
        depth?.dispose();
        return false;
      }
      color.name = 'present-proxy-color';
      depth.name = 'present-proxy-depth';
      proxy = this.createFrameBuffer([color], depth, { sampleCount: this._msaaSampleCount });
      this._presentProxy = proxy;
      this._presentBindGroup = null;
    }
    this._deferredPresent = true;
    if (!gl._currentFramebuffer) {
      proxy.bind();
    }
    return true;
  }
  /** @internal */
  protected pollDeferredFrame() {
    const fence = this._presentFence;
    if (fence && !this._contextLost) {
      const status = this._context.clientWaitSync(fence, 0, 0);
      if (status !== WebGLEnum.TIMEOUT_EXPIRED) {
        this.finishPresentFence(status !== WebGLEnum.WAIT_FAILED);
      }
    }
  }
  /** Drops the fence of the held frame, reporting the frame done now unless told not to. */
  private finishPresentFence(report: boolean) {
    const fence = this._presentFence;
    if (!fence) {
      return;
    }
    this._presentFence = null;
    if (!this._contextLost) {
      this._context.deleteSync(fence);
    }
    if (report) {
      this.reportDeferredFrameDone(this._presentFenceVsync, this._presentFenceHold, performance.now());
    }
  }
  /** @internal */
  protected onPresentDeferredFrame() {
    const proxy = this._presentProxy;
    if (!proxy || this._contextLost) {
      return;
    }
    const program = this.getPresentProgram();
    if (!program) {
      return;
    }
    if (!this._presentBindGroup) {
      this._presentBindGroup = this.createBindGroup(program.bindGroupLayouts[0]);
      this._presentBindGroup.setTexture('tex', proxy.getColorAttachments()[0]);
    }
    // Draw the held frame to the canvas. A draw rather than blitFramebuffer:
    // an antialiased canvas is a multisampled target, which cannot be blitted to.
    this._deferredPresent = false;
    this.pushDeviceStates();
    this._setFramebuffer(null);
    this.setViewport(null);
    this.setScissor(null);
    this.setProgram(program);
    this.setBindGroup(0, this._presentBindGroup);
    this.setRenderStates(this._presentStates);
    this.setVertexLayout(this._presentVertexLayout);
    this.draw('triangle-strip', 0, 4);
    this.popDeviceStates();
  }
  private getPresentProgram() {
    if (!this._presentProgram) {
      this._presentProgram = this.buildRenderProgram({
        label: 'PresentHeldFrame',
        vertex(pb) {
          this.$inputs.pos = pb.vec2().attrib('position');
          this.$outputs.uv = pb.vec2();
          pb.main(function () {
            this.$builtins.position = pb.vec4(this.$inputs.pos, 0, 1);
            this.$outputs.uv = pb.add(pb.mul(this.$inputs.pos, 0.5), pb.vec2(0.5));
          });
        },
        fragment(pb) {
          this.$outputs.color = pb.vec4();
          this.tex = pb.tex2D().uniform(0);
          pb.main(function () {
            this.$outputs.color = pb.textureSampleLevel(this.tex, this.$inputs.uv, 0);
          });
        }
      });
      if (!this._presentProgram) {
        return null;
      }
      const vertices = this.createInterleavedVertexBuffer(
        ['position_f32x2'],
        new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])
      );
      this._presentVertexLayout = vertices
        ? this.createVertexLayout({ vertexBuffers: [{ buffer: vertices }] })
        : null;
      this._presentStates = this.createRenderStateSet();
      this._presentStates.useDepthState().enableTest(false).enableWrite(false);
      this._presentStates.useRasterizerState().setCullMode('none');
    }
    return this._presentVertexLayout ? this._presentProgram : null;
  }
  private disposePresentProxy() {
    const proxy = this._presentProxy;
    if (proxy) {
      if (this._context._currentFramebuffer === proxy) {
        proxy.unbind();
      }
      const color = proxy.getColorAttachments()[0];
      const depth = proxy.getDepthAttachment();
      proxy.dispose();
      color?.dispose();
      depth?.dispose();
    }
    this._presentProxy = null;
    this._presentBindGroup?.dispose();
    this._presentBindGroup = null;
    this.finishPresentFence(false);
  }
  /** @internal */
  protected onBeginFrame() {
    if (this._contextLost) {
      if (!this._context.isContextLost()) {
        this._contextLost = false;
        this.handleContextRestored();
      }
    }
    return !this._contextLost;
  }
  nextFrame(callback: () => void) {
    return requestAnimationFrame(callback);
  }
  cancelNextFrame(handle: number) {
    cancelAnimationFrame(handle);
  }
  /** @internal */
  protected onEndFrame() {
    if (this._deferredPresent && !this._contextLost) {
      // Polled at each refresh to learn when the GPU was done with the frame. A
      // fence still waiting from the frame before counts as done only now.
      this.finishPresentFence(true);
      const gl = this._context;
      this._presentFence = gl.fenceSync(WebGLEnum.SYNC_GPU_COMMANDS_COMPLETE, 0);
      this._presentFenceVsync = this.deferredFrameVsync;
      this._presentFenceHold = this.deferredFrameHold;
      gl.flush();
    }
  }
  /** @internal */
  protected _draw(primitiveType: PrimitiveType, first: number, count: number) {
    if (this._currentVertexData) {
      this._currentVertexData.bind();
      if (this._currentProgram) {
        if (!this._currentProgram.use()) {
          return;
        }
        for (let i = 0; i < this._currentProgram.bindGroupLayouts.length; i++) {
          const bindGroup = this._currentBindGroups[i];
          if (bindGroup) {
            const offsets = this._currentBindGroupOffsets[i];
            bindGroup.apply(this._currentProgram, offsets);
          } else {
            console.error(
              `Missing bind group (${i}) when drawing with program '${this._currentProgram.name}'`
            );
            return;
          }
        }
      }
      if (this._currentStateSet) {
        this._currentStateSet.apply();
      } else {
        WebGLRenderStateSet.applyDefaults(this._context);
      }
      const indexBuffer = this._currentVertexData.indexBuffer;
      if (indexBuffer) {
        this.context.drawElements(
          primitiveTypeMap[primitiveType],
          count,
          typeMap[indexBuffer.indexType.primitiveType],
          first * (indexBuffer.indexType === typeU16 ? 2 : 4)
        );
      } else {
        this.context.drawArrays(primitiveTypeMap[primitiveType], first, count);
      }
      (this._context._currentFramebuffer as WebGLFrameBuffer)?.tagDraw();
      (this.getFramebuffer() as WebGLFrameBuffer)?.invalidateMipmaps();
    }
    if (this._captureRenderBundle) {
      const rs = this._currentStateSet?.clone() ?? this.createRenderStateSet();
      if (this._reverseWindingOrder) {
        const rasterState = rs.rasterizerState;
        if (!rasterState) {
          rs.useRasterizerState().setCullMode('front');
        } else if (rasterState.cullMode === 'back') {
          rasterState.cullMode = 'front';
        } else if (rasterState.cullMode === 'front') {
          rasterState.cullMode = 'back';
        }
      }
      this._captureRenderBundle.push({
        bindGroups: [...this._currentBindGroups],
        bindGroupOffsets: this._currentBindGroupOffsets.map((val) => (val ? [...val] : null)),
        program: this._currentProgram,
        vertexLayout: this._currentVertexData,
        primitiveType: primitiveType,
        renderStateSet: rs,
        count,
        first,
        numInstances: 0
      });
    }
  }
  /** @internal */
  protected _drawInstanced(primitiveType: PrimitiveType, first: number, count: number, numInstances: number) {
    if (this._currentVertexData) {
      this._currentVertexData.bind();
      if (this._currentProgram) {
        if (!this._currentProgram.use()) {
          return;
        }
        for (let i = 0; i < this._currentProgram.bindGroupLayouts.length; i++) {
          const bindGroup = this._currentBindGroups[i];
          if (bindGroup) {
            const offsets = this._currentBindGroupOffsets[i];
            bindGroup.apply(this._currentProgram, offsets);
          } else {
            console.error(
              `Missing bind group (${i}) when drawing with program '${this._currentProgram.name}'`
            );
            return;
          }
        }
      }
      this._currentStateSet?.apply();
      const indexBuffer = this._currentVertexData.indexBuffer;
      if (indexBuffer) {
        this.instancedArraysExt.drawElementsInstanced(
          primitiveTypeMap[primitiveType],
          count,
          typeMap[indexBuffer.indexType.primitiveType],
          first * (indexBuffer.indexType === typeU16 ? 2 : 4),
          numInstances
        );
      } else {
        this.instancedArraysExt.drawArraysInstanced(
          primitiveTypeMap[primitiveType],
          first,
          count,
          numInstances
        );
      }
      (this._context._currentFramebuffer as WebGLFrameBuffer)?.tagDraw();
      (this._context._currentFramebuffer as WebGLFrameBuffer)?.invalidateMipmaps();
    }
    if (this._captureRenderBundle) {
      this._captureRenderBundle.push({
        bindGroups: [...this._currentBindGroups],
        bindGroupOffsets: this._currentBindGroupOffsets.map((val) => (val ? [...val] : null)),
        program: this._currentProgram,
        vertexLayout: this._currentVertexData,
        primitiveType: primitiveType,
        renderStateSet: this._currentStateSet?.clone() ?? null,
        count,
        first,
        numInstances
      });
    }
  }
  /** @internal */
  protected _drawIndirect() {
    throw new Error('WebGL device does not support indirect draw');
  }
  /** @internal */
  protected _drawIndexedIndirect() {
    throw new Error('WebGL device does not support indirect draw');
  }
  /** @internal */
  protected _compute() {
    throw new Error('WebGL device does not support compute shader');
  }
  /** @internal */
  protected _computeIndirect() {
    throw new Error('WebGL device does not support compute shader');
  }
  /** @internal */
  private createInstancedArraysEXT(): InstancedArraysEXT {
    const gl = this._context;
    return {
      vertexAttribDivisor: gl.vertexAttribDivisor.bind(gl),
      drawArraysInstanced: gl.drawArraysInstanced.bind(gl),
      drawElementsInstanced: gl.drawElementsInstanced.bind(gl)
    };
  }
  /** @internal */
  private createDrawBuffersEXT(): DrawBuffersEXT {
    const gl = this._context;
    return {
      drawBuffers: gl.drawBuffers.bind(gl)
    };
  }
  /** @internal */
  private createDrawBuffersIndexedEXT() {
    const ext = this._context.getExtension('OES_draw_buffers_indexed') as Nullable<OESDrawBuffersIndexed>;
    return ext
      ? {
          enablei: ext.enableiOES.bind(ext),
          disablei: ext.disableiOES.bind(ext),
          blendEquationSeparatei: ext.blendEquationSeparateiOES.bind(ext),
          blendFuncSeparatei: ext.blendFuncSeparateiOES.bind(ext),
          colorMaski: ext.colorMaskiOES.bind(ext)
        }
      : null;
  }
  /** @internal */
  private createVertexArrayObjectEXT(): VertexArrayObjectEXT {
    const gl = this._context;
    return {
      createVertexArray: gl.createVertexArray.bind(gl) as () => VAOObject,
      bindVertexArray: gl.bindVertexArray.bind(gl),
      deleteVertexArray: gl.deleteVertexArray.bind(gl),
      isVertexArray: gl.isVertexArray.bind(gl)
    };
  }
  /** @internal */
  private handleContextLost() {
    this._isRendering = this.isRendering;
    this._deferredPresent = false;
    this._presentProxy = null;
    this._presentBindGroup = null;
    this._presentProgram = null;
    this._presentVertexLayout = null;
    this._presentFence = null;
    this.invalidateAll();
    this.dispatchEvent('devicelost');
  }
  /** @internal */
  private handleContextRestored() {
    console.info('handle context restored');
    this.initContextState();
    this._currentProgram = null;
    this._currentVertexData = null;
    this._currentStateSet = null;
    this._currentBindGroups = [];
    this._currentBindGroupOffsets = [];
    this._currentViewport = {
      x: 0,
      y: 0,
      width: this.deviceXToScreen(this.canvas.width),
      height: this.deviceYToScreen(this.canvas.height),
      default: true
    };
    this._currentScissorRect = {
      x: 0,
      y: 0,
      width: this.deviceXToScreen(this.canvas.width),
      height: this.deviceYToScreen(this.canvas.height),
      default: true
    };

    this._samplerCache = new SamplerCache(this);
    if (this._isRendering) {
      this._isRendering = false;
      this.reloadAll();
      this.dispatchEvent('devicerestored');
    }
  }
  /** @internal */
  private initContextState() {
    this._deviceCaps = {
      miscCaps: new WebGLMiscCaps(this._context),
      framebufferCaps: new WebGLFramebufferCaps(this._context),
      shaderCaps: new WebGLShaderCaps(this._context),
      textureCaps: new WebGLTextureCaps(this._context)
    };
    // Under the reverse-Z convention switch the clip-space depth range to
    // [0, 1] when EXT_clip_control is available, so vertex shaders need no
    // depth remapping and the full float depth precision is preserved.
    // Set globalThis.__ZEPHYR3D_NO_CLIP_CONTROL__ before device creation to
    // force the shader-side fallback (debugging aid).
    this._clipSpaceZeroToOne = false;
    if (REVERSE_Z && !(globalThis as Record<string, unknown>).__ZEPHYR3D_NO_CLIP_CONTROL__) {
      const extClipControl = (this._deviceCaps.miscCaps as WebGLMiscCaps).extClipControl;
      if (extClipControl) {
        extClipControl.clipControlEXT(extClipControl.LOWER_LEFT_EXT, extClipControl.ZERO_TO_ONE_EXT);
        this._clipSpaceZeroToOne = true;
      }
    }
    this._vaoExt = this.createVertexArrayObjectEXT();
    this._instancedArraysExt = this.createInstancedArraysEXT();
    this._drawBuffersExt = this.createDrawBuffersEXT();
    this._drawBuffersIndexedExt = this.createDrawBuffersIndexedEXT();
    this._context._drawBuffersIndexedExt = this._drawBuffersIndexedExt;
    this._context.pixelStorei(WebGLEnum.UNPACK_COLORSPACE_CONVERSION_WEBGL, WebGLEnum.NONE);
    this._context.pixelStorei(WebGLEnum.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    this.setViewport(null);
    this.setScissor(null);
    this._context.enable(WebGLEnum.SCISSOR_TEST);
    // A mesh without vertex colors reads white, as under WebGPU: the value of a disabled attribute
    // array is context state, kept across vertex array objects (locations are the semantics)
    this._context.vertexAttrib4f(VERTEX_ATTRIB_DIFFUSE, 1, 1, 1, 1);
    this._context._currentFramebuffer = undefined;
    this._context._currentProgram = undefined;
    this._deviceUniformBuffers = [];
    this._deviceUniformBufferOffsets = [];
    this._bindTextures = {
      [WebGLEnum.TEXTURE_2D]: [],
      [WebGLEnum.TEXTURE_CUBE_MAP]: [],
      [WebGLEnum.TEXTURE_3D]: [],
      [WebGLEnum.TEXTURE_2D_ARRAY]: []
    };
    this._bindSamplers = [];
  }
  /** @internal */
  clearErrors() {
    while (this._context.getError()) {
      // eat errors
    }
  }
  getError(throwError?: boolean) {
    const errcode = this._context.getError();
    const err = errcode === WebGLEnum.NO_ERROR ? null : new WebGLError(errcode);
    if (err && throwError) {
      throw err;
    }
    return err;
  }
}

let webGL2Supported: Nullable<boolean> = null;
let webGL1DeprecationWarned = false;
const factory = makeObservable(WebGLDevice)<DeviceEventMap>();

async function createWebGLDevice(
  backend: DeviceBackend,
  cvs: HTMLCanvasElement,
  options?: DeviceOptions
): Promise<Nullable<AbstractDevice>> {
  try {
    const device = new factory(backend, cvs, options);
    await device.initContext();
    device.setViewport(null);
    device.setScissor(null);
    return device;
  } catch (err) {
    console.error(err);
    return null;
  }
}

/** @internal */
export const backend2: DeviceBackend = {
  typeName() {
    return 'webgl2';
  },
  async supported() {
    if (webGL2Supported === null) {
      const cvs = document.createElement('canvas');
      const gl = cvs.getContext('webgl2');
      webGL2Supported = !!gl;
      cvs.width = 0;
      cvs.height = 0;
    }
    return webGL2Supported;
  },
  async createDevice(cvs, options?) {
    return createWebGLDevice(this, cvs, options);
  }
};

/**
 * Deprecated WebGL1 backend, kept so existing code keeps working.
 *
 * @remarks
 * WebGL1 is no longer supported. This backend is an alias of the WebGL2 backend: it reports
 * `webgl2` as its type and creates WebGL2 devices.
 *
 * @internal
 */
export const backend1: DeviceBackend = {
  typeName() {
    return backend2.typeName();
  },
  async supported() {
    return backend2.supported();
  },
  async createDevice(cvs, options?) {
    if (!webGL1DeprecationWarned) {
      webGL1DeprecationWarned = true;
      console.warn('backendWebGL1 is deprecated and now creates a WebGL2 device; use backendWebGL2 instead');
    }
    return backend2.createDevice(cvs, options);
  }
};
