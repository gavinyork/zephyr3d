import type { Immutable, Nullable, Vector4 } from '@zephyr3d/base';
import type { PrimitiveType, DeviceViewport, FrameBufferClearColors } from '@zephyr3d/device';
import {
  hasStencilChannel,
  PBPrimitiveTypeInfo,
  PBPrimitiveType,
  isIntegerTextureFormat,
  isSignedTextureFormat
} from '@zephyr3d/device';
import type { WebGPUProgram } from './gpuprogram_webgpu';
import type { WebGPURenderStateSet } from './renderstates_webgpu';
import { WebGPUColorState } from './renderstates_webgpu';
import type { WebGPUBindGroup } from './bindgroup_webgpu';
import type { WebGPUBaseTexture } from './basetexture_webgpu';
import type { WebGPUDevice } from './device';
import type { WebGPUFrameBuffer } from './framebuffer_webgpu';
import type { WebGPUVertexLayout } from './vertexlayout_webgpu';
import type { WebGPUIndexBuffer } from './indexbuffer_webgpu';
import type { FrameBufferInfo } from './pipeline_cache';
import { textureFormatInvMap } from './constants_webgpu';
import { WebGPUClearQuad } from './utils_webgpu';

const VALIDATION_NEED_NEW_PASS = 1 << 0;
const VALIDATION_FAILED = 1 << 1;

/** @internal */
export type WebGPUIndirectDrawParams = {
  buffer: GPUBuffer;
  offset: number;
  indexed: boolean;
};

const typeU16 = PBPrimitiveTypeInfo.getCachedTypeInfo(PBPrimitiveType.U16);

/**
 * What a render pass or render bundle encoder was last given for drawing, so that draws do not set
 * it again: every call is carried to the GPU process and replayed there, those recorded into a
 * render bundle every time it is executed, and draws in a row mostly share what they draw with
 */
class EncoderDrawState {
  pipeline: Nullable<GPURenderPipeline> = null;
  readonly bindGroups: Nullable<GPUBindGroup>[] = [null, null, null, null];
  readonly bindGroupOffsets: number[][] = [[], [], [], []];
  readonly vertexBuffers: Nullable<GPUBuffer>[] = [];
  readonly vertexOffsets: number[] = [];
  indexBuffer: Nullable<GPUBuffer> = null;
  indexFormat: Nullable<GPUIndexFormat> = null;
  stencilReference = -1;
}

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

export class WebGPURenderPass {
  private readonly _device: WebGPUDevice;
  private _renderCommandEncoder: Nullable<GPUCommandEncoder>;
  private _renderPassEncoder: Nullable<GPURenderPassEncoder>;
  private _fbBindFlag: Nullable<number>;
  private _currentViewport: Nullable<DeviceViewport>;
  private _currentScissor: Nullable<DeviceViewport>;
  private _frameBufferInfo: FrameBufferInfo;
  private _deferredMipmapTextures: WebGPUBaseTexture[];
  /** What each encoder drawn with was last given, see EncoderDrawState */
  private _encoderStates: WeakMap<GPURenderPassEncoder | GPURenderBundleEncoder, EncoderDrawState>;
  constructor(device: WebGPUDevice) {
    this._device = device;
    this._renderCommandEncoder = null;
    this._renderPassEncoder = null;
    this._fbBindFlag = null;
    this._currentViewport = null;
    this._currentScissor = null;
    this._frameBufferInfo = this.createFrameBufferInfo(null);
    this._deferredMipmapTextures = [];
    this._encoderStates = new WeakMap();
  }
  get active() {
    return !!this._renderPassEncoder;
  }
  private createFrameBufferInfo(fb: Nullable<WebGPUFrameBuffer>) {
    const info: FrameBufferInfo = !fb
      ? {
          frameBuffer: null,
          colorFormats: [this._device.backbufferFormat],
          depthFormat: this._device.backbufferDepthFormat,
          sampleCount: this._device.sampleCount,
          hash: null,
          clearHash: 'f',
          backbuffer: true
        }
      : {
          frameBuffer: fb,
          colorFormats: fb.getColorAttachments().map((val) => (val as WebGPUBaseTexture).gpuFormat!),
          depthFormat: (fb.getDepthAttachment() as WebGPUBaseTexture)?.gpuFormat!,
          sampleCount: fb.getOptions().sampleCount ?? 1,
          hash: null,
          clearHash: fb
            .getColorAttachments()
            .map((val) => {
              const fmt = textureFormatInvMap[(val as WebGPUBaseTexture).gpuFormat!];
              return isIntegerTextureFormat(fmt) ? (isSignedTextureFormat(fmt) ? 'i' : 'u') : 'f';
            })
            .join('')
        };
    info.hash = `${info.colorFormats.join('-')}:${info.depthFormat}:${info.sampleCount}`;
    return info;
  }
  setFramebuffer(fb: WebGPUFrameBuffer) {
    if (this._frameBufferInfo.frameBuffer !== fb) {
      this.end(false);
      this.flushDeferredMipmapsLeaving(fb);
      this._frameBufferInfo = this.createFrameBufferInfo(fb);
      this.setViewport(null);
      this.setScissor(null);
    }
  }
  getFramebuffer() {
    return this._frameBufferInfo.frameBuffer;
  }
  setViewport(vp: Nullable<Immutable<number[] | DeviceViewport>>) {
    if (!vp || (!Array.isArray(vp) && (vp as DeviceViewport).default)) {
      this._currentViewport = {
        x: 0,
        y: 0,
        width:
          this._device.drawingBufferWidth > 0
            ? this._device.deviceXToScreen(this._device.drawingBufferWidth)
            : 1,
        height: this._device.deviceYToScreen(this._device.drawingBufferHeight),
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
    const vx = this._device.screenXToDevice(this._currentViewport.x);
    const vy = this._device.screenYToDevice(this._currentViewport.y);
    const vw = this._device.screenXToDevice(this._currentViewport.width);
    const vh = this._device.screenYToDevice(this._currentViewport.height);
    /*
    if (vx < 0 || vy < 0 || vw > this._device.drawingBufferWidth || vh > this._device.drawingBufferHeight) {
      console.error(
        `** VIEWPORT ERROR **: (${vx}, ${vy}, ${vw}, ${vh}) => (0, 0, ${this._device.drawingBufferWidth}, ${this._device.drawingBufferHeight})`
      );
    }
    */
    if (this._renderPassEncoder) {
      this._renderPassEncoder.setViewport(vx, this._device.drawingBufferHeight - vy - vh, vw, vh, 0, 1);
    }
  }
  getViewport() {
    return Object.assign({}, this._currentViewport);
  }
  setScissor(scissor: Nullable<Immutable<number[] | DeviceViewport>>) {
    const backBufferWidth = this._device.deviceXToScreen(this._device.drawingBufferWidth);
    const backBufferHeight = this._device.deviceYToScreen(this._device.drawingBufferHeight);
    if (
      scissor === null ||
      scissor === undefined ||
      (!Array.isArray(scissor) && (scissor as DeviceViewport).default)
    ) {
      this._currentScissor = {
        x: 0,
        y: 0,
        width: backBufferWidth,
        height: backBufferHeight,
        default: true
      };
    } else {
      if (Array.isArray(scissor)) {
        this._currentScissor = {
          x: scissor[0],
          y: scissor[1],
          width: scissor[2],
          height: scissor[3],
          default: false
        };
      } else {
        this._currentScissor = Object.assign({ default: false }, scissor as DeviceViewport);
      }
    }
    let vx = this._device.screenXToDevice(this._currentScissor.x);
    let vy = this._device.screenYToDevice(this._currentScissor.y);
    let vw = this._device.screenXToDevice(this._currentScissor.width);
    let vh = this._device.screenYToDevice(this._currentScissor.height);
    // Clip scissor region to screen
    if (vx < 0) {
      vw += vx;
      vx = 0;
    }
    if (vy < 0) {
      vh += vy;
      vy = 0;
    }
    vw = Math.min(this._device.screenXToDevice(backBufferWidth) - vx, vw);
    vh = Math.min(this._device.screenYToDevice(backBufferHeight) - vy, vh);
    if (vw < 0 || vh < 0) {
      vx = 0;
      vy = 0;
      vw = 0;
      vh = 0;
    }
    if (this._renderPassEncoder) {
      this._renderPassEncoder.setScissorRect(vx, this._device.drawingBufferHeight - vy - vh, vw, vh);
    }
  }
  getScissor() {
    return Object.assign({}, this._currentScissor);
  }
  executeRenderBundle(renderBundle: GPURenderBundle, stencilRef?: number) {
    if (!this.active) {
      this.begin();
    }
    // Bundles inherit the pass's stencil reference and cannot set their own
    if (stencilRef !== undefined) {
      this._renderPassEncoder!.setStencilReference(stencilRef);
    }
    this._renderPassEncoder!.executeBundles([renderBundle]);
    // Which leaves the pass with no pipeline, bind groups or buffers set
    this._encoderStates.delete(this._renderPassEncoder!);
  }
  draw(
    program: WebGPUProgram,
    vertexData: Nullable<WebGPUVertexLayout>,
    stateSet: WebGPURenderStateSet,
    bindGroups: WebGPUBindGroup[],
    bindGroupOffsets: Nullable<Nullable<Iterable<number>>[]>,
    primitiveType: PrimitiveType,
    first: number,
    count: number,
    numInstances: number
  ) {
    const validation = this.validateDraw(
      program,
      bindGroups,
      stateSet,
      primitiveType,
      first,
      count,
      numInstances
    );
    if (validation & VALIDATION_FAILED) {
      return;
    }
    if (this.hasDeferredMipmapsForBindGroups(bindGroups)) {
      this.end();
      this.flushDeferredMipmapsForBindGroups(bindGroups);
    }
    if (validation & VALIDATION_NEED_NEW_PASS) {
      this.end();
      // The attachment moved to another level, face or layer: mipmaps put off for it are made
      // before it is drawn there, not after, when they would replace what is drawn
      this.flushDeferredMipmaps();
    }
    if (!this.active) {
      this.begin();
    }
    this.drawInternal(
      this._renderPassEncoder!,
      program,
      vertexData,
      stateSet,
      bindGroups,
      bindGroupOffsets,
      primitiveType,
      first,
      count,
      numInstances
    );
  }
  drawIndirect(
    program: WebGPUProgram,
    vertexData: Nullable<WebGPUVertexLayout>,
    stateSet: WebGPURenderStateSet,
    bindGroups: WebGPUBindGroup[],
    bindGroupOffsets: Nullable<Nullable<Iterable<number>>[]>,
    primitiveType: PrimitiveType,
    indirect: WebGPUIndirectDrawParams
  ) {
    const validation = this.validateDraw(program, bindGroups, stateSet, primitiveType, 0, 0, 1);
    if (validation & VALIDATION_FAILED) {
      return;
    }
    if (this.hasDeferredMipmapsForBindGroups(bindGroups)) {
      this.end();
      this.flushDeferredMipmapsForBindGroups(bindGroups);
    }
    if (validation & VALIDATION_NEED_NEW_PASS) {
      this.end();
      // The attachment moved to another level, face or layer: mipmaps put off for it are made
      // before it is drawn there, not after, when they would replace what is drawn
      this.flushDeferredMipmaps();
    }
    if (!this.active) {
      this.begin();
    }
    this.drawInternal(
      this._renderPassEncoder!,
      program,
      vertexData,
      stateSet,
      bindGroups,
      bindGroupOffsets,
      primitiveType,
      0,
      0,
      1,
      indirect
    );
  }
  clear(color: FrameBufferClearColors, depth: Nullable<number>, stencil: Nullable<number>) {
    validateFrameBufferClearColors(color, this._frameBufferInfo.colorFormats.length);
    if (
      !hasFrameBufferClearColor(color, this._frameBufferInfo.colorFormats.length) &&
      typeof depth !== 'number' &&
      typeof stencil !== 'number'
    ) {
      return;
    }
    // A scissor left at its default covers the whole target, so the clear is the next pass's load
    // operation, which like a WebGL clear takes no notice of the viewport. Only a real scissor
    // needs the quad, to keep the clear inside it.
    if (!this._currentScissor || this._currentScissor.default) {
      // The same target goes on being drawn to, its mipmaps are made when it is unbound
      this.end(false);
      this.begin(color, depth, stencil);
    } else {
      if (!this._renderPassEncoder) {
        this.begin();
      }
      this._renderPassEncoder!.insertDebugMarker('clear');
      WebGPUClearQuad.drawClearQuad(this, color, depth, stencil);
      this._renderPassEncoder!.insertDebugMarker('end clear');
    }
  }
  getDevice() {
    return this._device;
  }
  getFrameBufferInfo() {
    return this._frameBufferInfo;
  }
  begin(color?: FrameBufferClearColors, depth?: Nullable<number>, stencil?: Nullable<number>) {
    if (this.active) {
      console.error('WebGPURenderPass.begin() failed: begin() has already been called');
      return;
    }
    this._renderCommandEncoder = this._device.commandQueue.getEncoder();
    const frameBuffer = this._frameBufferInfo.frameBuffer;
    if (!frameBuffer) {
      const mainPassDesc = this._device.defaultRenderPassDesc;
      const colorAttachmentDesc = (
        this._device.defaultRenderPassDesc.colorAttachments as GPURenderPassColorAttachment[]
      )[0];
      if (this._frameBufferInfo.sampleCount > 1) {
        colorAttachmentDesc.resolveTarget = this._device.backbufferTexture.createView();
      } else {
        colorAttachmentDesc.view = this._device.backbufferTexture.createView();
      }
      const attachmentClearColor = getFrameBufferClearColor(color, 0);
      colorAttachmentDesc.loadOp = attachmentClearColor ? 'clear' : 'load';
      colorAttachmentDesc.clearValue = (attachmentClearColor as any) ?? undefined;
      const depthAttachmentDesc = this._device.defaultRenderPassDesc.depthStencilAttachment;
      depthAttachmentDesc!.depthLoadOp = typeof depth === 'number' ? 'clear' : 'load';
      depthAttachmentDesc!.depthClearValue = depth ?? undefined;
      depthAttachmentDesc!.stencilLoadOp = typeof stencil === 'number' ? 'clear' : 'load';
      depthAttachmentDesc!.stencilClearValue = stencil ?? undefined;
      this._renderPassEncoder = this._renderCommandEncoder.beginRenderPass(mainPassDesc);
    } else {
      const depthAttachmentTexture = frameBuffer.getDepthAttachment() as WebGPUBaseTexture;
      let depthTextureView: GPUTextureView;
      if (depthAttachmentTexture) {
        depthAttachmentTexture._markAsCurrentFB(true);
        const attachment = frameBuffer.getOptions().depthAttachment;
        const layer =
          depthAttachmentTexture.isTexture2DArray() || depthAttachmentTexture.isTexture3D()
            ? attachment!.layer
            : depthAttachmentTexture.isTextureCube()
              ? attachment!.face
              : 0;
        depthTextureView = depthAttachmentTexture.getView(0, layer ?? 0, 1);
      }
      this._fbBindFlag = frameBuffer.bindFlag;

      const passDesc: GPURenderPassDescriptor = {
        label: `customRenderPass:${this._frameBufferInfo.hash}`,
        colorAttachments:
          frameBuffer.getOptions().colorAttachments?.map((attachment, index) => {
            const tex = attachment.texture as WebGPUBaseTexture;
            if (tex) {
              const attachmentClearColor = getFrameBufferClearColor(color, index);
              tex._markAsCurrentFB(true);
              const layer =
                tex.isTexture2DArray() || tex.isTexture3D()
                  ? attachment.layer
                  : tex.isTextureCube()
                    ? attachment.face
                    : 0;
              if (frameBuffer.getOptions().sampleCount === 1) {
                return {
                  view: tex.getView(attachment.level ?? 0, layer ?? 0, 1),
                  loadOp: attachmentClearColor ? 'clear' : 'load',
                  clearValue: (attachmentClearColor as any) ?? undefined,
                  storeOp: 'store'
                } as GPURenderPassColorAttachment;
              } else {
                const msaaTexture = frameBuffer.getMSAAColorAttacments()![index];
                const msaaView = this._device.gpuCreateTextureView(msaaTexture, {
                  dimension: '2d',
                  baseMipLevel: attachment.level ?? 0,
                  mipLevelCount: 1,
                  baseArrayLayer: 0,
                  arrayLayerCount: 1
                });
                return {
                  view: msaaView,
                  resolveTarget: tex.getView(attachment.level ?? 0, layer ?? 0, 1),
                  loadOp: attachmentClearColor ? 'clear' : 'load',
                  clearValue: (attachmentClearColor as any) ?? undefined,
                  storeOp: 'store'
                } as GPURenderPassColorAttachment;
              }
            } else {
              return null;
            }
          }) ?? [],
        depthStencilAttachment: depthAttachmentTexture
          ? frameBuffer.getOptions().sampleCount === 1
            ? {
                view: depthTextureView!,
                depthLoadOp: typeof depth === 'number' ? 'clear' : 'load',
                depthClearValue: depth ?? undefined,
                depthStoreOp: 'store',
                stencilLoadOp: hasStencilChannel(depthAttachmentTexture.format)
                  ? typeof stencil === 'number'
                    ? 'clear'
                    : 'load'
                  : undefined,
                stencilClearValue: stencil ?? undefined,
                stencilStoreOp: hasStencilChannel(depthAttachmentTexture.format) ? 'store' : undefined
              }
            : {
                view: frameBuffer.getMSAADepthAttachment()!.createView(),
                depthLoadOp: typeof depth === 'number' ? 'clear' : 'load',
                depthClearValue: depth ?? undefined,
                depthStoreOp: 'store',
                stencilLoadOp: hasStencilChannel(depthAttachmentTexture.format)
                  ? typeof stencil === 'number'
                    ? 'clear'
                    : 'load'
                  : undefined,
                stencilClearValue: stencil ?? undefined,
                stencilStoreOp: hasStencilChannel(depthAttachmentTexture.format) ? 'store' : undefined
              }
          : undefined
      };
      this._renderPassEncoder = this._renderCommandEncoder.beginRenderPass(passDesc);
    }
    this.setViewport(this._currentViewport);
    this.setScissor(this._currentScissor);
  }
  /**
   * Ends the open pass.
   *
   * @param generateMipmaps - Make the mipmaps of the color attachments now. False when the target
   *   may go on being drawn to: the mipmaps are put off until drawing to the texture is over, a
   *   command samples it, or the frame is submitted, so a texture drawn in a pass split by uploads
   *   and dispatches, or through several targets, makes them once rather than at each split.
   */
  end(generateMipmaps = true) {
    if (!this.active) {
      return;
    }
    // finish current render pass command
    if (this._renderPassEncoder) {
      this._renderPassEncoder.end();
      this._renderPassEncoder = null;
    }
    this._renderCommandEncoder = null;
    // unmark render target flags and generate render target mipmaps if needed
    if (this._frameBufferInfo.frameBuffer) {
      const options = this._frameBufferInfo.frameBuffer.getOptions();
      if (options.colorAttachments) {
        for (const attachment of options.colorAttachments) {
          const texture = attachment.texture as WebGPUBaseTexture;
          texture._markAsCurrentFB(false);
          this.handleColorAttachmentMipmap(texture, !!attachment.generateMipmaps, generateMipmaps);
        }
      }
      (options.depthAttachment?.texture as WebGPUBaseTexture)?._markAsCurrentFB(false);
    }
  }
  hasDeferredMipmapsForBindGroups(bindGroups: WebGPUBindGroup[]) {
    return bindGroups?.some((bindGroup) => {
      return bindGroup?.textureList.some((texture) => this._deferredMipmapTextures.indexOf(texture) >= 0);
    });
  }
  flushDeferredMipmapsForBindGroups(bindGroups?: WebGPUBindGroup[]): void {
    if (!bindGroups) {
      this.flushDeferredMipmaps();
      return;
    }
    for (const bindGroup of bindGroups) {
      for (const texture of bindGroup?.textureList ?? []) {
        this.flushDeferredMipmap(texture);
      }
    }
  }
  flushDeferredMipmaps(): void {
    const textures = this._deferredMipmapTextures.splice(0);
    for (const texture of textures) {
      if (!texture.disposed) {
        texture.generateMipmaps();
      }
    }
  }
  capture(
    renderBundleEncoder: GPURenderBundleEncoder,
    program: WebGPUProgram,
    vertexData: WebGPUVertexLayout,
    stateSet: WebGPURenderStateSet,
    bindGroups: WebGPUBindGroup[],
    bindGroupOffsets: Nullable<Iterable<number>>[],
    primitiveType: PrimitiveType,
    first: number,
    count: number,
    numInstances: number
  ) {
    const validation = this.validateDraw(
      program,
      bindGroups,
      stateSet,
      primitiveType,
      first,
      count,
      numInstances
    );
    if (validation & VALIDATION_FAILED) {
      return;
    }
    // Into the bundle only: the device has drawn it into the pass already
    this.drawInternal(
      renderBundleEncoder,
      program,
      vertexData,
      stateSet,
      bindGroups,
      bindGroupOffsets,
      primitiveType,
      first,
      count,
      numInstances
    );
  }
  captureIndirect(
    renderBundleEncoder: GPURenderBundleEncoder,
    program: WebGPUProgram,
    vertexData: Nullable<WebGPUVertexLayout>,
    stateSet: WebGPURenderStateSet,
    bindGroups: WebGPUBindGroup[],
    bindGroupOffsets: Nullable<Nullable<Iterable<number>>[]>,
    primitiveType: PrimitiveType,
    indirect: WebGPUIndirectDrawParams
  ) {
    const validation = this.validateDraw(program, bindGroups, stateSet, primitiveType, 0, 0, 1);
    if (validation & VALIDATION_FAILED) {
      return;
    }
    this.drawInternal(
      renderBundleEncoder,
      program,
      vertexData,
      stateSet,
      bindGroups,
      bindGroupOffsets,
      primitiveType,
      0,
      0,
      1,
      indirect
    );
  }
  /**
   * Encodes a draw into the pass, or into a render bundle being captured. The device draws into the
   * pass and captures into the bundle separately, so each encoder takes the draw once.
   */
  private drawInternal(
    encoder: GPURenderPassEncoder | GPURenderBundleEncoder,
    program: WebGPUProgram,
    vertexData: Nullable<WebGPUVertexLayout>,
    stateSet: WebGPURenderStateSet,
    bindGroups: WebGPUBindGroup[],
    bindGroupOffsets: Nullable<Nullable<Iterable<number>>[]>,
    primitiveType: PrimitiveType,
    first: number,
    count: number,
    numInstances: number,
    indirect?: WebGPUIndirectDrawParams
  ) {
    let state = this._encoderStates.get(encoder);
    if (!state) {
      state = new EncoderDrawState();
      this._encoderStates.set(encoder, state);
    }
    // The draw in a group of its own, with the state it sets, see AbstractDevice.debugDrawLabel
    const label = this._device.debugGroupsEnabled ? this._device.debugDrawLabel : null;
    if (label) {
      encoder.pushDebugGroup(label);
    }
    if (this.setBindGroupsForRender(encoder, state, program, bindGroups, bindGroupOffsets)) {
      const pipeline = this._device.pipelineCache.fetchRenderPipeline(
        program,
        vertexData,
        stateSet,
        primitiveType,
        this._frameBufferInfo
      );
      if (pipeline) {
        if (state.pipeline !== pipeline) {
          encoder.setPipeline(pipeline);
          state.pipeline = pipeline;
        }
        const stencilState = stateSet?.stencilState;
        // A bundle takes the reference of the pass it is executed in, see WebGPUDevice.captureStencilRef
        if (
          stencilState &&
          encoder === this._renderPassEncoder &&
          state.stencilReference !== stencilState.ref
        ) {
          this._renderPassEncoder.setStencilReference(stencilState.ref);
          state.stencilReference = stencilState.ref;
        }
        if (vertexData) {
          const vertexBuffers = vertexData.getLayouts(program.vertexAttributes)?.buffers;
          if (vertexBuffers) {
            for (let index = 0; index < vertexBuffers.length; index++) {
              const buffer = vertexBuffers[index].buffer.object as GPUBuffer;
              const offset = vertexBuffers[index].drawOffset;
              if (state.vertexBuffers[index] !== buffer || state.vertexOffsets[index] !== offset) {
                encoder.setVertexBuffer(index, buffer, offset);
                state.vertexBuffers[index] = buffer;
                state.vertexOffsets[index] = offset;
              }
            }
          }
          const indexBuffer = vertexData.getIndexBuffer() as unknown as WebGPUIndexBuffer;
          if (indexBuffer) {
            const indexFormat: GPUIndexFormat = indexBuffer.indexType === typeU16 ? 'uint16' : 'uint32';
            if (state.indexBuffer !== indexBuffer.object || state.indexFormat !== indexFormat) {
              encoder.setIndexBuffer(indexBuffer.object!, indexFormat);
              state.indexBuffer = indexBuffer.object!;
              state.indexFormat = indexFormat;
            }
            if (indirect) {
              this.drawIndirectInternal(encoder, indirect, true);
            } else {
              encoder.drawIndexed(count, numInstances, first);
            }
          } else if (indirect) {
            this.drawIndirectInternal(encoder, indirect, false);
          } else {
            encoder.draw(count, numInstances, first);
          }
        } else if (indirect) {
          this.drawIndirectInternal(encoder, indirect, false);
        } else {
          encoder.draw(count, numInstances, first);
        }
      }
    }
    if (label) {
      encoder.popDebugGroup();
    }
  }
  private drawIndirectInternal(
    encoder: GPURenderPassEncoder | GPURenderBundleEncoder,
    indirect: WebGPUIndirectDrawParams,
    hasIndexBuffer: boolean
  ) {
    if (indirect.indexed !== hasIndexBuffer) {
      console.error(
        indirect.indexed
          ? 'drawIndexedIndirect() requires the current vertex layout to have an index buffer'
          : 'drawIndirect() must not be used with a vertex layout that has an index buffer, use drawIndexedIndirect() instead'
      );
      return;
    }
    if (indirect.indexed) {
      encoder.drawIndexedIndirect(indirect.buffer, indirect.offset);
    } else {
      encoder.drawIndirect(indirect.buffer, indirect.offset);
    }
  }
  private validateDraw(
    program: WebGPUProgram,
    bindGroups: WebGPUBindGroup[],
    stateSet: WebGPURenderStateSet,
    primitiveType: PrimitiveType,
    first: number,
    count: number,
    numInstances: number
  ) {
    let validation = 0;
    const colorTargetCount = this._frameBufferInfo.colorFormats.length;
    if (colorTargetCount !== 0 && program.fragmentOutputCount !== colorTargetCount) {
      let outputMismatch = program.fragmentOutputCount > colorTargetCount;
      if (program.fragmentOutputCount < colorTargetCount) {
        for (let i = program.fragmentOutputCount; i < colorTargetCount; i++) {
          const writeMask =
            stateSet?.getColorStateForTarget(i).internalState.internal ??
            (WebGPUColorState.defaultState as WebGPUColorState).internalState.internal;
          if (writeMask !== 0) {
            outputMismatch = true;
            break;
          }
        }
      }
      if (outputMismatch) {
        const framebuffer = this._frameBufferInfo.frameBuffer;
        const colorAttachments = framebuffer?.getColorAttachments().map((texture, index) => ({
          index,
          name: texture?.name,
          uid: texture?.uid,
          format: texture?.format
        })) ?? [{ index: 0, name: '<backbuffer>', uid: 0, format: this._frameBufferInfo.colorFormats[0] }];
        console.error('WebGPU draw validation failed: fragment color output count mismatch', {
          programName: program.name,
          programLabel: program.label,
          programHash: program.hash,
          fragmentOutputCount: program.fragmentOutputCount,
          colorTargetCount,
          colorFormats: this._frameBufferInfo.colorFormats,
          depthFormat: this._frameBufferInfo.depthFormat,
          framebufferName: framebuffer?.name ?? '<backbuffer>',
          framebufferHash: this._frameBufferInfo.hash,
          colorAttachments,
          primitiveType,
          first,
          count,
          numInstances,
          stack: new Error().stack
        });
        validation |= VALIDATION_FAILED;
      }
    }
    if (bindGroups) {
      for (let i = 0; i < program.bindGroupLayouts.length; i++) {
        const bindGroup = bindGroups[i];
        if (bindGroup) {
          if (bindGroup.bindGroup) {
            for (const ubo of bindGroup.bufferList) {
              if (ubo.disposed) {
                validation |= VALIDATION_FAILED;
              }
            }
            for (const tex of bindGroup.textureList) {
              if (tex.disposed) {
                validation |= VALIDATION_FAILED;
              }
              if (tex._isMarkedAsCurrentFB()) {
                console.error('bind resource texture can not be current render target');
                validation |= VALIDATION_FAILED;
              }
            }
          }
        } else {
          console.error(`Missing bind group (${i}) when drawing with program '${program.name}'`);
          return VALIDATION_FAILED;
        }
      }
    }
    if (
      this._frameBufferInfo.frameBuffer &&
      this._frameBufferInfo.frameBuffer.bindFlag !== this._fbBindFlag
    ) {
      validation |= VALIDATION_NEED_NEW_PASS;
    }
    return validation;
  }
  private handleColorAttachmentMipmap(
    texture: WebGPUBaseTexture,
    attachmentGenerateMipmaps: boolean,
    generateMipmaps: boolean
  ): void {
    if (!attachmentGenerateMipmaps || texture.mipLevelCount <= 1) {
      return;
    }
    if (generateMipmaps) {
      this.removeDeferredMipmap(texture);
      texture.generateMipmaps();
    } else if (this._deferredMipmapTextures.indexOf(texture) < 0) {
      this._deferredMipmapTextures.push(texture);
    }
  }
  private flushDeferredMipmap(texture: WebGPUBaseTexture): void {
    if (this.removeDeferredMipmap(texture) && !texture.disposed) {
      texture.generateMipmaps();
    }
  }
  /**
   * Makes the mipmaps put off for the textures the next target stops drawing to. One it goes on
   * drawing whole, with mipmaps of its own, keeps them put off: a texture drawn through several
   * targets in turn, as when fog draws to the scene color without its depth, makes them once
   * when drawing to it is over. Kept, it stays a color attachment of the bound target, which no
   * command samples.
   */
  private flushDeferredMipmapsLeaving(fb: Nullable<WebGPUFrameBuffer>): void {
    if (this._deferredMipmapTextures.length === 0) {
      return;
    }
    const attachments = fb?.getOptions().colorAttachments;
    const textures = this._deferredMipmapTextures.splice(0);
    for (const texture of textures) {
      const kept = attachments?.some(
        (attachment) => attachment.texture === texture && attachment.generateMipmaps && !attachment.level
      );
      if (kept) {
        this._deferredMipmapTextures.push(texture);
      } else if (!texture.disposed) {
        texture.generateMipmaps();
      }
    }
  }
  private removeDeferredMipmap(texture: WebGPUBaseTexture): boolean {
    const index = this._deferredMipmapTextures.indexOf(texture);
    if (index >= 0) {
      this._deferredMipmapTextures.splice(index, 1);
      return true;
    }
    return false;
  }
  private setBindGroupsForRender(
    encoder: GPURenderPassEncoder | GPURenderBundleEncoder,
    state: EncoderDrawState,
    program: WebGPUProgram,
    bindGroups: WebGPUBindGroup[],
    bindGroupOffsets: Nullable<Nullable<Iterable<number>>[]>
  ) {
    if (bindGroups) {
      for (let i = 0; i < 4; i++) {
        if (i < program.bindGroupLayouts.length) {
          const bindGroup = bindGroups[i].bindGroup;
          if (!bindGroup) {
            return false;
          }
          const bindGroupOffset = bindGroups[i].getDynamicOffsets() ?? bindGroupOffsets?.[i];
          this.setBindGroup(encoder, state, i, bindGroup, bindGroupOffset ?? null);
        } else {
          this.setBindGroup(encoder, state, i, this._device.emptyBindGroup, null);
        }
      }
    }
    return true;
  }
  /** Sets a bind group of an encoder, unless it is set already with the same dynamic offsets */
  private setBindGroup(
    encoder: GPURenderPassEncoder | GPURenderBundleEncoder,
    state: EncoderDrawState,
    index: number,
    bindGroup: GPUBindGroup,
    offsets: Nullable<Iterable<number>>
  ) {
    const setOffsets = state.bindGroupOffsets[index];
    if (state.bindGroups[index] === bindGroup) {
      let same = true;
      let count = 0;
      if (offsets) {
        for (const offset of offsets) {
          if (count >= setOffsets.length || setOffsets[count] !== offset) {
            same = false;
            break;
          }
          count++;
        }
      }
      if (same && count === setOffsets.length) {
        return;
      }
    }
    state.bindGroups[index] = bindGroup;
    // Copied, as the offsets given may be changed in place for the next draw
    setOffsets.length = 0;
    if (offsets) {
      for (const offset of offsets) {
        setOffsets.push(offset);
      }
    }
    if (setOffsets.length > 0) {
      encoder.setBindGroup(index, bindGroup, setOffsets);
    } else {
      encoder.setBindGroup(index, bindGroup);
    }
  }
}
