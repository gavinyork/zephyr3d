import type { Immutable, Nullable } from '@zephyr3d/base';
import { Disposable, Vector4 } from '@zephyr3d/base';
import type {
  AbstractDevice,
  BindGroup,
  FrameBuffer,
  GPUProgram,
  PBGlobalScope,
  PBInsideFunctionScope,
  PBShaderExp,
  ProgramBuilder,
  RenderStateSet,
  StructuredBuffer,
  Texture2D,
  VertexLayout
} from '@zephyr3d/device';
import { isFloatTextureFormat, isSRGBTextureFormat } from '@zephyr3d/device';
import { getDevice } from '../app/api';
import { gammaToLinear, linearToGamma } from '../shaders/misc';
import { fetchSampler } from '../utility/misc';
import type { UIProgramKind, UIShader } from './shader';
import type { UIRect, UITransform } from './types';

/**
 * What a quad shows.
 *
 * - `Box`: a rectangle with rounded corners and a border, filled with a color, an image, or both.
 * - `Glyph`: a glyph of a distance field atlas, with an outline.
 * - `Arc`: a sector, a ring, or a part of a ring.
 * - `NineSlice`: an image whose borders keep their width while its middle stretches.
 * - `Tile`: a rectangle as `Box`, filled with repetitions of a part of an image.
 * - `Sweep`: a rectangle uncovered clockwise around its center, from the top.
 *
 * @public
 */
export const QuadKind = {
  Box: 0,
  Glyph: 1,
  Arc: 2,
  NineSlice: 3,
  Tile: 4,
  Sweep: 5
} as const;

/** @public */
export type QuadKind = (typeof QuadKind)[keyof typeof QuadKind];

/**
 * A quad to draw with a {@link QuadBatch}.
 *
 * @public
 */
export type QuadDesc = {
  kind: QuadKind;
  x: number;
  y: number;
  width: number;
  height: number;
  /** sRGB, alpha not multiplied in */
  color: ArrayLike<number>;
  /** Color of the border or outline */
  borderColor?: ArrayLike<number>;
  /** Width of the border, inside the rectangle, or of the outline, outside the glyph */
  borderWidth?: number;
  /** Left, top, right, bottom texture coordinates; the whole texture by default */
  uv?: ArrayLike<number>;
  /**
   * Texture coordinates where the image is, for one of several in a texture. Nothing beside it is sampled.
   * Where {@link QuadDesc.uv} reaches beyond, the image is transparent.
   */
  uvBounds?: ArrayLike<number>;
  /**
   * - `Box`, `Tile`: radii of the top left, top right, bottom right and bottom left corners.
   * - `Arc`: inner radius, outer radius, start and end angle in radians, clockwise from the top.
   * - `NineSlice`: left, top, right, bottom widths of the image's borders in texels.
   * - `Sweep`: how much is uncovered, from 0 to 1.
   */
  shape?: ArrayLike<number>;
  /**
   * - `Glyph`: width in texels of the distance range of the atlas, both sides together.
   * - `NineSlice`: size of a border texel.
   * - `Tile`: size of a texel.
   */
  scale?: number;
  texture?: Nullable<Texture2D>;
  /** Repeat the texture outside of the coordinates from 0 to 1 instead of clamping it */
  repeat?: boolean;
};

/**
 * Triangles to draw with a {@link QuadBatch}.
 *
 * @public
 */
export type QuadBatchMeshDesc = {
  /** x, y of each vertex */
  positions: ArrayLike<number>;
  /** u, v of each vertex */
  uvs?: ArrayLike<number>;
  /** r, g, b, a of each vertex, multiplied by `color` */
  colors?: ArrayLike<number>;
  /** Three vertices for each triangle; the vertices in their order by default */
  indices?: ArrayLike<number>;
  color?: ArrayLike<number>;
  texture?: Nullable<Texture2D>;
  repeat?: boolean;
};

type Command = {
  kind: UIProgramKind;
  /** Null when nothing drawn so far samples a texture */
  texture: Nullable<Texture2D>;
  repeat: boolean;
  shader: Nullable<UIShader>;
  /** In pixels from the top left corner, null for everything */
  clip: Nullable<UIRect>;
  first: number;
  count: number;
};

type TextureBinding = { bindGroup: BindGroup; version: number };

const QUAD_FLOATS = 26;
/** Where the position is in the values of a quad */
const QUAD_POSITION = 4;
const MESH_FLOATS = 7;
const INITIAL_QUADS = 128;
const INITIAL_VERTICES = 192;
const NO_SHAPE: readonly number[] = [0, 0, 0, 0];
const FULL_UV: readonly number[] = [0, 0, 1, 1];
/** Beyond any texture coordinate there is */
const NO_BOUNDS: readonly number[] = [-1e4, -1e4, 1e4, 1e4];
const WHITE: readonly number[] = [1, 1, 1, 1];

/** Values of the texture flag: not sampled, texels hold sRGB values, texels hold linear values */
const TEXTURE_NONE = 0;
const TEXTURE_SRGB = 1;
const TEXTURE_LINEAR = 2;
/** Gamma of the display and contrast enhancement text is drawn for, the defaults of DirectWrite */
const TEXT_GAMMA = 1.8;
const TEXT_CONTRAST = 0.5;

/**
 * Draws flat shapes in the order they are added, with as few draw calls as that order allows.
 *
 * Shapes are recorded first and uploaded at once, so that drawing them does not interrupt the render
 * pass. What was recorded stays until {@link QuadBatch.clear} and can be drawn again at no cost.
 *
 * Coordinates are pixels of the target from its top left corner, after the transform given with each
 * shape. Colors blend as sRGB values, as they do in design tools.
 *
 * @public
 */
export class QuadBatch extends Disposable {
  private static readonly _programs: Partial<Record<UIProgramKind, Nullable<GPUProgram>>> = {};
  private static _renderStates: Nullable<RenderStateSet> = null;
  private static _white: Nullable<Texture2D> = null;
  private _quads: Float32Array<ArrayBuffer>;
  private _quadBytes: Uint8Array<ArrayBuffer>;
  private _quadCount: number;
  private _vertices: Float32Array<ArrayBuffer>;
  private _vertexBytes: Uint8Array<ArrayBuffer>;
  private _vertexCount: number;
  private readonly _commands: Command[];
  private _dirty: boolean;
  private _quadBuffer: Nullable<StructuredBuffer>;
  private _quadLayout: Nullable<VertexLayout>;
  private _vertexBuffer: Nullable<StructuredBuffer>;
  private _vertexLayout: Nullable<VertexLayout>;
  private _bindings: Map<Texture2D, [clamped?: TextureBinding, repeated?: TextureBinding]>;
  private readonly _target: Vector4;
  private _targetVersion: number;
  private readonly _textureInfo: Vector4;
  constructor() {
    super();
    this._quads = new Float32Array(INITIAL_QUADS * QUAD_FLOATS);
    this._quadBytes = new Uint8Array(this._quads.buffer);
    this._quadCount = 0;
    this._vertices = new Float32Array(INITIAL_VERTICES * MESH_FLOATS);
    this._vertexBytes = new Uint8Array(this._vertices.buffer);
    this._vertexCount = 0;
    this._commands = [];
    this._dirty = false;
    this._quadBuffer = null;
    this._quadLayout = null;
    this._vertexBuffer = null;
    this._vertexLayout = null;
    this._bindings = new Map();
    this._target = new Vector4(0, 0, 0, 0);
    this._targetVersion = 0;
    this._textureInfo = new Vector4(1, 1, TEXTURE_SRGB, 0);
  }
  /** Number of draw calls recorded */
  get drawCallCount() {
    return this._commands.length;
  }
  /** Number of quads recorded */
  get quadCount() {
    return this._quadCount;
  }
  /** Whether a texture that was recorded is gone. The shapes that need it are not drawn. */
  hasDisposedTextures() {
    return this._commands.some(({ texture }) => texture?.disposed);
  }
  /** The textures of what was recorded */
  get textures(): Set<Texture2D> {
    return new Set(this._commands.map(({ texture }) => texture).filter((texture) => !!texture));
  }
  /** Moves everything recorded so far, in pixels */
  translate(x: number, y: number) {
    for (let i = 0; i < this._quadCount; i++) {
      this._quads[i * QUAD_FLOATS + QUAD_POSITION] += x;
      this._quads[i * QUAD_FLOATS + QUAD_POSITION + 1] += y;
    }
    for (let i = 0; i < this._vertexCount; i++) {
      this._vertices[i * MESH_FLOATS] += x;
      this._vertices[i * MESH_FLOATS + 1] += y;
    }
    // Several commands can share one
    for (const clip of new Set(this._commands.map((command) => command.clip))) {
      if (clip) {
        clip.x += x;
        clip.y += y;
      }
    }
    this._dirty = true;
  }
  /** Forgets everything recorded */
  clear() {
    this._quadCount = 0;
    this._vertexCount = 0;
    this._commands.length = 0;
    this._dirty = true;
  }
  /**
   * Records a quad.
   *
   * @param desc - The quad
   * @param transform - From the coordinates of the quad to pixels
   * @param opacity - Multiplies the alpha of the colors
   * @param clip - Rectangle in pixels outside of which nothing is drawn
   * @param shader - Colors the quad instead of the default program
   */
  addQuad(
    desc: QuadDesc,
    transform: Immutable<UITransform>,
    opacity = 1,
    clip: Nullable<UIRect> = null,
    shader: Nullable<UIShader> = null
  ) {
    const { x, y, width, height, texture = null } = desc;
    if (
      !(width > 0 && height > 0 && opacity > 0) ||
      (clip && !overlaps(transform.getBounds(x, y, width, height), clip, desc.borderWidth ?? 0))
    ) {
      return;
    }
    this.addCommand('quad', texture, !!desc.repeat, shader, clip, this._quadCount, 1);
    if ((this._quadCount + 1) * QUAD_FLOATS > this._quads.length) {
      this._quads = grow(this._quads);
      this._quadBytes = new Uint8Array(this._quads.buffer);
    }
    const uv = desc.uv ?? FULL_UV;
    const bounds = desc.uvBounds ?? NO_BOUNDS;
    const shape = desc.shape ?? NO_SHAPE;
    const data = this._quads;
    let i = this._quadCount * QUAD_FLOATS;
    data[i++] = transform.a;
    data[i++] = transform.b;
    data[i++] = transform.c;
    data[i++] = transform.d;
    data[i++] = transform.a * x + transform.c * y + transform.tx;
    data[i++] = transform.b * x + transform.d * y + transform.ty;
    data[i++] = width;
    data[i++] = height;
    data[i++] = uv[0];
    data[i++] = uv[1];
    data[i++] = uv[2];
    data[i++] = uv[3];
    data[i++] = shape[0];
    data[i++] = shape[1];
    data[i++] = shape[2];
    data[i++] = shape[3];
    data[i++] = desc.borderWidth ?? 0;
    data[i++] = desc.kind;
    data[i++] = getTextureFlag(texture);
    data[i++] = desc.scale ?? 1;
    data[i++] = bounds[0];
    data[i++] = bounds[1];
    data[i++] = bounds[2];
    data[i++] = bounds[3];
    writeColor(this._quadBytes, i++ * 4, desc.color, opacity);
    writeColor(this._quadBytes, i++ * 4, desc.borderColor ?? desc.color, opacity);
    this._quadCount++;
    this._dirty = true;
  }
  /**
   * Records triangles.
   *
   * @param desc - The triangles
   * @param transform - From the coordinates of the vertices to pixels
   * @param opacity - Multiplies the alpha of the colors
   * @param clip - Rectangle in pixels outside of which nothing is drawn
   * @param shader - Colors the triangles instead of the default program
   */
  addMesh(
    desc: QuadBatchMeshDesc,
    transform: Immutable<UITransform>,
    opacity = 1,
    clip: Nullable<UIRect> = null,
    shader: Nullable<UIShader> = null
  ) {
    const { positions, uvs, colors, indices, texture = null } = desc;
    const numIndices = indices?.length ?? positions.length >> 1;
    const count = numIndices - (numIndices % 3);
    if (count === 0 || !(opacity > 0)) {
      return;
    }
    this.addCommand('mesh', texture, !!desc.repeat, shader, clip, this._vertexCount, count);
    while ((this._vertexCount + count) * MESH_FLOATS > this._vertices.length) {
      this._vertices = grow(this._vertices);
      this._vertexBytes = new Uint8Array(this._vertices.buffer);
    }
    const color = desc.color ?? WHITE;
    const vertexColor = new Float32Array(4);
    const data = this._vertices;
    for (let n = 0; n < count; n++) {
      const v = indices ? indices[n] : n;
      const x = positions[v * 2];
      const y = positions[v * 2 + 1];
      const i = (this._vertexCount + n) * MESH_FLOATS;
      data[i] = transform.a * x + transform.c * y + transform.tx;
      data[i + 1] = transform.b * x + transform.d * y + transform.ty;
      data[i + 2] = uvs ? uvs[v * 2] : 0;
      data[i + 3] = uvs ? uvs[v * 2 + 1] : 0;
      data[i + 4] = x;
      data[i + 5] = y;
      for (let c = 0; c < 4; c++) {
        vertexColor[c] = color[c] * (colors ? colors[v * 4 + c] : 1);
      }
      writeColor(this._vertexBytes, (i + 6) * 4, vertexColor, opacity);
    }
    this._vertexCount += count;
    this._dirty = true;
  }
  /**
   * Draws everything recorded into the current framebuffer.
   *
   * @param width - Width in pixels of the target
   * @param height - Height in pixels of the target
   */
  render(width: number, height: number) {
    if (this._commands.length === 0 || width <= 0 || height <= 0) {
      return;
    }
    const device = getDevice();
    const target = device.getFramebuffer();
    this.upload(device);
    this.setTarget(device, target, width, height);
    device.pushDeviceStates();
    try {
      device.setViewport(null);
      device.setRenderStates(QuadBatch.getRenderStates(device));
      let clip: Nullable<UIRect> | undefined = undefined;
      for (const command of this._commands) {
        const program = QuadBatch.getProgram(device, command.kind, command.shader);
        const buffer = command.kind === 'quad' ? this._quadBuffer : this._vertexBuffer;
        const layout = command.kind === 'quad' ? this._quadLayout : this._vertexLayout;
        if (!program || !buffer || !layout || command.texture?.disposed) {
          continue;
        }
        if (clip !== command.clip) {
          clip = command.clip;
          setClip(device, target, clip, height);
        }
        device.setProgram(program);
        device.setBindGroup(0, this.getTextureBinding(device, program, command));
        if (command.shader?.hasUniforms) {
          device.setBindGroup(1, command.shader.getBindGroup(command.kind, program));
        }
        if (command.kind === 'quad') {
          layout.setDrawOffset(buffer, command.first * QUAD_FLOATS * 4);
          layout.drawInstanced('triangle-strip', 0, 4, command.count);
        } else {
          layout.draw('triangle-list', command.first, command.count);
        }
      }
    } finally {
      device.popDeviceStates();
    }
  }
  protected onDispose() {
    super.onDispose();
    this.disposeBuffers();
    this.disposeBindings();
    this._commands.length = 0;
  }
  private addCommand(
    kind: UIProgramKind,
    texture: Nullable<Texture2D>,
    repeat: boolean,
    shader: Nullable<UIShader>,
    clip: Nullable<UIRect>,
    first: number,
    count: number
  ) {
    const last = this._commands[this._commands.length - 1];
    if (last?.kind === kind && last.shader === shader && sameClip(last.clip, clip)) {
      const sameTexture = last.texture === texture && last.repeat === repeat;
      // Quads tell for themselves whether they sample the texture, so those that do not go with any
      if (sameTexture || (kind === 'quad' && !texture)) {
        last.count += count;
        return;
      }
      if (kind === 'quad' && !last.texture) {
        last.texture = texture;
        last.repeat = repeat;
        last.count += count;
        return;
      }
    }
    this._commands.push({
      kind,
      texture,
      repeat,
      shader,
      // The same object for the same rectangle, so that drawing can compare references
      clip: last && sameClip(last.clip, clip) ? last.clip : clip && { ...clip },
      first,
      count
    });
  }
  private upload(device: AbstractDevice) {
    if (!this._dirty) {
      return;
    }
    this._dirty = false;
    if (this._quadCount > 0) {
      if (!this._quadBuffer || this._quadBuffer.byteLength < this._quads.byteLength) {
        this._quadLayout?.dispose();
        this._quadBuffer?.dispose();
        this._quadBuffer = device.createInterleavedVertexBuffer(
          [
            'tex0_f32x4',
            'tex1_f32x4',
            'tex2_f32x4',
            'tex3_f32x4',
            'tex4_f32x4',
            'tex5_f32x4',
            'diffuse_u8normx4',
            'tex6_u8normx4'
          ],
          this._quads,
          { dynamic: true }
        );
        this._quadLayout = device.createVertexLayout({
          vertexBuffers: [{ buffer: this._quadBuffer!, stepMode: 'instance' }]
        });
      } else {
        this._quadBuffer.bufferSubData(0, this._quads, 0, this._quadCount * QUAD_FLOATS);
      }
    }
    if (this._vertexCount > 0) {
      if (!this._vertexBuffer || this._vertexBuffer.byteLength < this._vertices.byteLength) {
        this._vertexLayout?.dispose();
        this._vertexBuffer?.dispose();
        this._vertexBuffer = device.createInterleavedVertexBuffer(
          ['position_f32x2', 'tex0_f32x2', 'tex1_f32x2', 'diffuse_u8normx4'],
          this._vertices,
          { dynamic: true }
        );
        this._vertexLayout = device.createVertexLayout({ vertexBuffers: [{ buffer: this._vertexBuffer! }] });
      } else {
        this._vertexBuffer.bufferSubData(0, this._vertices, 0, this._vertexCount * MESH_FLOATS);
      }
    }
    this.releaseUnusedBindings();
  }
  private setTarget(device: AbstractDevice, target: Nullable<FrameBuffer>, width: number, height: number) {
    // The engine keeps rendered images bottom up in textures; WebGPU needs the flip done for it
    const up = target && device.type === 'webgpu' ? 1 : -1;
    const format = target?.getColorAttachment(0)?.format;
    const linear = format && (isSRGBTextureFormat(format) || isFloatTextureFormat(format)) ? 1 : 0;
    const t = this._target;
    if (t.x !== 2 / width || t.y !== (up * 2) / height || t.z !== up || t.w !== linear) {
      t.setXYZW(2 / width, (up * 2) / height, up, linear);
      this._targetVersion++;
    }
  }
  private getTextureBinding(device: AbstractDevice, program: GPUProgram, command: Command) {
    const texture = command.texture ?? QuadBatch.getWhiteTexture(device);
    let bindings = this._bindings.get(texture);
    if (!bindings) {
      bindings = [];
      this._bindings.set(texture, bindings);
    }
    const index = command.repeat ? 1 : 0;
    let binding = bindings[index];
    if (!binding) {
      // All programs declare the same first bind group
      const bindGroup = device.createBindGroup(program.bindGroupLayouts[0]);
      bindGroup.setTexture(
        'uiTexture',
        texture,
        fetchSampler(command.repeat ? 'repeat_linear' : 'clamp_linear')
      );
      binding = { bindGroup, version: -1 };
      bindings[index] = binding;
    }
    if (binding.version !== this._targetVersion) {
      binding.version = this._targetVersion;
      binding.bindGroup.setValue('uiTarget', this._target);
      this._textureInfo.setXYZW(texture.width, texture.height, getTextureFlag(texture), 0);
      binding.bindGroup.setValue('uiTextureInfo', this._textureInfo);
    }
    return binding.bindGroup;
  }
  private releaseUnusedBindings() {
    if (this._bindings.size > 0) {
      const used = new Set(this._commands.map((command) => command.texture));
      for (const [texture, bindings] of this._bindings) {
        if (!used.has(texture) && texture !== QuadBatch._white) {
          bindings.forEach((binding) => binding?.bindGroup.dispose());
          this._bindings.delete(texture);
        }
      }
    }
  }
  private disposeBindings() {
    for (const bindings of this._bindings.values()) {
      bindings.forEach((binding) => binding?.bindGroup.dispose());
    }
    this._bindings = new Map();
  }
  private disposeBuffers() {
    this._quadLayout?.dispose();
    this._quadBuffer?.dispose();
    this._vertexLayout?.dispose();
    this._vertexBuffer?.dispose();
    this._quadLayout = this._quadBuffer = this._vertexLayout = this._vertexBuffer = null;
  }
  private static getRenderStates(device: AbstractDevice) {
    if (!this._renderStates) {
      this._renderStates = device.createRenderStateSet();
      this._renderStates.useBlendingState().enable(true).setBlendFunc('one', 'inv-src-alpha');
      this._renderStates.useDepthState().enableTest(false).enableWrite(false);
      this._renderStates.useRasterizerState().setCullMode('none');
    }
    return this._renderStates;
  }
  private static getWhiteTexture(device: AbstractDevice) {
    if (!this._white) {
      this._white = device.createTexture2D('rgba8unorm', 1, 1, { mipmapping: false })!;
      this._white.update(new Uint8Array([255, 255, 255, 255]), 0, 0, 1, 1);
    }
    return this._white;
  }
  private static getProgram(device: AbstractDevice, kind: UIProgramKind, shader: Nullable<UIShader>) {
    const programs = shader?.programs ?? this._programs;
    if (programs[kind] === undefined) {
      // Null when it does not compile, so that the error is reported once and not in every frame
      programs[kind] = createProgram(device, kind, shader);
    }
    return programs[kind];
  }
}

function grow(data: Float32Array<ArrayBuffer>) {
  const next = new Float32Array(data.length * 2);
  next.set(data);
  return next;
}

function writeColor(bytes: Uint8Array, offset: number, color: ArrayLike<number>, opacity: number) {
  bytes[offset] = toByte(color[0]);
  bytes[offset + 1] = toByte(color[1]);
  bytes[offset + 2] = toByte(color[2]);
  bytes[offset + 3] = toByte(color[3] * opacity);
}

function toByte(value: number) {
  return Math.round(Math.min(Math.max(value, 0), 1) * 255);
}

function sameClip(a: Nullable<UIRect>, b: Nullable<UIRect>) {
  return (
    a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height)
  );
}

function overlaps(bounds: UIRect, clip: UIRect, margin: number) {
  return (
    bounds.x - margin < clip.x + clip.width &&
    bounds.y - margin < clip.y + clip.height &&
    bounds.x + bounds.width + margin > clip.x &&
    bounds.y + bounds.height + margin > clip.y
  );
}

function getTextureFlag(texture: Nullable<Texture2D>) {
  if (!texture) {
    return TEXTURE_NONE;
  }
  // Sampling an sRGB format decodes it
  return isSRGBTextureFormat(texture.format) || isFloatTextureFormat(texture.format)
    ? TEXTURE_LINEAR
    : TEXTURE_SRGB;
}

function setClip(
  device: AbstractDevice,
  target: Nullable<FrameBuffer>,
  clip: Nullable<UIRect>,
  height: number
) {
  if (!clip) {
    device.setScissor(null);
    return;
  }
  // Rows of a texture run bottom up, see setTarget(); WebGPU counts scissor rows from the other end
  const y = target && device.type === 'webgpu' ? clip.y : height - clip.y - clip.height;
  // Without a framebuffer the device takes CSS pixels
  const scaleX = target ? 1 : 1 / device.getScaleX();
  const scaleY = target ? 1 : 1 / device.getScaleY();
  device.setScissor([clip.x * scaleX, y * scaleY, clip.width * scaleX, clip.height * scaleY]);
}

function createProgram(device: AbstractDevice, kind: UIProgramKind, shader: Nullable<UIShader>) {
  const program = device.buildRenderProgram({
    label: `UI_${kind}${shader ? `_${shader.options.name ?? 'custom'}` : ''}`,
    vertex(pb) {
      declareTarget(this, pb);
      if (kind === 'quad') {
        quadVertex(this, pb);
      } else {
        meshVertex(this, pb);
      }
    },
    fragment(pb) {
      declareTarget(this, pb);
      this.uiTexture = pb.tex2D().uniform(0);
      const uniforms = Object.entries(shader?.options.uniforms ?? {});
      for (const [name, type] of uniforms) {
        this[name] = type === 'texture' ? pb.tex2D().uniform(1) : pb[type]().uniform(1);
      }
      this.$outputs.outColor = pb.vec4();
      if (kind === 'quad') {
        quadFragment(this, pb, shader);
      } else {
        meshFragment(this, pb, shader);
      }
    }
  });
  if (program) {
    program.name = `@UI_${kind}${shader ? `_${shader.options.name ?? 'custom'}` : ''}`;
  }
  return program ?? null;
}

function declareTarget(scope: PBGlobalScope, pb: ProgramBuilder) {
  // Scale from pixels to clip space, sign of up, whether the target takes linear values
  scope.uiTarget = pb.vec4().uniform(0);
  // Width and height in texels, texture flag
  scope.uiTextureInfo = pb.vec4().uniform(0);
}

function toClipSpace(scope: PBInsideFunctionScope, pixel: PBShaderExp) {
  const pb = scope.$builder;
  return pb.vec4(
    pb.sub(pb.mul(pixel.x, scope.uiTarget.x), 1),
    pb.sub(pb.mul(pixel.y, scope.uiTarget.y), scope.uiTarget.z),
    0,
    1
  );
}

function quadVertex(global: PBGlobalScope, pb: ProgramBuilder) {
  global.$inputs.axes = pb.vec4().attrib('texCoord0');
  global.$inputs.placement = pb.vec4().attrib('texCoord1');
  global.$inputs.uvRect = pb.vec4().attrib('texCoord2');
  global.$inputs.shape = pb.vec4().attrib('texCoord3');
  global.$inputs.params = pb.vec4().attrib('texCoord4');
  global.$inputs.uvBounds = pb.vec4().attrib('texCoord5');
  global.$inputs.fill = pb.vec4().attrib('diffuse');
  global.$inputs.border = pb.vec4().attrib('texCoord6');
  pb.main(function () {
    this.$l.index = pb.float(this.$builtins.vertexIndex);
    this.$l.row = pb.floor(pb.mul(this.index, 0.5));
    this.$l.corner = pb.vec2(pb.sub(this.index, pb.mul(this.row, 2)), this.row);
    this.$l.size = this.$inputs.placement.zw;
    // Room for the antialiased edge: one pixel on each side. Glyphs have it in their texture.
    this.$l.pixelSize = pb.div(
      pb.vec2(1),
      pb.max(pb.vec2(pb.length(this.$inputs.axes.xy), pb.length(this.$inputs.axes.zw)), pb.vec2(1e-6))
    );
    this.$l.isGlyph = pb.lessThan(pb.abs(pb.sub(this.$inputs.params.y, QuadKind.Glyph)), 0.5);
    this.$l.margin = this.$choice(this.isGlyph, pb.vec2(0), this.pixelSize);
    this.$l.offset = pb.sub(pb.mul(this.corner, pb.add(this.size, pb.mul(this.margin, 2))), this.margin);
    this.$l.pixel = pb.add(
      this.$inputs.placement.xy,
      pb.mul(this.$inputs.axes.xy, this.offset.x),
      pb.mul(this.$inputs.axes.zw, this.offset.y)
    );
    this.$builtins.position = toClipSpace(this, this.pixel);
    this.$outputs.vOffset = pb.vec4(this.offset, this.size);
    this.$outputs.vUVRect = this.$inputs.uvRect;
    this.$outputs.vUVBounds = this.$inputs.uvBounds;
    this.$outputs.vShape = this.$inputs.shape;
    this.$outputs.vParams = this.$inputs.params;
    this.$outputs.vFill = this.$inputs.fill;
    this.$outputs.vBorder = this.$inputs.border;
  });
}

function quadFragment(global: PBGlobalScope, pb: ProgramBuilder, shader: Nullable<UIShader>) {
  // Texture coordinate along one axis of an image whose ends, a and b wide, do not stretch.
  // ta and tb are the widths of the ends in texture coordinates.
  pb.func(
    'uiSlice',
    [pb.float('p'), pb.float('size'), pb.float('a'), pb.float('b'), pb.float('ta'), pb.float('tb')],
    function () {
      this.$if(pb.lessThan(this.p, this.a), function () {
        this.$return(pb.mul(pb.div(this.p, pb.max(this.a, 1e-5)), this.ta));
      });
      this.$l.fromEnd = pb.sub(this.size, this.p);
      this.$if(pb.lessThan(this.fromEnd, this.b), function () {
        this.$return(pb.sub(1, pb.mul(pb.div(this.fromEnd, pb.max(this.b, 1e-5)), this.tb)));
      });
      this.$l.t = pb.div(pb.sub(this.p, this.a), pb.max(pb.sub(this.size, pb.add(this.a, this.b)), 1e-5));
      this.$return(pb.add(this.ta, pb.mul(this.t, pb.sub(1, pb.add(this.ta, this.tb)))));
    }
  );
  // Keeps bilinear filtering from reaching what is beside an image
  pb.func('uiClampToBounds', [pb.vec2('uv'), pb.vec4('bounds'), pb.vec2('texelSize')], function () {
    this.$l.inset = pb.mul(pb.min(this.texelSize, pb.sub(this.bounds.zw, this.bounds.xy)), 0.5);
    this.$return(pb.clamp(this.uv, pb.add(this.bounds.xy, this.inset), pb.sub(this.bounds.zw, this.inset)));
  });
  // How much there is of an image where some of its empty edges are missing in the texture: what bilinear
  // filtering would give if they were there. Only for the sides where the image reaches beyond its bounds.
  pb.func(
    'uiBoundsCoverage',
    [pb.vec2('uv'), pb.vec4('uvRect'), pb.vec4('bounds'), pb.vec2('texelSize')],
    function () {
      this.$l.margin = pb.mul(this.texelSize, 1e-2);
      this.$l.cutBegin = pb.step(pb.add(pb.min(this.uvRect.xy, this.uvRect.zw), this.margin), this.bounds.xy);
      this.$l.cutEnd = pb.step(pb.add(this.bounds.zw, this.margin), pb.max(this.uvRect.xy, this.uvRect.zw));
      this.$l.begin = pb.add(pb.div(pb.sub(this.uv, this.bounds.xy), this.texelSize), pb.vec2(0.5));
      this.$l.end = pb.add(pb.div(pb.sub(this.bounds.zw, this.uv), this.texelSize), pb.vec2(0.5));
      this.$l.covered = pb.mul(
        pb.mix(pb.vec2(1), pb.clamp(this.begin, pb.vec2(0), pb.vec2(1)), this.cutBegin),
        pb.mix(pb.vec2(1), pb.clamp(this.end, pb.vec2(0), pb.vec2(1)), this.cutEnd)
      );
      this.$return(pb.mul(this.covered.x, this.covered.y));
    }
  );
  // Distance to a rectangle with rounded corners, https://iquilezles.org/articles/distfunctions2d/
  pb.func('uiBoxDistance', [pb.vec2('p'), pb.vec2('halfSize'), pb.vec4('radii')], function () {
    this.$l.pair = this.$choice(pb.lessThan(this.p.x, 0), this.radii.xw, this.radii.yz);
    this.$l.r = this.$choice(pb.lessThan(this.p.y, 0), this.pair.x, this.pair.y);
    this.$l.q = pb.add(pb.sub(pb.abs(this.p), this.halfSize), pb.vec2(this.r));
    this.$return(
      pb.sub(pb.add(pb.min(pb.max(this.q.x, this.q.y), 0), pb.length(pb.max(this.q, pb.vec2(0)))), this.r)
    );
  });
  // Distance to a part of a ring: the ring cut by the two lines through the center at its ends
  pb.func('uiArcDistance', [pb.vec2('p'), pb.vec4('arc')], function () {
    this.$l.r = pb.length(this.p);
    this.$l.d = pb.sub(this.r, this.arc.y);
    this.$if(pb.greaterThan(this.arc.x, 0), function () {
      this.d = pb.max(this.d, pb.sub(this.arc.x, this.r));
    });
    this.$l.halfAngle = pb.mul(pb.sub(this.arc.w, this.arc.z), 0.5);
    this.$if(pb.lessThan(this.halfAngle, Math.PI - 1e-4), function () {
      // Turned so that the middle of the arc is on the positive y axis
      this.$l.middle = pb.mul(pb.add(this.arc.w, this.arc.z), 0.5);
      this.$l.direction = pb.vec2(pb.sin(this.middle), pb.neg(pb.cos(this.middle)));
      this.$l.along = pb.dot(this.p, this.direction);
      this.$l.across = pb.abs(pb.sub(pb.mul(this.p.x, this.direction.y), pb.mul(this.p.y, this.direction.x)));
      this.d = pb.max(
        this.d,
        pb.sub(pb.mul(this.across, pb.cos(this.halfAngle)), pb.mul(this.along, pb.sin(this.halfAngle)))
      );
    });
    this.$return(this.d);
  });
  // Distance to what is uncovered: a rectangle cut by the two lines through its center at its ends. The angle
  // is that in a square, which makes a quarter end in the middle of a side of any rectangle.
  pb.func('uiSweepDistance', [pb.vec2('p'), pb.vec2('size'), pb.float('amount')], function () {
    this.$l.halfAngle = pb.mul(this.amount, Math.PI);
    this.$l.direction = pb.vec2(pb.sin(this.halfAngle), pb.neg(pb.cos(this.halfAngle)));
    this.$l.side = pb.sub(pb.mul(this.p.x, this.direction.y), pb.mul(this.p.y, this.direction.x));
    this.$l.across = pb.mul(
      pb.vec2(this.direction.y, pb.neg(this.direction.x)),
      this.$choice(pb.lessThan(this.side, 0), pb.float(-1), pb.float(1))
    );
    this.$l.normal = pb.sub(
      pb.mul(this.across, pb.cos(this.halfAngle)),
      pb.mul(this.direction, pb.sin(this.halfAngle))
    );
    this.$return(pb.div(pb.dot(this.p, this.normal), pb.length(pb.div(this.normal, this.size))));
  });
  // Blending sRGB values makes thin light text too dark and thin dark text too heavy. This changes the
  // coverage to what gives the result of linear blending, over a background guessed to be the opposite
  // of the text color, with some more contrast for dark text. See SkTMaskGamma_build_correcting_lut() in
  // https://github.com/google/skia/blob/main/src/core/SkMaskGamma.cpp
  pb.func('uiTextCoverage', [pb.float('coverage'), pb.vec3('rgb')], function () {
    this.$l.linearRGB = pb.pow(pb.clamp(this.rgb, pb.vec3(0), pb.vec3(1)), pb.vec3(TEXT_GAMMA));
    this.$l.linearText = pb.dot(this.linearRGB, pb.vec3(0.2126, 0.7152, 0.0722));
    this.$l.lightness = pb.pow(this.linearText, 1 / TEXT_GAMMA);
    this.$l.back = pb.sub(1, this.lightness);
    this.$l.linearBack = pb.pow(this.back, TEXT_GAMMA);
    this.$l.contrast = pb.mul(this.linearBack, TEXT_CONTRAST);
    this.$l.wanted = pb.add(this.coverage, pb.mul(pb.sub(1, this.coverage), this.contrast, this.coverage));
    this.$l.range = pb.sub(this.lightness, this.back);
    this.$if(pb.lessThan(pb.abs(this.range), 1 / 256), function () {
      this.$return(this.wanted);
    });
    this.$l.blended = pb.pow(pb.mix(this.linearBack, this.linearText, this.wanted), 1 / TEXT_GAMMA);
    this.$return(pb.clamp(pb.div(pb.sub(this.blended, this.back), this.range), 0, 1));
  });
  pb.main(function () {
    this.$l.offset = this.$inputs.vOffset.xy;
    this.$l.size = this.$inputs.vOffset.zw;
    this.$l.shape = this.$inputs.vShape;
    this.$l.borderWidth = this.$inputs.vParams.x;
    this.$l.kind = this.$inputs.vParams.y;
    this.$l.scale = this.$inputs.vParams.w;
    this.$l.uvSize = pb.sub(this.$inputs.vUVRect.zw, this.$inputs.vUVRect.xy);
    this.$l.local = pb.div(this.offset, this.size);
    this.$l.isNineSlice = pb.lessThan(pb.abs(pb.sub(this.kind, QuadKind.NineSlice)), 0.5);
    this.$l.isTile = pb.lessThan(pb.abs(pb.sub(this.kind, QuadKind.Tile)), 0.5);
    this.$l.isSweep = pb.lessThan(pb.abs(pb.sub(this.kind, QuadKind.Sweep)), 0.5);
    this.$l.texels = pb.max(pb.mul(pb.abs(this.uvSize), this.uiTextureInfo.xy), pb.vec2(1));
    this.$l.st = this.local;
    this.$if(this.isTile, function () {
      this.$l.tileSize = pb.mul(this.texels, this.scale);
      // The antialiased edge around the rectangle belongs to its last tile
      this.$l.margin = pb.mul(this.tileSize, 1e-3);
      this.st = pb.div(pb.clamp(this.offset, this.margin, pb.sub(this.size, this.margin)), this.tileSize);
    });
    this.$if(this.isNineSlice, function () {
      this.$l.wanted = pb.mul(this.shape, this.scale);
      // Borders that do not fit together shrink
      this.$l.shrink = pb.min(
        pb.vec2(1),
        pb.div(this.size, pb.max(pb.add(this.wanted.xy, this.wanted.zw), pb.vec2(1e-5)))
      );
      this.$l.begin = pb.mul(this.wanted.xy, this.shrink);
      this.$l.end = pb.mul(this.wanted.zw, this.shrink);
      this.$l.inside = pb.clamp(this.offset, pb.vec2(0), this.size);
      this.st = pb.vec2(
        this.uiSlice(
          this.inside.x,
          this.size.x,
          this.begin.x,
          this.end.x,
          pb.div(this.shape.x, this.texels.x),
          pb.div(this.shape.z, this.texels.x)
        ),
        this.uiSlice(
          this.inside.y,
          this.size.y,
          this.begin.y,
          this.end.y,
          pb.div(this.shape.y, this.texels.y),
          pb.div(this.shape.w, this.texels.y)
        )
      );
    });
    this.$l.uv = pb.add(this.$inputs.vUVRect.xy, pb.mul(this.st, this.uvSize));
    // Derivatives and implicit level sampling need uniform control flow, so they come before any branch
    this.$l.uvPerPixel = pb.fwidth(this.uv);
    this.$l.texelsPerPixel = pb.max(
      pb.length(pb.mul(pb.dpdx(this.uv), this.uiTextureInfo.xy)),
      pb.length(pb.mul(pb.dpdy(this.uv), this.uiTextureInfo.xy))
    );
    // Size of a texel of the level that is sampled
    this.$l.texelSize = pb.div(pb.vec2(pb.max(this.texelsPerPixel, 1)), this.uiTextureInfo.xy);
    this.$l.texel = pb.textureSample(
      this.uiTexture,
      this.uiClampToBounds(this.uv, this.$inputs.vUVBounds, this.texelSize)
    );
    this.$if(this.isTile, function () {
      this.uv = pb.add(this.$inputs.vUVRect.xy, pb.mul(pb.fract(this.st), this.uvSize));
      this.texel = pb.textureSampleLevel(
        this.uiTexture,
        this.uiClampToBounds(this.uv, this.$inputs.vUVBounds, this.texelSize),
        pb.log2(pb.max(this.texelsPerPixel, 1))
      );
    });
    this.texel.a = pb.mul(
      this.texel.a,
      this.uiBoundsCoverage(this.uv, this.$inputs.vUVRect, this.$inputs.vUVBounds, this.texelSize)
    );
    this.$l.dx = pb.dpdx(this.offset);
    this.$l.dy = pb.dpdy(this.offset);
    this.$l.fill = this.$inputs.vFill;
    this.$l.isGlyph = pb.lessThan(pb.abs(pb.sub(this.kind, QuadKind.Glyph)), 0.5);
    this.$l.isArc = pb.lessThan(pb.abs(pb.sub(this.kind, QuadKind.Arc)), 0.5);
    this.$if(pb.not(this.isGlyph), function () {
      this.fill = applyTexture(this, this.fill, this.texel, this.$inputs.vParams.z);
    });
    if (shader) {
      this.$l.position = this.$choice(this.isArc, pb.sub(this.offset, pb.mul(this.size, 0.5)), this.offset);
      this.fill = applyShader(this, shader, this.fill, this.local, this.position);
    }
    this.$l.inner = pb.float();
    this.$l.outer = pb.float();
    this.$if(this.isGlyph, function () {
      this.$l.unitRange = pb.div(pb.vec2(this.scale), this.uiTextureInfo.xy);
      this.$l.pixelRange = pb.max(
        pb.mul(0.5, pb.dot(this.unitRange, pb.div(pb.vec2(1), pb.max(this.uvPerPixel, pb.vec2(1e-7))))),
        1
      );
      this.$l.median = pb.max(
        pb.min(this.texel.r, this.texel.g),
        pb.min(pb.max(this.texel.r, this.texel.g), this.texel.b)
      );
      this.$l.pixelSize = pb.max(pb.mul(0.5, pb.add(pb.length(this.dx), pb.length(this.dy))), 1e-6);
      this.inner = pb.clamp(pb.add(pb.mul(this.pixelRange, pb.sub(this.median, 0.5)), 0.5), 0, 1);
      this.outer = this.inner;
      this.$if(pb.greaterThan(this.borderWidth, 0), function () {
        // The plain distance in alpha has round corners, without the spikes of the other channels
        this.$l.plain = pb.mul(this.pixelRange, pb.sub(this.texel.a, 0.5));
        // No wider than the field reaches, or the outline would fill the whole quad
        this.$l.widest = pb.max(pb.sub(pb.mul(this.pixelRange, 0.5), 0.5), 0);
        this.$l.wide = pb.min(pb.div(this.borderWidth, this.pixelSize), this.widest);
        this.$l.grown = pb.add(this.plain, this.wide, 0.5);
        this.outer = pb.max(this.inner, pb.clamp(this.grown, 0, 1));
      });
      this.$if(pb.lessThan(this.uiTarget.w, 0.5), function () {
        this.inner = this.uiTextCoverage(this.inner, this.fill.rgb);
        this.outer = this.uiTextCoverage(this.outer, this.$inputs.vBorder.rgb);
      });
    }).$else(function () {
      this.$l.edge = pb.float();
      this.$l.center = pb.sub(this.offset, pb.mul(this.size, 0.5));
      this.$if(this.isArc, function () {
        this.edge = this.uiArcDistance(this.center, this.shape);
      }).$else(function () {
        this.$l.radii = this.$choice(pb.or(this.isNineSlice, this.isSweep), pb.vec4(0), this.shape);
        this.edge = this.uiBoxDistance(this.center, pb.mul(this.size, 0.5), this.radii);
        this.$if(this.isSweep, function () {
          this.edge = pb.max(
            this.edge,
            this.uiSweepDistance(pb.sub(this.local, pb.vec2(0.5)), this.size, this.shape.x)
          );
        });
      });
      this.$l.pixelSize = pb.max(pb.mul(0.5, pb.add(pb.length(this.dx), pb.length(this.dy))), 1e-6);
      this.outer = pb.clamp(pb.sub(0.5, pb.div(this.edge, this.pixelSize)), 0, 1);
      this.inner = this.outer;
      this.$if(pb.greaterThan(this.borderWidth, 0), function () {
        this.inner = pb.clamp(pb.sub(0.5, pb.div(pb.add(this.edge, this.borderWidth), this.pixelSize)), 0, 1);
      });
    });
    this.$l.fillAlpha = pb.mul(this.fill.a, this.inner);
    this.$l.borderAlpha = pb.mul(this.$inputs.vBorder.a, pb.max(pb.sub(this.outer, this.inner), 0));
    writeOutput(
      this,
      pb.vec4(pb.mul(this.fill.rgb, this.fillAlpha), this.fillAlpha),
      pb.vec4(pb.mul(this.$inputs.vBorder.rgb, this.borderAlpha), this.borderAlpha)
    );
  });
}

function meshVertex(global: PBGlobalScope, pb: ProgramBuilder) {
  global.$inputs.pixel = pb.vec2().attrib('position');
  global.$inputs.uv = pb.vec2().attrib('texCoord0');
  global.$inputs.offset = pb.vec2().attrib('texCoord1');
  global.$inputs.fill = pb.vec4().attrib('diffuse');
  pb.main(function () {
    this.$builtins.position = toClipSpace(this, this.$inputs.pixel);
    this.$outputs.vUV = this.$inputs.uv;
    this.$outputs.vOffset = this.$inputs.offset;
    this.$outputs.vFill = this.$inputs.fill;
  });
}

function meshFragment(global: PBGlobalScope, pb: ProgramBuilder, shader: Nullable<UIShader>) {
  pb.main(function () {
    this.$l.texel = pb.textureSample(this.uiTexture, this.$inputs.vUV);
    // Triangles without a texture sample a white one
    this.$l.fill = applyTexture(this, this.$inputs.vFill, this.texel, this.uiTextureInfo.z);
    if (shader) {
      this.fill = applyShader(this, shader, this.fill, this.$inputs.vUV, this.$inputs.vOffset);
    }
    writeOutput(this, pb.vec4(pb.mul(this.fill.rgb, this.fill.a), this.fill.a), pb.vec4(0));
  });
}

/** Calls the code of a custom shader, in a function so that the names it uses are its own */
function applyShader(
  scope: PBInsideFunctionScope,
  shader: UIShader,
  color: PBShaderExp,
  uv: PBShaderExp,
  position: PBShaderExp
) {
  const pb = scope.$builder;
  pb.func('uiCustomColor', [pb.vec4('uiColor'), pb.vec2('uiUV'), pb.vec2('uiPosition')], function () {
    this.$return(
      shader.options.color(this, { color: this.uiColor, uv: this.uiUV, position: this.uiPosition })
    );
  });
  return pb.getGlobalScope().uiCustomColor(color, uv, position) as PBShaderExp;
}

/** Multiplies a color by a texel, as sRGB values */
function applyTexture(
  scope: PBInsideFunctionScope,
  color: PBShaderExp,
  texel: PBShaderExp,
  flag: PBShaderExp
) {
  const pb = scope.$builder;
  pb.func('uiApplyTexture', [pb.vec4('color'), pb.vec4('texel'), pb.float('flag')], function () {
    this.$if(pb.lessThan(this.flag, 0.5), function () {
      this.$return(this.color);
    });
    this.$l.rgb = this.texel.rgb;
    this.$if(pb.greaterThan(this.flag, 1.5), function () {
      this.rgb = linearToGamma(this, pb.clamp(this.rgb, pb.vec3(0), pb.vec3(1)));
    });
    this.$return(pb.mul(this.color, pb.vec4(this.rgb, this.texel.a)));
  });
  return pb.getGlobalScope().uiApplyTexture(color, texel, flag) as PBShaderExp;
}

/** Writes the sum of two colors that do not overlap, sRGB with alpha multiplied in */
function writeOutput(scope: PBInsideFunctionScope, fill: PBShaderExp, border: PBShaderExp) {
  const pb = scope.$builder;
  scope.$l.result = pb.add(fill, border);
  scope.$if(pb.greaterThan(scope.uiTarget.w, 0.5), function () {
    this.$l.straight = pb.div(this.result.rgb, pb.max(this.result.a, 1e-5));
    this.result = pb.vec4(pb.mul(gammaToLinear(this, this.straight), this.result.a), this.result.a);
  });
  scope.$outputs.outColor = scope.result;
}
