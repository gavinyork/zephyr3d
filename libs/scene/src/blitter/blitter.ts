import type { CubeFace, Nullable } from '@zephyr3d/base';
import { DEPTH_FARTHEST, Vector4 } from '@zephyr3d/base';
import type {
  RenderStateSet,
  BaseTexture,
  BindGroup,
  FrameBuffer,
  GPUProgram,
  Texture2D,
  Texture2DArray,
  TextureCube,
  TextureSampler,
  PBGlobalScope,
  PBInsideFunctionScope,
  PBShaderExp
} from '@zephyr3d/device';
import { Primitive } from '../render/primitive';
import { linearToGamma } from '../shaders/misc';
import { getDevice } from '../app/api';

// TODO: support multi-pass filters.

/**
 * Blit type
 * @public
 */
export type BlitType = '2d' | '2d-array' | 'cube';

type BlitProgramInfo = { program: GPUProgram; bindGroup: BindGroup };

/**
 * Base class for any kind of blitters
 * @public
 */
export abstract class Blitter {
  /** @internal */
  protected _hash: Nullable<string>;
  /** @internal */
  protected _renderStates: Nullable<RenderStateSet>;
  /** @internal */
  protected _srgbOut: boolean;
  /** @internal */
  protected _flip: boolean;
  /** @internal */
  protected _viewport: Nullable<number[]>;
  /** @internal */
  protected _scissor: Nullable<number[]>;
  /** @internal */
  protected _destRect: Nullable<number[]>;
  /** @internal */
  protected _offsetParams: Vector4;
  /**
   * Creates an instance of Blitter
   */
  constructor() {
    this._hash = null;
    this._renderStates = null;
    this._srgbOut = false;
    this._flip = false;
    this._viewport = null;
    this._scissor = null;
    this._destRect = null;
    this._offsetParams = new Vector4();
  }
  /** Viewport */
  get viewport() {
    return this._viewport;
  }
  set viewport(val) {
    this._viewport = val;
  }
  /** Scissor rect */
  get scissor() {
    return this._scissor;
  }
  set scissor(val) {
    this._scissor = val;
  }
  /** Destination rectangle */
  get destRect() {
    return this._destRect;
  }
  set destRect(val) {
    if (!!this._destRect !== !!val) {
      this.invalidateHash();
    }
    this._destRect = val;
  }
  /**
   * Whether output color value in gamma color space
   */
  get srgbOut() {
    return this._srgbOut;
  }
  set srgbOut(val) {
    if (this._srgbOut !== !!val) {
      this._srgbOut = !!val;
      this.invalidateHash();
    }
  }
  /**
   * Render states used to do the blitting
   */
  get renderStates() {
    return this._renderStates;
  }
  set renderStates(rs) {
    this._renderStates = rs;
  }
  /**
   * Program hash code
   */
  get hash() {
    if (!this._hash) {
      this._hash = `${this.constructor.name}:${this._srgbOut ? 1 : 0}:${this._flip ? 1 : 0}:${
        this._destRect ? 1 : 0
      }:${this.calcHash()}`;
    }
    return this._hash;
  }
  /**
   * Force the hash code to be regenerated
   */
  invalidateHash() {
    this._hash = null;
  }
  /**
   * Reads a texel from the source texture
   * @param scope - The shader scope
   * @param type - The blit type
   * @param srcTex - The source texture
   * @param uv - The texture coordinate from where the texel will be read
   * @param srcLayer - The layer of the source texture
   * @returns The read texel
   */
  readTexel(
    scope: PBInsideFunctionScope,
    type: BlitType,
    srcTex: PBShaderExp,
    uv: PBShaderExp,
    srcLayer: PBShaderExp,
    sampleType: 'float' | 'int' | 'uint' | 'depth'
  ) {
    const pb = scope.$builder;
    if (sampleType === 'float' || sampleType === 'depth') {
      switch (type) {
        case '2d':
        case 'cube':
          return getDevice().getDeviceCaps().shaderCaps.supportShaderTextureLod
            ? pb.textureSampleLevel(srcTex, uv, 0)
            : pb.textureSample(srcTex, uv);
        case '2d-array':
          return pb.textureArraySampleLevel(srcTex, uv, srcLayer, 0);
        default:
          throw new Error(`Invalid blit type: ${type}`);
      }
    } else {
      switch (type) {
        case '2d':
          return pb.textureLoad(srcTex, pb.ivec2(pb.mul(pb.vec2(pb.textureDimensions(srcTex, 0)), uv)), 0);
        case 'cube':
          throw new Error('Integer format cube texture not supported');
        case '2d-array':
          return pb.textureArrayLoad(
            srcTex,
            pb.ivec2(pb.mul(pb.vec2(pb.textureDimensions(srcTex, 0)), uv)),
            srcLayer,
            0
          );
        default:
          throw new Error(`Invalid blit type: ${type}`);
      }
    }
  }
  /**
   * Writes a texel to destination texture
   * @param scope - The shader scope
   * @param type - The blit type
   * @param uv - The texture coordinate to where the texel will be written
   * @param texel - The texel to be written
   * @returns The written texel
   */
  writeTexel(scope: PBInsideFunctionScope, type: BlitType, uv: PBShaderExp, texel: PBShaderExp) {
    return texel;
  }
  /**
   * Initialize uniforms of the blit program
   * @param _scope - The shader scope
   * @param _type - The blit type
   */
  setup(_scope: PBGlobalScope, _type: BlitType) {}
  /**
   * Update uniforms of the bind group
   * @param bindGroup - The bind group to be updated
   */
  setUniforms(_bindGroup: BindGroup, _sourceTex: BaseTexture) {}
  /**
   * Calculates the destination texel by the source texel
   * @param scope - The shader scope
   * @param type - The blit type
   * @param srcTex - The source texel
   * @param srcUV - The texture coordinate of the source texel
   * @param srcLayer - The layer of the source texture
   * @returns the destination texel
   */
  abstract filter(
    scope: PBInsideFunctionScope,
    type: BlitType,
    srcTex: PBShaderExp,
    srcUV: PBShaderExp,
    srcLayer: PBShaderExp,
    sampeType: 'float' | 'int' | 'uint' | 'depth'
  ): PBShaderExp;
  /**
   * Calculates the hash code
   * @returns the calculated hash code
   */
  protected abstract calcHash(): string;
  /** @internal */
  protected blit2D(source: Texture2D, dest: Nullable<FrameBuffer>, sampler?: Nullable<TextureSampler>): void {
    const device = getDevice();
    const flip = !dest && device.type === 'webgpu';
    const bilinearFiltering = sampler
      ? sampler.magFilter === 'linear' || sampler.minFilter === 'linear' || sampler.mipFilter === 'linear'
      : source.isFilterable();
    const programInfo = getBlitProgram(
      '2d',
      this,
      bilinearFiltering,
      source.isIntegerFormat() ? (source.isSignedFormat() ? 'int' : 'uint') : 'float',
      flip
    );
    programInfo.bindGroup.setTexture('srcTex', source, sampler);
    if (this._destRect) {
      const destWidth = this._viewport?.[2] ?? dest?.getWidth() ?? device.getBackBufferWidth();
      const destHeight = this._viewport?.[3] ?? dest?.getHeight() ?? device.getBackBufferHeight();
      this._offsetParams.setXYZW(
        this._destRect[2] / destWidth,
        this._destRect[3] / destHeight,
        (this._destRect[2] + 2 * this._destRect[0]) / destWidth - 1,
        (this._destRect[3] + 2 * this._destRect[1]) / destHeight - 1
      );
      programInfo.bindGroup.setValue('scaleBias', this._offsetParams);
    }
    this.setUniforms(programInfo.bindGroup, source);
    device.setFramebuffer(dest ?? null);
    device.setViewport(this._viewport);
    device.setScissor(this._scissor);
    device.setProgram(programInfo.program);
    device.setBindGroup(0, programInfo.bindGroup);
    device.setRenderStates(this._renderStates ?? getBlitRenderStateSet());
    getBlitPrimitive2D().draw();
  }
  /** @internal */
  protected blit2DArray(
    source: Texture2DArray,
    dest: Nullable<FrameBuffer>,
    layer: number,
    sampler?: Nullable<TextureSampler>
  ) {
    const device = getDevice();
    const flip = !dest && device.type === 'webgpu';
    const bilinearFiltering = sampler
      ? sampler.magFilter === 'linear' || sampler.minFilter === 'linear' || sampler.mipFilter === 'linear'
      : source.isFilterable();
    const programInfo = getBlitProgram(
      '2d-array',
      this,
      bilinearFiltering,
      source.isIntegerFormat() ? (source.isSignedFormat() ? 'int' : 'uint') : 'float',
      flip
    );
    programInfo.bindGroup.setTexture('srcTex', source, sampler);
    programInfo.bindGroup.setValue('srcLayer', layer);
    this.setUniforms(programInfo.bindGroup, source);
    device.setFramebuffer(dest ?? null);
    device.setViewport(this._viewport);
    device.setScissor(this._scissor);
    device.setProgram(programInfo.program);
    device.setBindGroup(0, programInfo.bindGroup);
    device.setRenderStates(this._renderStates ?? getBlitRenderStateSet());
    getBlitPrimitive2D().draw();
  }
  /** @internal */
  protected blitCubeMap(
    source: TextureCube,
    dest: Nullable<FrameBuffer>,
    face: CubeFace,
    sampler?: Nullable<TextureSampler>
  ) {
    const device = getDevice();
    const flip = !dest && device.type === 'webgpu';
    const bilinearFiltering = sampler
      ? sampler.magFilter === 'linear' || sampler.minFilter === 'linear' || sampler.mipFilter === 'linear'
      : source.isFilterable();
    const programInfo = getBlitProgram(
      'cube',
      this,
      bilinearFiltering,
      source.isIntegerFormat() ? (source.isSignedFormat() ? 'int' : 'uint') : 'float',
      flip
    );
    programInfo.bindGroup.setTexture('srcTex', source, sampler);
    programInfo.bindGroup.setValue('texelSize', 1 / source.width);
    programInfo.bindGroup.setValue('cubeFace', face);
    this.setUniforms(programInfo.bindGroup, source);
    device.setFramebuffer(dest ?? null);
    device.setViewport(this._viewport);
    device.setScissor(this._scissor);
    device.setProgram(programInfo.program);
    device.setBindGroup(0, programInfo.bindGroup);
    device.setRenderStates(this._renderStates ?? getBlitRenderStateSet());
    getBlitPrimitive2D().draw();
  }
  /**
   * Blits a 2D texture to a frame buffer
   * @param source - The source texture
   * @param dest - The frame buffer to blit onto
   * @param sampler - Sampler for source texture
   */
  blit(source: Texture2D, dest: Nullable<FrameBuffer>, sampler?: Nullable<TextureSampler>): void;
  /**
   * Blits a 2D texture to 2D texture or frame buffer
   * @param source - The source texture
   * @param dest - The destination texture or frame buffer
   * @param sampler - Sampler for source texture
   */
  blit(source: Texture2D, dest: Texture2D, sampler?: Nullable<TextureSampler>): void;
  /**
   * Blits a 2D texture to given layer of a 2D array texture
   * @param source - The source texture
   * @param dest - The destination texture
   * @param layer - The layer of the destination texture
   * @param sampler - Sampler for source texture
   */
  blit(source: Texture2D, dest: Texture2DArray, layer: number, sampler?: Nullable<TextureSampler>): void;
  /**
   * Blits a 2d array texture to another 2d array texture
   *
   * @remarks
   * All layers of the source texture will be copied to the destination texture
   *
   * @param source - The source texture
   * @param dest - The destination texture
   * @param sampler - Sampler for source texture
   */
  blit(source: Texture2DArray, dest: Texture2DArray, sampler?: Nullable<TextureSampler>): void;
  /**
   * Blits given layer of a 2d array texture to a frame buffer
   * @param source - The source texture
   * @param dest - The frame buffer to blit onto
   * @param layer - The layer to be copied
   * @param sampler - Sampler for source texture
   */
  blit(
    source: Texture2DArray,
    dest: Nullable<FrameBuffer>,
    layer: number,
    sampler?: Nullable<TextureSampler>
  ): void;
  /**
   * Blits given layer of a 2d array texture to a 2d texture or frame buffer
   * @param source - The source texture
   * @param dest - The destination texture or frame buffer
   * @param layer - The layer to be copied
   * @param sampler - Sampler for source texture
   */
  blit(source: Texture2DArray, dest: Texture2D, layer: number, sampler?: Nullable<TextureSampler>): void;
  /**
   * Blits a cube texture to another cube texture
   *
   * @remarks
   * All faces of the source texture will be copied to the destination texture
   *
   * @param source - The source texture
   * @param dest - The destination texture
   * @param sampler - Sampler for source texture
   */
  blit(source: TextureCube, dest: TextureCube, sampler?: Nullable<TextureSampler>): void;
  /**
   * Blits given face of a cube texture to a frame buffer
   * @param source - The source texture
   * @param dest - The frame buffer to blit onto
   * @param face - The face to be copied
   * @param sampler - Sampler for source texture
   */
  blit(
    source: TextureCube,
    dest: Nullable<FrameBuffer>,
    face: number,
    sampler?: Nullable<TextureSampler>
  ): void;
  /**
   * Blits given face of a cube texture to a 2d texture or frame buffer
   * @param source - The source texture
   * @param dest - The destination texture or frame buffer
   * @param face - The face to be copied
   * @param sampler - Sampler for source texture
   */
  blit(source: TextureCube, dest: Texture2D, face: number, sampler?: Nullable<TextureSampler>): void;
  blit(
    source: BaseTexture,
    dest: BaseTexture | Nullable<FrameBuffer>,
    layer?: number | Nullable<TextureSampler>,
    sampler?: Nullable<TextureSampler>
  ): void;
  blit(
    source: BaseTexture,
    dest: BaseTexture | Nullable<FrameBuffer>,
    layer?: number | Nullable<TextureSampler>,
    sampler?: Nullable<TextureSampler>
  ) {
    const device = getDevice();
    device.pushDeviceStates();
    if (!dest) {
      if (source.isTexture2D()) {
        this.blit2D(source, null, sampler);
      } else if (source.isTexture2DArray()) {
        this.blit2DArray(source, null, (layer as number) || 0, sampler);
      } else if (source.isTextureCube()) {
        this.blitCubeMap(source, null, (layer as number) || 0, sampler);
      } else {
        throw new Error('Blitter.blit() failed: invalid texture type');
      }
    } else {
      const framebuffer = dest.isFramebuffer()
        ? dest
        : device.pool.createTemporalFramebuffer(false, [dest], null);
      const destTexture = dest.isFramebuffer() ? dest.getColorAttachments()?.[0] : dest;
      if (source.isTexture2D()) {
        if (!destTexture?.isTexture2D() && !destTexture?.isTexture2DArray()) {
          throw new Error('Blitter.blit() failed: invalid destination texture type');
        }
        if (destTexture.isTexture2DArray()) {
          framebuffer.setColorAttachmentLayer(0, (layer as number) || 0);
        }
        this.blit2D(source, framebuffer, sampler);
      } else if (source.isTexture2DArray()) {
        if (!destTexture?.isTexture2D() && !destTexture.isTexture2DArray()) {
          throw new Error('Blitter.blit() failed: invalid destination texture type');
        }
        if (destTexture.isTexture2D()) {
          this.blit2DArray(source, framebuffer, (layer as number) || 0, sampler);
        } else {
          const n = Math.min(source.depth, destTexture.depth);
          for (let i = 0; i < n; i++) {
            framebuffer.setColorAttachmentLayer(0, i);
            this.blit2DArray(source, framebuffer, i, layer as TextureSampler);
          }
        }
      } else if (source.isTextureCube()) {
        if (!destTexture.isTextureCube() && !destTexture.isTexture2D()) {
          throw new Error('Blitter.blit() failed: invalid destination texture type');
        }
        if (destTexture.isTextureCube()) {
          for (let i = 0; i < 6; i++) {
            framebuffer.setColorAttachmentCubeFace(0, i);
            this.blitCubeMap(source, framebuffer, i, layer as TextureSampler);
          }
        } else {
          this.blitCubeMap(source, framebuffer, (layer as number) || 0, sampler);
        }
      } else {
        throw new Error('Blitter.blit() failed: invalid texture type');
      }
      if (framebuffer && framebuffer !== dest) {
        device.pool.releaseFrameBuffer(framebuffer);
      }
    }
    device.popDeviceStates();
  }
}

/**
 * The direction in which a pass of a separable blur moves over the source texture, for use in
 * {@link Blitter.filter}.
 *
 * @remarks
 * For a cube texture it lies in the face that is written, whose two axes depend on the face: moving along
 * the one that points out of the face would only look at the same place of it.
 *
 * @param scope - The shader scope
 * @param type - The blit type
 * @param phase - Which of the two passes
 * @returns A vector of length one, of as many components as the texture coordinate
 * @internal
 */
export function getBlurDirection(
  scope: PBInsideFunctionScope,
  type: BlitType,
  phase: 'horizonal' | 'vertical'
): PBShaderExp {
  const pb = scope.$builder;
  if (type !== 'cube') {
    return phase === 'horizonal' ? pb.vec2(1, 0) : pb.vec2(0, 1);
  }
  // It is z that changes from left to right on the faces of +X and -X, and from top to bottom on those of
  // +Y and -Y
  const face = pb.float(scope.cubeFace);
  return phase === 'horizonal'
    ? pb.mix(pb.vec3(0, 0, 1), pb.vec3(1, 0, 0), pb.step(1.5, face))
    : pb.mix(pb.vec3(0, 0, 1), pb.vec3(0, 1, 0), pb.step(1, pb.abs(pb.sub(face, 2.5))));
}

const blitProgramCache: {
  [hash: string]: BlitProgramInfo;
} = {};

let blitPrimitive2D: Nullable<Primitive> = null;
let blitRenderStates: Nullable<RenderStateSet> = null;

function getBlitPrimitive2D() {
  if (!blitPrimitive2D) {
    blitPrimitive2D = new Primitive();
    blitPrimitive2D.createAndSetVertexBuffer(
      'position_f32x2',
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])
    );
    blitPrimitive2D.indexCount = 4;
    blitPrimitive2D.indexStart = 0;
    blitPrimitive2D.primitiveType = 'triangle-strip';
  }
  return blitPrimitive2D;
}

function getBlitRenderStateSet() {
  if (!blitRenderStates) {
    blitRenderStates = getDevice().createRenderStateSet();
    blitRenderStates.useDepthState().enableTest(false).enableWrite(false);
    blitRenderStates.useRasterizerState().setCullMode('none');
  }
  return blitRenderStates;
}

function getBlitProgram(
  type: BlitType,
  filter: Blitter,
  bilinearFiltering: boolean,
  sampleType: 'int' | 'uint' | 'float' | 'depth',
  flip: boolean
) {
  const hash = `${type}:${filter.hash}:${bilinearFiltering}:${sampleType}:${flip ? 1 : 0}`;
  let programInfo = blitProgramCache[hash];
  if (programInfo === undefined) {
    programInfo =
      createBlitProgram(type, filter, bilinearFiltering, sampleType, flip, !!filter.destRect) || null;
    blitProgramCache[hash] = programInfo;
  }
  return programInfo;
}

function createBlitProgram(
  type: BlitType,
  filter: Blitter,
  bilinearFiltering: boolean,
  st: 'int' | 'uint' | 'float' | 'depth',
  flip: boolean,
  scaleBias: boolean
) {
  const program = getDevice().buildRenderProgram({
    vertex(pb) {
      this.$inputs.pos = pb.vec2().attrib('position');
      this.$outputs.uv = pb.vec2();
      if (scaleBias) {
        this.scaleBias = pb.vec4().uniform(0);
      }
      filter.setup(this, type);
      pb.main(function () {
        this.$builtins.position = pb.vec4(this.$inputs.pos, DEPTH_FARTHEST, 1);
        this.$outputs.uv =
          type === 'cube'
            ? pb.mul(pb.vec2(1, -1), this.$inputs.pos.xy)
            : pb.add(pb.mul(this.$inputs.pos.xy, 0.5), pb.vec2(0.5));
        if (getDevice().type === 'webgpu') {
          this.$builtins.position.y = pb.neg(this.$builtins.position.y);
        }
        if (scaleBias) {
          this.$l.xy = pb.add(pb.mul(this.$builtins.position.xy, this.scaleBias.xy), this.scaleBias.zw);
          this.$builtins.position = pb.vec4(this.xy, DEPTH_FARTHEST, 1);
        }
      });
    },
    fragment(pb) {
      switch (type) {
        case '2d':
          if (st === 'int') {
            this.srcTex = pb.itex2D().sampleType('sint').uniform(0);
          } else if (st === 'uint') {
            this.srcTex = pb.utex2D().sampleType('uint').uniform(0);
          } else if (st === 'depth') {
            this.srcTex = pb.tex2DShadow().uniform(0);
          } else {
            this.srcTex = pb
              .tex2D()
              .sampleType(bilinearFiltering ? 'float' : 'unfilterable-float')
              .uniform(0);
          }
          break;
        case '2d-array':
          if (st === 'int') {
            this.srcTex = pb.itex2DArray().sampleType('sint').uniform(0);
          } else if (st === 'uint') {
            this.srcTex = pb.utex2DArray().sampleType('uint').uniform(0);
          } else if (st === 'depth') {
            this.srcTex = pb.tex2DArrayShadow().uniform(0);
          } else {
            this.srcTex = pb
              .tex2DArray()
              .sampleType(bilinearFiltering ? 'float' : 'unfilterable-float')
              .uniform(0);
          }
          this.srcLayer = pb.int().uniform(0);
          break;
        case 'cube':
          if (st === 'int') {
            this.srcTex = pb.itexCube().sampleType('sint').uniform(0);
          } else if (st === 'uint') {
            this.srcTex = pb.utexCube().sampleType('uint').uniform(0);
          } else if (st === 'depth') {
            this.srcTex = pb.texCubeShadow().uniform(0);
          } else {
            this.srcTex = pb
              .texCube()
              .sampleType(bilinearFiltering ? 'float' : 'unfilterable-float')
              .uniform(0);
          }
          this.texelSize = pb.float().uniform(0);
          this.cubeFace = pb.int().uniform(0);
          break;
        default:
          throw new Error(`invalid blit type: ${type}`);
      }
      this.$outputs.outColor = pb.vec4();
      filter.setup(this, type);
      pb.main(function () {
        if (type === 'cube') {
          this.uv = pb.vec3();
          this.$if(pb.equal(this.cubeFace, 0), function () {
            this.uv = pb.vec3(1, this.$inputs.uv.y, pb.neg(this.$inputs.uv.x));
          })
            .$elseif(pb.equal(this.cubeFace, 1), function () {
              this.uv = pb.vec3(-1, this.$inputs.uv.y, this.$inputs.uv.x);
            })
            .$elseif(pb.equal(this.cubeFace, 2), function () {
              this.uv = pb.vec3(this.$inputs.uv.x, 1, pb.neg(this.$inputs.uv.y));
            })
            .$elseif(pb.equal(this.cubeFace, 3), function () {
              this.uv = pb.vec3(this.$inputs.uv.x, -1, this.$inputs.uv.y);
            })
            .$elseif(pb.equal(this.cubeFace, 4), function () {
              this.uv = pb.vec3(this.$inputs.uv.x, this.$inputs.uv.y, 1);
            })
            .$else(function () {
              this.uv = pb.vec3(pb.neg(this.$inputs.uv.x), this.$inputs.uv.y, -1);
            });
        } else {
          this.uv = this.$inputs.uv;
        }
        if (flip) {
          this.uv.y = pb.sub(1, this.uv.y);
        }
        this.$l.outTexel = filter.filter(
          this,
          type,
          this.srcTex,
          this.uv,
          type === '2d' ? null : this.srcLayer,
          st
        );
        this.$outputs.outColor = filter.writeTexel(this, type, this.$inputs.uv, this.outTexel);
        if (filter.srgbOut) {
          this.$outputs.outColor = pb.vec4(
            linearToGamma(this, this.$outputs.outColor.rgb),
            this.$outputs.outColor.a
          );
        }
      });
    }
  })!;
  program.name = `@Blit_${type}_${st}_${bilinearFiltering ? 'bilinear' : 'point'}_${flip ? 'flip' : 'noflip'}`;
  return {
    program,
    bindGroup: getDevice().createBindGroup(program.bindGroupLayouts[0])
  };
}
