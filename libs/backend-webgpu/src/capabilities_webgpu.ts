import type {
  TextureFormat,
  FramebufferCaps,
  TextureFormatInfo,
  MiscCaps,
  ShaderCaps,
  TextureCaps
} from '@zephyr3d/device';
import type { WebGPUDevice } from './device';
import type { Immutable } from '@zephyr3d/base';

export interface TextureParams {
  gpuFormat: GPUTextureFormat;
  stride: number;
  filterable: boolean;
  renderable: boolean;
  repeatable: boolean;
  compressed: boolean;
  writable: boolean;
  generateMipmap: boolean;
}

export interface TextureFormatInfoWebGPU extends TextureFormatInfo {
  gpuSampleType: GPUTextureSampleType;
  filterable: boolean;
  renderable: boolean;
  compressed: boolean;
  writable: boolean;
  readWritable?: boolean;
}

/** Formats texture-formats-tier1 makes storage textures, with read-only and write-only access. */
const TIER1_STORAGE_FORMATS: TextureFormat[] = [
  'r8unorm',
  'r8snorm',
  'r8ui',
  'r8i',
  'rg8unorm',
  'rg8snorm',
  'rg8ui',
  'rg8i',
  'r16ui',
  'r16i',
  'r16f',
  'rg16ui',
  'rg16i',
  'rg16f',
  'rg11b10uf'
];
/** Formats texture-formats-tier1 makes render targets. */
const TIER1_RENDERABLE_FORMATS: TextureFormat[] = ['r8snorm', 'rg8snorm', 'rgba8snorm', 'rg11b10uf'];
/** Formats storage textures can read and write without any feature. */
const CORE_READ_WRITE_FORMATS: TextureFormat[] = ['r32f', 'r32ui', 'r32i'];
/** Formats texture-formats-tier2 lets storage textures read and write. */
const TIER2_READ_WRITE_FORMATS: TextureFormat[] = [
  'r8unorm',
  'r8ui',
  'r8i',
  'rgba8unorm',
  'rgba8ui',
  'rgba8i',
  'r16ui',
  'r16i',
  'r16f',
  'rgba16ui',
  'rgba16i',
  'rgba16f',
  'rgba32ui',
  'rgba32i',
  'rgba32f'
];

export class WebGPUFramebufferCaps implements FramebufferCaps {
  maxDrawBuffers: number;
  supportPerTargetBlending: boolean;
  maxColorAttachmentBytesPerSample: number;
  supportRenderMipmap: boolean;
  supportMultisampledFramebuffer: boolean;
  supportFloatBlending: boolean;
  supportDepth32float: boolean;
  supportDepth32floatStencil8: boolean;
  constructor(device: WebGPUDevice) {
    this.maxDrawBuffers = device.device.limits.maxColorAttachments;
    this.supportPerTargetBlending = true;
    this.maxColorAttachmentBytesPerSample = device.device.limits.maxColorAttachmentBytesPerSample;
    this.supportRenderMipmap = true;
    this.supportMultisampledFramebuffer = true;
    this.supportFloatBlending = device.device.features.has('float32-blendable');
    this.supportDepth32float = true;
    this.supportDepth32floatStencil8 = device.device.features.has('depth32float-stencil8');
  }
}

export class WebGPUMiscCaps implements MiscCaps {
  supportOversizedViewport: boolean;
  supportBlendMinMax: boolean;
  support32BitIndex: boolean;
  supportDepthClamp: boolean;
  supportClipControl: boolean;
  supportDrawIndirect: boolean;
  supportDispatchIndirect: boolean;
  supportIndirectFirstInstance: boolean;
  supportRenderBundleStencilReference: boolean;
  maxBindGroups: number;
  maxTexCoordIndex: number;
  supportTimestampQuery: boolean;
  /**
   * @param device - The device
   * @param bundleStencilReference - Whether render bundles use the pass's stencil reference, as checked
   */
  constructor(device: WebGPUDevice, bundleStencilReference: boolean) {
    this.supportOversizedViewport = false;
    this.supportBlendMinMax = true;
    this.support32BitIndex = true;
    this.supportDepthClamp = device.device.features.has('depth-clip-control');
    // WebGPU clip space is natively zero-to-one
    this.supportClipControl = true;
    this.supportDrawIndirect = true;
    this.supportDispatchIndirect = true;
    this.supportIndirectFirstInstance = device.device.features.has('indirect-first-instance');
    this.supportRenderBundleStencilReference = bundleStencilReference;
    this.maxBindGroups = 4;
    this.maxTexCoordIndex = 8;
    this.supportTimestampQuery = device.device.features.has('timestamp-query');
  }
}
export class WebGPUShaderCaps implements ShaderCaps {
  supportFragmentDepth: boolean;
  supportStandardDerivatives: boolean;
  supportShaderTextureLod: boolean;
  supportHighPrecisionFloat: boolean;
  supportShaderF16: boolean;
  maxUniformBufferSize: number;
  uniformBufferOffsetAlignment: number;
  maxStorageBufferSize: number;
  storageBufferOffsetAlignment: number;
  maxVertexUniformVectors: number;
  maxFragmentUniformVectors: number;
  constructor(device: WebGPUDevice) {
    this.supportFragmentDepth = true;
    this.supportStandardDerivatives = true;
    this.supportShaderTextureLod = true;
    this.supportHighPrecisionFloat = true;
    this.supportShaderF16 = device.device.features.has('shader-f16');
    this.maxUniformBufferSize = device.device.limits.maxUniformBufferBindingSize || 65536;
    this.uniformBufferOffsetAlignment = device.device.limits.minUniformBufferOffsetAlignment || 256;
    this.maxStorageBufferSize = device.device.limits.maxStorageBufferBindingSize || 128 * 1024 * 1024;
    this.storageBufferOffsetAlignment = device.device.limits.minStorageBufferOffsetAlignment || 256;
    // No loose uniforms: what one uniform buffer binding holds.
    this.maxVertexUniformVectors = this.maxUniformBufferSize >> 4;
    this.maxFragmentUniformVectors = this.maxUniformBufferSize >> 4;
  }
}
export class WebGPUTextureCaps implements TextureCaps {
  private readonly _textureFormatInfos: Record<TextureFormat, TextureFormatInfoWebGPU>;
  maxTextureSize: number;
  maxCubeTextureSize: number;
  npo2Mipmapping: boolean;
  npo2Repeating: boolean;
  supportS3TC: boolean;
  supportS3TCSRGB: boolean;
  supportBPTC: boolean;
  supportRGTC: boolean;
  supportASTC: boolean;
  supportETC2: boolean;
  supportDepthTexture: boolean;
  support3DTexture: boolean;
  supportSRGBTexture: boolean;
  supportFloatTexture: boolean;
  supportLinearFloatTexture: boolean;
  supportHalfFloatTexture: boolean;
  supportLinearHalfFloatTexture: boolean;
  supportAnisotropicFiltering: boolean;
  maxAnisotropy: number;
  supportFloatColorBuffer: boolean;
  supportHalfFloatColorBuffer: boolean;
  supportFloatBlending: boolean;
  supportTextureFormatsTier1: boolean;
  supportTextureFormatsTier2: boolean;
  constructor(device: WebGPUDevice) {
    this.supportAnisotropicFiltering = true;
    // WebGPU clamps maxAnisotropy to at most 16
    this.maxAnisotropy = 16;
    this.supportDepthTexture = true;
    this.support3DTexture = true;
    this.supportSRGBTexture = true;
    this.supportFloatTexture = true;
    this.supportFloatColorBuffer = true;
    this.supportHalfFloatColorBuffer = true;
    // Blending a 32-bit float target requires the optional `float32-blendable` feature. Hardcoding
    // this to true made every consumer believe it was always available: on an adapter without the
    // feature (Firefox at the time of writing), dual-depth-peeling OIT then reported itself as
    // supported, and its first pipeline over an rg32f/rgba32f target failed validation with
    // "Format Rgba32Float is not blendable". WebGPUFramebufferCaps queries the same feature
    // correctly, so the two must not disagree.
    this.supportFloatBlending = device.device.features.has('float32-blendable');
    this.supportS3TC = device.device.features.has('texture-compression-bc');
    this.supportS3TCSRGB = this.supportS3TC;
    this.supportBPTC = this.supportS3TC;
    this.supportRGTC = this.supportS3TC;
    this.supportASTC = device.device.features.has('texture-compression-astc');
    this.supportETC2 = device.device.features.has('texture-compression-etc2');
    this.supportHalfFloatTexture = true;
    this.maxTextureSize = device.device.limits.maxTextureDimension2D;
    this.maxCubeTextureSize = device.device.limits.maxTextureDimension2D;
    this.npo2Mipmapping = true;
    this.npo2Repeating = true;
    const float32Filterable = device.device.features.has('float32-filterable');
    this._textureFormatInfos = {
      ['rgba8unorm']: {
        gpuSampleType: 'float',
        filterable: true,
        renderable: true,
        compressed: false,
        writable: true,
        blockWidth: 1,
        blockHeight: 1,
        size: 4
      },
      ['rgba8snorm']: {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: false,
        writable: true,
        blockWidth: 1,
        blockHeight: 1,
        size: 4
      },
      ['bgra8unorm']: {
        gpuSampleType: 'float',
        filterable: true,
        renderable: true,
        compressed: false,
        writable: device.device.features.has('bgra8unorm-storage'),
        blockWidth: 1,
        blockHeight: 1,
        size: 4
      }
    } as Record<TextureFormat, TextureFormatInfoWebGPU>;
    if (this.supportASTC) {
      for (const k of [
        '4x4',
        '5x4',
        '5x5',
        '6x5',
        '6x6',
        '8x5',
        '8x6',
        '8x8',
        '10x5',
        '10x6',
        '10x8',
        '10x10',
        '12x10',
        '12x12'
      ]) {
        const [w, h] = k.split('x').map((val) => Number(val));
        this._textureFormatInfos[`astc-${k}` as keyof typeof this._textureFormatInfos] = {
          gpuSampleType: 'float',
          filterable: true,
          renderable: false,
          compressed: true,
          writable: false,
          size: 16,
          blockWidth: w,
          blockHeight: h
        };
        this._textureFormatInfos[`astc-${k}-srgb` as keyof typeof this._textureFormatInfos] = {
          gpuSampleType: 'float',
          filterable: true,
          renderable: false,
          compressed: true,
          size: 16,
          writable: false,
          blockWidth: w,
          blockHeight: h
        };
      }
    }
    if (this.supportS3TC) {
      this._textureFormatInfos['dxt1'] = {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: true,
        writable: false,
        size: 8,
        blockWidth: 4,
        blockHeight: 4
      };
      this._textureFormatInfos['dxt3'] = {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: true,
        writable: false,
        size: 16,
        blockWidth: 4,
        blockHeight: 4
      };
      this._textureFormatInfos['dxt5'] = {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: true,
        writable: false,
        size: 16,
        blockWidth: 4,
        blockHeight: 4
      };
    }
    if (this.supportRGTC) {
      this._textureFormatInfos['bc4'] = {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: true,
        writable: false,
        size: 8,
        blockWidth: 4,
        blockHeight: 4
      };
      this._textureFormatInfos['bc4-signed'] = {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: true,
        writable: false,
        size: 8,
        blockWidth: 4,
        blockHeight: 4
      };
      this._textureFormatInfos['bc5'] = {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: true,
        writable: false,
        size: 16,
        blockWidth: 4,
        blockHeight: 4
      };
      this._textureFormatInfos['bc5-signed'] = {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: true,
        writable: false,
        size: 16,
        blockWidth: 4,
        blockHeight: 4
      };
    }
    if (this.supportETC2) {
      const etc: [TextureFormat, number][] = [
        ['etc2-rgb8', 8],
        ['etc2-rgb8-srgb', 8],
        ['etc2-rgb8a1', 8],
        ['etc2-rgb8a1-srgb', 8],
        ['etc2-rgba8', 16],
        ['etc2-rgba8-srgb', 16],
        ['eac-r11', 8],
        ['eac-r11-signed', 8],
        ['eac-rg11', 16],
        ['eac-rg11-signed', 16]
      ];
      for (const [format, size] of etc) {
        this._textureFormatInfos[format] = {
          gpuSampleType: 'float',
          filterable: true,
          renderable: false,
          compressed: true,
          writable: false,
          size,
          blockWidth: 4,
          blockHeight: 4
        };
      }
    }
    if (this.supportBPTC) {
      this._textureFormatInfos['bc6h'] = {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: true,
        writable: false,
        size: 16,
        blockWidth: 4,
        blockHeight: 4
      };
      this._textureFormatInfos['bc6h-signed'] = {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: true,
        writable: false,
        size: 16,
        blockWidth: 4,
        blockHeight: 4
      };
      this._textureFormatInfos['bc7'] = {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: true,
        writable: false,
        size: 16,
        blockWidth: 4,
        blockHeight: 4
      };
      this._textureFormatInfos['bc7-srgb'] = {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: true,
        writable: false,
        size: 16,
        blockWidth: 4,
        blockHeight: 4
      };
    }
    if (this.supportS3TCSRGB) {
      this._textureFormatInfos['dxt1-srgb'] = {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: true,
        writable: false,
        size: 8,
        blockWidth: 4,
        blockHeight: 4
      };
      this._textureFormatInfos['dxt3-srgb'] = {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: true,
        writable: false,
        size: 16,
        blockWidth: 4,
        blockHeight: 4
      };
      this._textureFormatInfos['dxt5-srgb'] = {
        gpuSampleType: 'float',
        filterable: true,
        renderable: false,
        compressed: true,
        writable: false,
        size: 16,
        blockWidth: 4,
        blockHeight: 4
      };
    }
    this._textureFormatInfos['r8unorm'] = {
      gpuSampleType: 'float',
      filterable: true,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 1
    };
    this._textureFormatInfos['r8snorm'] = {
      gpuSampleType: 'float',
      filterable: true,
      renderable: false,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 1
    };
    this._textureFormatInfos['r16f'] = {
      gpuSampleType: 'float',
      filterable: true,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 2
    };
    this._textureFormatInfos['r32f'] = {
      gpuSampleType: float32Filterable ? 'float' : 'unfilterable-float',
      filterable: float32Filterable,
      renderable: true,
      compressed: false,
      writable: true,
      blockWidth: 1,
      blockHeight: 1,
      size: 4
    };
    this._textureFormatInfos['r8ui'] = {
      gpuSampleType: 'uint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 1
    };
    this._textureFormatInfos['r8i'] = {
      gpuSampleType: 'sint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 1
    };
    this._textureFormatInfos['r16ui'] = {
      gpuSampleType: 'uint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 2
    };
    this._textureFormatInfos['r16i'] = {
      gpuSampleType: 'sint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 2
    };
    this._textureFormatInfos['r32ui'] = {
      gpuSampleType: 'uint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: true,
      blockWidth: 1,
      blockHeight: 1,
      size: 4
    };
    this._textureFormatInfos['r32i'] = {
      gpuSampleType: 'sint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: true,
      blockWidth: 1,
      blockHeight: 1,
      size: 4
    };
    this._textureFormatInfos['rg8unorm'] = {
      gpuSampleType: 'float',
      filterable: true,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 2
    };
    this._textureFormatInfos['rg8snorm'] = {
      gpuSampleType: 'float',
      filterable: true,
      renderable: false,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 2
    };
    this._textureFormatInfos['rg16f'] = {
      gpuSampleType: 'float',
      filterable: true,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 4
    };
    this._textureFormatInfos['rg32f'] = {
      gpuSampleType: float32Filterable ? 'float' : 'unfilterable-float',
      filterable: float32Filterable,
      renderable: true,
      compressed: false,
      writable: true,
      blockWidth: 1,
      blockHeight: 1,
      size: 8
    };
    this._textureFormatInfos['rg8ui'] = {
      gpuSampleType: 'uint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 2
    };
    this._textureFormatInfos['rg8i'] = {
      gpuSampleType: 'sint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 2
    };
    this._textureFormatInfos['rg16ui'] = {
      gpuSampleType: 'uint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 4
    };
    this._textureFormatInfos['rg16i'] = {
      gpuSampleType: 'sint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 4
    };
    this._textureFormatInfos['rg32ui'] = {
      gpuSampleType: 'uint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: true,
      blockWidth: 1,
      blockHeight: 1,
      size: 8
    };
    this._textureFormatInfos['rg32i'] = {
      gpuSampleType: 'sint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: true,
      blockWidth: 1,
      blockHeight: 1,
      size: 8
    };
    this._textureFormatInfos['rgba8unorm-srgb'] = {
      gpuSampleType: 'float',
      filterable: true,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 4
    };
    this._textureFormatInfos['bgra8unorm-srgb'] = {
      gpuSampleType: 'float',
      filterable: true,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 4
    };
    this._textureFormatInfos['rgba16f'] = {
      gpuSampleType: 'float',
      filterable: true,
      renderable: true,
      compressed: false,
      writable: true,
      blockWidth: 1,
      blockHeight: 1,
      size: 8
    };
    this._textureFormatInfos['rgba32f'] = {
      gpuSampleType: float32Filterable ? 'float' : 'unfilterable-float',
      filterable: float32Filterable,
      renderable: true,
      compressed: false,
      writable: true,
      blockWidth: 1,
      blockHeight: 1,
      size: 16
    };
    this._textureFormatInfos['rgba8ui'] = {
      gpuSampleType: 'uint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: true,
      blockWidth: 1,
      blockHeight: 1,
      size: 4
    };
    this._textureFormatInfos['rgba8i'] = {
      gpuSampleType: 'sint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: true,
      blockWidth: 1,
      blockHeight: 1,
      size: 4
    };
    this._textureFormatInfos['rgba16ui'] = {
      gpuSampleType: 'uint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: true,
      blockWidth: 1,
      blockHeight: 1,
      size: 8
    };
    this._textureFormatInfos['rgba16i'] = {
      gpuSampleType: 'sint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: true,
      blockWidth: 1,
      blockHeight: 1,
      size: 8
    };
    this._textureFormatInfos['rgba32ui'] = {
      gpuSampleType: 'uint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: true,
      blockWidth: 1,
      blockHeight: 1,
      size: 16
    };
    this._textureFormatInfos['rgba32i'] = {
      gpuSampleType: 'sint',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: true,
      blockWidth: 1,
      blockHeight: 1,
      size: 16
    };
    this._textureFormatInfos['rg11b10uf'] = {
      gpuSampleType: 'float',
      filterable: true,
      renderable: device.device.features.has('rg11b10ufloat-renderable'),
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 4
    };
    this._textureFormatInfos['d16'] = {
      gpuSampleType: 'depth',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 2
    };
    this._textureFormatInfos['d24'] = {
      gpuSampleType: 'depth',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 4
    };
    this._textureFormatInfos['d32f'] = {
      gpuSampleType: 'depth',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 4
    };
    this._textureFormatInfos['d32fs8'] = {
      gpuSampleType: 'depth',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 8
    };
    this._textureFormatInfos['d24s8'] = {
      gpuSampleType: 'depth',
      filterable: false,
      renderable: true,
      compressed: false,
      writable: false,
      blockWidth: 1,
      blockHeight: 1,
      size: 4
    };
    // Storage and render target support beyond the core formats. tier2 enables tier1
    this.supportTextureFormatsTier2 = device.device.features.has('texture-formats-tier2');
    this.supportTextureFormatsTier1 =
      this.supportTextureFormatsTier2 || device.device.features.has('texture-formats-tier1');
    if (this.supportTextureFormatsTier1) {
      for (const format of TIER1_STORAGE_FORMATS) {
        this._textureFormatInfos[format].writable = true;
      }
      for (const format of TIER1_RENDERABLE_FORMATS) {
        this._textureFormatInfos[format].renderable = true;
      }
    }
    for (const format of CORE_READ_WRITE_FORMATS) {
      this._textureFormatInfos[format].readWritable = true;
    }
    if (this.supportTextureFormatsTier2) {
      for (const format of TIER2_READ_WRITE_FORMATS) {
        this._textureFormatInfos[format].readWritable = true;
      }
    }
    this.supportLinearFloatTexture =
      this._textureFormatInfos['r32f'].filterable &&
      this._textureFormatInfos['rg32f'].filterable &&
      this._textureFormatInfos['rgba32f'].filterable;
    this.supportLinearHalfFloatTexture =
      this._textureFormatInfos['r16f'].filterable &&
      this._textureFormatInfos['rg16f'].filterable &&
      this._textureFormatInfos['rgba16f'].filterable;
  }
  calcMemoryUsage(format: TextureFormat, numPixels: number) {
    const info = this._textureFormatInfos[format];
    // size is bytes per block, which is a single texel for uncompressed formats
    return info ? (numPixels * info.size) / (info.blockWidth * info.blockHeight) : 0;
  }
  getTextureFormatInfo(format: TextureFormat): Immutable<TextureFormatInfoWebGPU> {
    return this._textureFormatInfos[format];
  }
}
