/// <reference types="@webgpu/types" />

import { DEPTH_COMPARE_CLOSER } from '@zephyr3d/base';
import { WebGPUObject } from './gpuobject_webgpu';
import type {
  SamplerOptions,
  BaseTexture,
  GPUDataBuffer,
  TextureType,
  TextureFormat
} from '@zephyr3d/device';
import {
  isCompressedTextureFormat,
  hasDepthChannel,
  isFloatTextureFormat,
  isIntegerTextureFormat,
  isSignedTextureFormat,
  getTextureFormatBlockWidth,
  getTextureFormatBlockHeight,
  getTextureFormatBlockSize,
  GPUResourceUsageFlags,
  isSRGBTextureFormat
} from '@zephyr3d/device';
import type { UploadTexture, UploadImage } from './uploadringbuffer';
import { UploadRingBuffer } from './uploadringbuffer';
import { textureFormatMap } from './constants_webgpu';
import type { Immutable, Nullable, RequireOptionals, TypedArray } from '@zephyr3d/base';
import type { WebGPUDevice } from './device';
import type { WebGPUBuffer } from './buffer_webgpu';
import type { WebGPUTextureCaps, TextureFormatInfoWebGPU } from './capabilities_webgpu';
import type { WebGPUBindGroup } from './bindgroup_webgpu';
import { WebGPUMipmapGenerator } from './utils_webgpu';

export abstract class WebGPUBaseTexture<
  T extends GPUTexture | GPUExternalTexture = GPUTexture
> extends WebGPUObject<T> {
  protected _target: TextureType;
  protected _memCost: number;
  protected _views: GPUTextureView[][][];
  protected _defaultView: Nullable<GPUTextureView>;
  protected _storageView: Nullable<GPUTextureView>;
  protected _mipmapDirty: boolean;
  protected _flags: number;
  protected _width: number;
  protected _height: number;
  protected _depth: number;
  protected _format: Nullable<TextureFormat>;
  protected _renderable: boolean;
  protected _fb: boolean;
  protected _gpuFormat: Nullable<GPUTextureFormat>;
  protected _mipLevelCount: number;
  protected _samplerOptions: Nullable<RequireOptionals<SamplerOptions>>;
  protected _ringBuffer: UploadRingBuffer;
  protected _mipBindGroups: WebGPUBindGroup[][];
  /** Per level, see getMipmapComputeBindGroup() */
  protected _mipComputeBindGroups: WebGPUBindGroup[];
  /** Per level: 2d-array view of all layers, see getLayersView() */
  protected _layersViews: GPUTextureView[];
  protected _computeMipmap: boolean;
  protected _pendingUploads: (UploadTexture | UploadImage)[];
  constructor(device: WebGPUDevice, target: TextureType) {
    super(device);
    this._target = target;
    this._flags = 0;
    this._width = 0;
    this._height = 0;
    this._depth = 0;
    this._renderable = false;
    this._fb = false;
    this._format = null;
    this._gpuFormat = null;
    this._mipLevelCount = 0;
    this._samplerOptions = null;
    this._memCost = 0;
    this._mipmapDirty = false;
    this._mipBindGroups = [];
    this._mipComputeBindGroups = [];
    this._layersViews = [];
    this._computeMipmap = false;
    this._views = [];
    this._defaultView = null;
    this._storageView = null;
    this._ringBuffer = new UploadRingBuffer(device);
    this._pendingUploads = [];
  }
  get hash() {
    return this._object ? this._device.gpuGetObjectHash(this._object) : 0;
  }
  get target() {
    return this._target;
  }
  get width() {
    return this._width;
  }
  get height() {
    return this._height;
  }
  get depth() {
    return this._depth;
  }
  get memCost() {
    return this._memCost;
  }
  get format() {
    return this._format!;
  }
  get mipLevelCount() {
    return this._mipLevelCount;
  }
  get gpuFormat() {
    return this._gpuFormat;
  }
  get samplerOptions(): Nullable<Immutable<SamplerOptions>> {
    return this._samplerOptions;
  }
  set samplerOptions(options: Nullable<Immutable<SamplerOptions>>) {
    if (this._format) {
      const params = (this.getTextureCaps() as WebGPUTextureCaps).getTextureFormatInfo(this._format);
      if (options) {
        // Merge defaults with user options first
        const merged: RequireOptionals<SamplerOptions> = Object.assign(
          {},
          this._getSamplerOptions(params, !!options.compare),
          options
        );
        // Then compute maxAnisotropy based on the merged filter settings, unless explicitly set
        if (options.maxAnisotropy === undefined) {
          merged.maxAnisotropy =
            merged.magFilter === 'linear' && merged.minFilter === 'linear' && merged.mipFilter === 'linear'
              ? Math.min(this._device.defaultMaxAnisotropy, this.getTextureCaps().maxAnisotropy)
              : 1;
        }
        this._samplerOptions = merged;
      } else {
        this._samplerOptions = null;
      }
    } else {
      console.error('Set sampler options failed: texture not initialized');
    }
  }
  abstract init(): void;
  abstract readPixels(
    x: number,
    y: number,
    w: number,
    h: number,
    faceOrLayer: number,
    mipLevel: number,
    buffer: TypedArray
  ): Promise<void>;
  abstract readPixelsToBuffer(
    x: number,
    y: number,
    w: number,
    h: number,
    faceOrLayer: number,
    mipLevel: number,
    buffer: GPUDataBuffer
  ): void;
  isTexture(): this is BaseTexture {
    return true;
  }
  isFilterable() {
    if (!this._format || !this.getTextureCaps().getTextureFormatInfo(this._format)?.filterable) {
      return false;
    }
    return true;
  }
  /** @internal */
  clearPendingUploads() {
    if (this._pendingUploads.length > 0) {
      this._pendingUploads = [];
      this._ringBuffer.purge();
    }
  }
  isMipmapDirty() {
    return this._mipmapDirty;
  }
  setMipmapDirty(b: boolean) {
    this._mipmapDirty = b;
  }
  destroy() {
    if (this._object) {
      if (!this.isTextureVideo()) {
        this._device.gpuRemoveObjectHash(this._object);
        (this._object as GPUTexture).destroy();
      }
      this._object = null;
      this._device.updateVideoMemoryCost(-this._memCost);
      this._memCost = 0;
      this._ringBuffer.purge();
      this.releaseViews();
    }
  }
  /** Drops the views of the texture object, and the mip generation bind groups made of them */
  private releaseViews() {
    this._storageView = null;
    this._views = [];
    this._layersViews = [];
    for (const face of this._mipBindGroups) {
      for (const level of face) {
        level?.dispose();
      }
    }
    this._mipBindGroups = [];
    for (const level of this._mipComputeBindGroups) {
      level?.dispose();
    }
    this._mipComputeBindGroups = [];
  }
  restore() {
    if (!this._object && !this._device.isContextLost()) {
      this.init();
    }
  }
  getTextureCaps() {
    return this._device.getDeviceCaps().textureCaps;
  }
  isSRGBFormat() {
    return !!this._format && isSRGBTextureFormat(this._format);
  }
  isFloatFormat() {
    return !!this._format && isFloatTextureFormat(this._format);
  }
  isIntegerFormat() {
    return !!this._format && isIntegerTextureFormat(this._format);
  }
  isSignedFormat() {
    return !!this._format && isSignedTextureFormat(this._format);
  }
  isCompressedFormat() {
    return !!this._format && isCompressedTextureFormat(this._format);
  }
  isDepth() {
    return !!this._format && hasDepthChannel(this._format);
  }
  isRenderable() {
    return this._renderable;
  }
  /** Whether this texture's mip chain is built by the compute path (see WebGPUMipmapGenerator) */
  canGenerateMipmapWithCompute() {
    return this._computeMipmap;
  }
  getView(level?: number, face?: number, mipCount?: number) {
    level = Number(level) || 0;
    face = Number(face) || 0;
    mipCount = Number(mipCount) || 0;
    if (!this._views[face]) {
      this._views[face] = [];
    }
    if (!this._views[face][level]) {
      this._views[face][level] = [];
    }
    if (!this._views[face][level][mipCount]) {
      this._views[face][level][mipCount] = this.createView(level, face, mipCount)!;
    }
    return this._views[face][level][mipCount];
  }
  getDefaultView() {
    return this._defaultView;
  }
  /** View of one mip level across all layers of an array texture, or the six faces of a cube, as a 2d-array */
  getLayersView(level: number) {
    let view = this._layersViews[level];
    if (!view && this._object) {
      view = this._device.gpuCreateTextureView(this._object as GPUTexture, {
        dimension: '2d-array',
        baseMipLevel: level,
        mipLevelCount: 1,
        baseArrayLayer: 0,
        arrayLayerCount: this.isTextureCube() ? 6 : this._depth,
        aspect: 'all'
      });
      this._layersViews[level] = view;
    }
    return view ?? null;
  }
  /**
   * View for binding as a storage texture: the default view restricted to the
   * top mip level, as a storage binding may only see a single level.
   */
  getStorageView() {
    if (this._mipLevelCount <= 1 || !this._object) {
      return this._defaultView;
    }
    if (!this._storageView) {
      this._storageView = this._device.gpuCreateTextureView(this._object as GPUTexture, {
        dimension: this.isTextureCube()
          ? '2d-array'
          : this.isTexture3D()
            ? '3d'
            : this.isTexture2DArray()
              ? '2d-array'
              : '2d',
        baseMipLevel: 0,
        mipLevelCount: 1,
        arrayLayerCount: this.isTextureCube() ? 6 : this.isTexture2DArray() ? this._depth : 1,
        aspect: 'all'
      });
    }
    return this._storageView;
  }
  copyPixelDataToBuffer(
    x: number,
    y: number,
    w: number,
    h: number,
    layer: number,
    level: number,
    buffer: GPUDataBuffer
  ) {
    if (this.isTextureVideo()) {
      throw new Error('copyPixelDataToBuffer() failed: can not copy pixel data of video texture');
    }
    this.sync();
    WebGPUBaseTexture.copyTexturePixelsToBuffer(
      this._device,
      this.object as GPUTexture,
      this.format,
      x,
      y,
      w,
      h,
      layer,
      level,
      buffer
    );
  }
  generateMipmaps() {
    this._mipmapDirty = true;
    this._device.textureUpload(this as WebGPUBaseTexture);
  }
  beginSyncChanges(encoder: Nullable<GPUCommandEncoder>) {
    if (!this.isTextureVideo() && this._pendingUploads.length > 0 && this._object) {
      const cmdEncoder = encoder || this._device.device.createCommandEncoder();
      for (const u of this._pendingUploads) {
        if ((u as UploadTexture).mappedBuffer) {
          const upload = u as UploadTexture;
          cmdEncoder.copyBufferToTexture(
            {
              buffer: upload.mappedBuffer.buffer,
              offset: upload.mappedBuffer.offset,
              bytesPerRow: upload.bufferStride,
              // Counted in block rows, see uploadRaw()
              rowsPerImage: upload.uploadHeight / getTextureFormatBlockHeight(this._format!)
            },
            {
              texture: this._object as GPUTexture,
              origin: {
                x: upload.uploadOffsetX,
                y: upload.uploadOffsetY,
                z: upload.uploadOffsetZ
              },
              mipLevel: upload.mipLevel
            },
            {
              width: upload.uploadWidth,
              height: upload.uploadHeight,
              depthOrArrayLayers: upload.uploadDepth
            }
          );
        } else if ((u as UploadImage).image) {
          const upload = u as UploadImage;
          // FIXME: copy image cannot be queued into the command buffer
          const copyView: GPUImageCopyTextureTagged = {
            texture: this._object as GPUTexture,
            origin: {
              x: upload.offsetX,
              y: upload.offsetY,
              z: upload.offsetZ
            },
            mipLevel: upload.mipLevel,
            premultipliedAlpha: false
          };
          this._device.device.queue.copyExternalImageToTexture(
            {
              source: upload.image,
              origin: {
                x: upload.srcX,
                y: upload.srcY
              }
            },
            copyView,
            {
              width: upload.width,
              height: upload.height,
              depthOrArrayLayers: upload.depth
            }
          );
        }
      }
      this._pendingUploads.length = 0;
      if (!encoder) {
        this._device.device.queue.submit([cmdEncoder.finish()]);
      }
      this._ringBuffer.beginUploads();
    }
  }
  endSyncChanges() {
    if (this._flags & GPUResourceUsageFlags.DYNAMIC) {
      this._ringBuffer.endUploads();
    } else {
      this._ringBuffer.purge();
    }
  }
  getDefaultSampler(shadow: boolean) {
    const params = (this.getTextureCaps() as WebGPUTextureCaps).getTextureFormatInfo(this._format!);
    return this._device.createSampler(
      !this._samplerOptions || !this._samplerOptions.compare !== !shadow
        ? this._getSamplerOptions(params, shadow)
        : this._samplerOptions
    );
  }
  abstract createView(level?: number, face?: number, mipCount?: number): Nullable<GPUTextureView>;
  /** @internal */
  private sync() {
    // Texture readbacks no longer force an immediate `device.flush()` here: the copy is
    // encoded into the frame's command stream (see copyTexturePixelsToBuffer) and submitted
    // with the rest of the frame, so ordering after preceding renders is preserved without
    // a mid-frame submit.
    /*
    if (this._pendingUploads) {
      if (this._device.isTextureUploading(this as WebGPUBaseTexture)) {
        this._device.currentPass.end();
      } else {
        this.beginSyncChanges(null);
        this.endSyncChanges();
      }
    }
    */
  }
  /** @internal */
  protected _calcMipLevelCount(format: TextureFormat, width: number, height: number, _depth: number) {
    if (hasDepthChannel(format) || this.isTextureVideo()) {
      return 1;
    }
    if (this._flags & GPUResourceUsageFlags.TF_NO_MIPMAP) {
      return 1;
    }
    if (this.isTexture3D()) {
      // Only the compute path can build a 3d chain - a 3d texture cannot be a render
      // attachment. Writable ones keep a single level so their default view stays a valid
      // storage binding.
      return !(this._flags & GPUResourceUsageFlags.TF_WRITABLE) &&
        WebGPUMipmapGenerator.supportsComputeMipmap(this._device, format)
        ? Math.floor(Math.log2(Math.max(width, height, _depth))) + 1
        : 1;
    }
    const params = (this.getTextureCaps() as WebGPUTextureCaps).getTextureFormatInfo(format);
    if (!params || !params.renderable) {
      return 1;
    }
    return Math.floor(Math.log2(Math.max(width, height))) + 1;
  }
  /** @internal */
  protected allocInternal(
    format: TextureFormat,
    width: number,
    height: number,
    depth: number,
    numMipLevels: number
  ) {
    if (this.isTextureVideo()) {
      return;
    }
    if (numMipLevels === 0) {
      numMipLevels = this._calcMipLevelCount(format, width, height, depth);
    } else if (numMipLevels !== 1) {
      let size = Math.max(width, height);
      if (this.isTexture3D()) {
        size = Math.max(size, depth);
      }
      const autoMipLevelCount = Math.floor(Math.log2(size)) + 1; //this._calcMipLevelCount(format, width, height, depth);
      //const autoMipLevelCount = this._calcMipLevelCount(format, width, height, depth);
      if (!Number.isInteger(numMipLevels) || numMipLevels < 0 || numMipLevels > autoMipLevelCount) {
        numMipLevels = autoMipLevelCount;
      }
    }
    if (
      this._object &&
      (this._format !== format ||
        this._width !== width ||
        this._height !== height ||
        this._depth !== depth ||
        this._mipLevelCount !== numMipLevels)
    ) {
      const obj = this._object;
      this._device.gpuRemoveObjectHash(obj);
      this._device.runNextFrame(() => {
        (obj as GPUTexture).destroy();
      });
      this._object = null;
      this.releaseViews();
    }
    if (!this._object) {
      this._format = format;
      this._width = width;
      this._height = height;
      this._depth = depth;
      this._mipLevelCount = numMipLevels;
      if (!this._device.isContextLost()) {
        this._gpuFormat = textureFormatMap[this._format];
        const params = (this.getTextureCaps() as WebGPUTextureCaps).getTextureFormatInfo(this._format);
        if (this._flags & GPUResourceUsageFlags.TF_WRITABLE && !params.writable) {
          throw new Error(
            `WebGPU: texture format ${this._format} cannot be a storage texture on this device (8 and 16 bit one and two component formats need texture-formats-tier1)`
          );
        }
        this._renderable = params.renderable && !(this._flags & GPUResourceUsageFlags.TF_WRITABLE);
        // Mip chains of storage-capable formats are generated in a compute pass, which needs
        // the texture to be bindable as a storage texture.
        this._computeMipmap =
          this._mipLevelCount > 1 && WebGPUMipmapGenerator.supportsComputeMipmap(this._device, this._format);
        this._object = this._device.gpuCreateTexture({
          size: {
            width: this._width,
            height: this._height,
            depthOrArrayLayers: this.isTextureCube() ? 6 : this._depth
          },
          format: this._gpuFormat,
          mipLevelCount: this._mipLevelCount,
          sampleCount: 1,
          dimension: this.isTexture3D() ? '3d' : '2d',
          usage:
            GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.COPY_DST |
            GPUTextureUsage.COPY_SRC |
            (this._renderable && !this.isTexture3D() ? GPUTextureUsage.RENDER_ATTACHMENT : 0) |
            (this._flags & GPUResourceUsageFlags.TF_WRITABLE || this._computeMipmap
              ? GPUTextureUsage.STORAGE_BINDING
              : 0)
        }) as any;
        this._storageView = null;
        this._defaultView = this._device.gpuCreateTextureView(this._object as GPUTexture, {
          dimension: this.isTextureCube()
            ? 'cube'
            : this.isTexture3D()
              ? '3d'
              : this.isTexture2DArray()
                ? '2d-array'
                : '2d',
          arrayLayerCount: this.isTextureCube() ? 6 : this.isTexture2DArray() ? this._depth : 1,
          aspect: hasDepthChannel(this.format) ? 'depth-only' : 'all'
        });
        const memCost = (this.getTextureCaps() as WebGPUTextureCaps).calcMemoryUsage(
          this._format,
          this._width * this._height * (this.isTextureCube() ? 6 : this._depth)
        );
        this._device.updateVideoMemoryCost(memCost - this._memCost);
        this._memCost = memCost;
      }
    }
  }
  static calculateBufferSizeForCopy(width: number, height: number, format: TextureFormat) {
    const blockWidth = getTextureFormatBlockWidth(format);
    const blockHeight = getTextureFormatBlockHeight(format);
    const blockSize = getTextureFormatBlockSize(format);
    const blocksPerRow = Math.ceil(width / blockWidth);
    const blocksPerCol = Math.ceil(height / blockHeight);
    const rowStride = blocksPerRow * blockSize;
    const bufferStride = (rowStride + 255) & ~255;
    const size = blocksPerCol * rowStride;
    const sizeAligned = blocksPerCol * bufferStride;
    return { size, sizeAligned, strideAligned: bufferStride, stride: rowStride, numRows: blocksPerCol };
  }
  /** @internal */
  static copyTexturePixelsToBuffer(
    device: WebGPUDevice,
    texture: GPUTexture,
    format: TextureFormat,
    x: number,
    y: number,
    w: number,
    h: number,
    layer: number,
    level: number,
    buffer: GPUDataBuffer
  ) {
    if (!((buffer as WebGPUBuffer).gpuUsage & GPUBufferUsage.COPY_DST)) {
      console.error(
        'copyTexturePixelsToBuffer() failed: destination buffer does not have COPY_DST usage set'
      );
      return;
    }
    const { size, sizeAligned, stride, strideAligned, numRows } = this.calculateBufferSizeForCopy(
      w,
      h,
      format
    );
    if (buffer.byteLength < size) {
      console.error(
        `copyTexturePixelsToBuffer() failed: destination buffer size is ${buffer.byteLength}, should be at least ${size}`
      );
      return;
    }
    const tmpBuffer = device.gpuCreateBuffer(
      {
        label: 'ReadbackTemp',
        size: sizeAligned,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      },
      'ReadbackTemp'
    );
    // Encode the copy into the frame's command stream instead of submitting a standalone
    // command buffer. This keeps the copy ordered after any preceding render (same stream)
    // and avoids a mid-frame `queue.submit()` that would otherwise pollute GPU timings of
    // whichever pass triggered the readback (e.g. GPU picking).
    device.commandQueue.encodeReadback(
      (encoder) => {
        encoder.copyTextureToBuffer(
          {
            texture: texture,
            mipLevel: level ?? 0,
            origin: {
              x: x,
              y: y,
              z: layer ?? 0
            }
          },
          {
            buffer: tmpBuffer,
            offset: 0,
            bytesPerRow: strideAligned
          },
          {
            width: w,
            height: h,
            depthOrArrayLayers: 1
          }
        );
        if (size !== sizeAligned) {
          for (let i = 0; i < numRows; i++) {
            encoder.copyBufferToBuffer(
              tmpBuffer,
              i * strideAligned,
              buffer.object as GPUBuffer,
              i * stride,
              stride
            );
          }
        } else {
          encoder.copyBufferToBuffer(tmpBuffer, 0, buffer.object as GPUBuffer, 0, size);
        }
      },
      [tmpBuffer]
    );
  }
  /** @internal */
  protected uploadRaw(
    pixels: TypedArray,
    width: number,
    height: number,
    depth: number,
    offsetX: number,
    offsetY: number,
    offsetZ: number,
    miplevel: number
  ) {
    if (this.isTextureVideo()) {
      console.error('BaseTexture.uploadRaw(): Cannot upload to video texture');
      return;
    }
    const data = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    const info = (this.getTextureCaps() as WebGPUTextureCaps).getTextureFormatInfo(this._format!);
    const blockWidth = info.blockWidth || 1;
    const blockHeight = info.blockHeight || 1;
    const blocksPerRow = Math.ceil(width / blockWidth);
    const blocksPerCol = Math.ceil(height / blockHeight);
    const rowStride = blocksPerRow * info.size;
    if (rowStride * blocksPerCol * depth > data.byteLength) {
      throw new Error(`WebGPUTexture.update() invalid data size: ${data.byteLength}`);
    }
    if (!this._device.commandQueue.hasActiveWork() && !this._device.isTextureUploading(this as any)) {
      this.clearPendingUploads();
      const destination: GPUTexelCopyTextureInfo = {
        texture: this._object as GPUTexture,
        mipLevel: miplevel,
        origin: {
          x: offsetX,
          y: offsetY,
          z: offsetZ
        }
      };
      const dataLayout: GPUTexelCopyBufferLayout = {
        bytesPerRow: rowStride,
        // Counted in block rows; texel rows would misplace every layer after the first
        rowsPerImage: blocksPerCol
      };
      const size: GPUExtent3D = {
        width: blockWidth * blocksPerRow,
        height: blockHeight * blocksPerCol,
        depthOrArrayLayers: depth
      };
      this._device.device.queue.writeTexture(destination, data, dataLayout, size);
    } else {
      this._device.textureUpload(this as WebGPUBaseTexture);
      const bufferStride = (rowStride + 255) & ~255; // align to 256 bytes
      const uploadSize = bufferStride * blocksPerCol * depth;
      const upload = this._ringBuffer.uploadBuffer(null, null, 0, 0, uploadSize);
      const mappedRange = upload.mappedBuffer.mappedRange!;
      const src = new Uint8Array(data);
      const dst = new Uint8Array(mappedRange, upload.mappedBuffer.offset, uploadSize);
      if (uploadSize === data.byteLength) {
        dst.set(new Uint8Array(data));
      } else {
        for (let d = 0; d < depth; d++) {
          const srcLayerOffset = d * rowStride * blocksPerCol;
          const dstLayerOffset = d * bufferStride * blocksPerCol;
          for (let i = 0; i < blocksPerCol; i++) {
            dst.set(
              src.subarray(srcLayerOffset + i * rowStride, srcLayerOffset + (i + 1) * rowStride),
              dstLayerOffset + i * bufferStride
            );
          }
        }
      }
      this._pendingUploads.push({
        mappedBuffer: upload.mappedBuffer,
        uploadOffsetX: offsetX,
        uploadOffsetY: offsetY,
        uploadOffsetZ: offsetZ,
        uploadWidth: blockWidth * blocksPerRow,
        uploadHeight: blockHeight * blocksPerCol,
        uploadDepth: depth,
        bufferStride: bufferStride,
        mipLevel: miplevel
      });
    }
  }
  /** @internal */
  protected uploadImageData(
    data: ImageBitmap | HTMLCanvasElement,
    srcX: number,
    srcY: number,
    width: number,
    height: number,
    destX: number,
    destY: number,
    miplevel: number,
    layer: number
  ) {
    if (this.isTextureVideo()) {
      console.error('BaseTexture.uploadImageData(): Cannot upload to video texture');
      return;
    }
    if (this._device.device.queue.copyExternalImageToTexture) {
      if (this._device.commandQueue.hasActiveWork() || this._device.isTextureUploading(this as any)) {
        this._device.flush();
      }
      const copyView: GPUCopyExternalImageDestInfo = {
        texture: this._object as GPUTexture,
        origin: {
          x: destX,
          y: destY,
          z: layer ?? 0
        },
        mipLevel: miplevel ?? 0,
        premultipliedAlpha: false
      };
      this._device.device.queue.copyExternalImageToTexture(
        {
          source: data,
          origin: {
            x: srcX ?? 0,
            y: srcY ?? 0
          }
        },
        copyView,
        {
          width: width,
          height: height,
          depthOrArrayLayers: 1
        }
      );
    } else {
      this._device.textureUpload(this as WebGPUBaseTexture);
      this._pendingUploads.push({
        image: data,
        offsetX: destX,
        offsetY: destY,
        offsetZ: layer ?? 0,
        srcX: srcX ?? 0,
        srcY: srcY ?? 0,
        srcZ: 0,
        width: width,
        height: height,
        depth: 1,
        mipLevel: miplevel ?? 0
      });
    }
  }
  getMipmapGenerationBindGroup(level: number, face: number) {
    const faceGroups = this._mipBindGroups;
    let levelGroups = faceGroups[face];
    if (!levelGroups) {
      levelGroups = [];
      faceGroups[face] = levelGroups;
    }
    let levelGroup = levelGroups[level];
    if (!levelGroup) {
      levelGroup = this._device.createBindGroup(
        WebGPUMipmapGenerator.getMipmapGenerationBindGroupLayout(this._device)
      ) as WebGPUBindGroup;
      levelGroup.setTextureView('tex', this, level - 1, face, 1);
      levelGroups[level] = levelGroup;
    }
    return levelGroup;
  }
  /**
   * Bind group building mip level `level` from the one above in the compute path: of all
   * layers of an array texture, or all faces of a cube, at once.
   */
  getMipmapComputeBindGroup(level: number) {
    let bindGroup = this._mipComputeBindGroups[level];
    if (!bindGroup) {
      if (this._target === '2darray' || this._target === 'cube') {
        bindGroup = this._device.createBindGroup(
          WebGPUMipmapGenerator.getComputeMipmapLayersBindGroupLayout(this._device, this.format)
        ) as WebGPUBindGroup;
        bindGroup.setTextureLayersView('srcTex', this, level - 1);
        bindGroup.setTextureLayersView('dstTex', this, level);
      } else {
        bindGroup = this._device.createBindGroup(
          WebGPUMipmapGenerator.getComputeMipmapBindGroupLayout(this._device, this.format, this.isTexture3D())
        ) as WebGPUBindGroup;
        bindGroup.setTextureView('srcTex', this, level - 1, 0, 1);
        bindGroup.setTextureView('dstTex', this, level, 0, 1);
      }
      this._mipComputeBindGroups[level] = bindGroup;
    }
    return bindGroup;
  }
  /** @internal */
  protected _getSamplerOptions(params: Partial<TextureFormatInfoWebGPU>, shadow: boolean) {
    const comparison = this.isDepth() && shadow;
    const filterable = params.filterable || comparison;
    const magFilter = filterable ? 'linear' : 'nearest';
    const minFilter = params.filterable ? 'linear' : 'nearest';
    const mipFilter = this._mipLevelCount > 1 ? (filterable ? 'linear' : 'nearest') : 'none';
    return {
      addressU: 'clamp',
      addressV: 'clamp',
      addressW: 'clamp',
      magFilter,
      minFilter,
      mipFilter,
      lodMin: 0,
      lodMax: 32,
      // Only with linear filtering throughout, which WebGPU requires of an anisotropic sampler
      maxAnisotropy:
        magFilter === 'linear' && minFilter === 'linear' && mipFilter === 'linear'
          ? Math.min(this._device.defaultMaxAnisotropy, this.getTextureCaps().maxAnisotropy)
          : 1,
      compare: comparison ? DEPTH_COMPARE_CLOSER : null
    } as const;
  }
  /** @internal */
  _markAsCurrentFB(b: boolean) {
    this._fb = b;
  }
  /** @internal */
  _isMarkedAsCurrentFB() {
    return this._fb;
  }
}
