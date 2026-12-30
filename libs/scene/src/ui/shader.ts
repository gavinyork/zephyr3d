import type { Immutable, Nullable, Vector2, Vector3, Vector4 } from '@zephyr3d/base';
import { Disposable, DRef } from '@zephyr3d/base';
import type {
  BindGroup,
  GPUProgram,
  PBInsideFunctionScope,
  PBShaderExp,
  Texture2D,
  TextureSampler
} from '@zephyr3d/device';
import { getDevice } from '../app/api';
import { fetchSampler } from '../utility/misc';

/**
 * Types of the parameters of a {@link UIShader}.
 *
 * @public
 */
export type UIShaderUniformType = 'float' | 'vec2' | 'vec3' | 'vec4' | 'texture';

/**
 * What a {@link UIShader} knows about the pixel it colors.
 *
 * @public
 */
export type UIShaderInput = {
  /** vec4: the color the pixel has without the shader, sRGB, alpha not multiplied in */
  color: PBShaderExp;
  /** vec2: from 0 at the left and top to 1 at the right and bottom of the shape */
  uv: PBShaderExp;
  /** vec2: position in the element, in its units; for arcs, relative to the center */
  position: PBShaderExp;
};

/** @public */
export type UIShaderOptions = {
  /** Shown in graphics debuggers */
  name?: string;
  /** Parameters, available as members of the scope under the names given here */
  uniforms?: Record<string, UIShaderUniformType>;
  /**
   * Computes the color of a pixel.
   *
   * @param scope - Shader function scope; `scope.$builder` builds expressions
   * @param input - The pixel
   * @returns A vec4: sRGB color, alpha not multiplied in
   */
  color: (scope: PBInsideFunctionScope, input: UIShaderInput) => PBShaderExp;
};

/** @internal */
export type UIProgramKind = 'quad' | 'mesh';

type UIShaderPrograms = Partial<Record<UIProgramKind, Nullable<GPUProgram>>>;

/**
 * Colors the shapes an element draws with a program of its own.
 *
 * The shapes keep their outline: rounded corners, borders and antialiasing are applied to the color the
 * shader returns.
 *
 * @example
 * ```ts
 * const shader = new UIShader({
 *   uniforms: { progress: 'float' },
 *   color(scope, input) {
 *     const pb = scope.$builder;
 *     const lit = pb.step(input.uv.x, scope.progress);
 *     return pb.vec4(pb.mul(input.color.rgb, pb.mix(0.3, 1, lit)), input.color.a);
 *   }
 * });
 * shader.set('progress', 0.5);
 * element.shader = shader;
 * ```
 *
 * @public
 */
export class UIShader extends Disposable {
  private readonly _options: UIShaderOptions;
  /** Shared by the copies */
  private readonly _programs: UIShaderPrograms;
  private readonly _values: Map<string, number | Float32Array<ArrayBuffer>>;
  private readonly _textures: Map<string, { texture: DRef<Texture2D>; sampler: Nullable<TextureSampler> }>;
  private readonly _bindGroups: Partial<Record<UIProgramKind, BindGroup>>;
  private _version: number;
  private readonly _appliedVersions: Partial<Record<UIProgramKind, number>>;
  constructor(options: UIShaderOptions, shared?: UIShader) {
    super();
    this._options = options;
    this._programs = shared?._programs ?? {};
    this._values = new Map();
    this._textures = new Map();
    this._bindGroups = {};
    this._appliedVersions = {};
    this._version = 0;
  }
  /** @internal */
  get options(): Immutable<UIShaderOptions> {
    return this._options;
  }
  /** @internal */
  get programs() {
    return this._programs;
  }
  /** @internal */
  get hasUniforms() {
    return Object.keys(this._options.uniforms ?? {}).length > 0;
  }
  /** Sets a parameter. The change shows in the next frame. */
  set(name: string, value: number | Immutable<Vector2 | Vector3 | Vector4>) {
    if (this._options.uniforms?.[name] === undefined || this._options.uniforms[name] === 'texture') {
      throw new Error(`UIShader: no number or vector parameter '${name}'`);
    }
    this._values.set(name, typeof value === 'number' ? value : new Float32Array(value as ArrayLike<number>));
    this._version++;
    return this;
  }
  /** Sets a texture parameter */
  setTexture(name: string, texture: Texture2D, sampler?: Nullable<TextureSampler>) {
    if (this._options.uniforms?.[name] !== 'texture') {
      throw new Error(`UIShader: no texture parameter '${name}'`);
    }
    this._textures.get(name)?.texture.dispose();
    this._textures.set(name, { texture: new DRef(texture), sampler: sampler ?? null });
    this._version++;
    return this;
  }
  /** Makes a shader with the same code and parameters of its own; the program is compiled only once */
  clone() {
    const other = new UIShader(this._options, this);
    for (const [name, value] of this._values) {
      other._values.set(name, value);
    }
    for (const [name, { texture, sampler }] of this._textures) {
      other._textures.set(name, { texture: new DRef(texture.get()!), sampler });
    }
    return other;
  }
  /** @internal */
  getBindGroup(kind: UIProgramKind, program: GPUProgram): BindGroup {
    const bindGroup = (this._bindGroups[kind] ??= getDevice().createBindGroup(program.bindGroupLayouts[1]));
    if (this._appliedVersions[kind] !== this._version) {
      this._appliedVersions[kind] = this._version;
      for (const [name, value] of this._values) {
        bindGroup.setValue(name, value);
      }
      for (const [name, { texture, sampler }] of this._textures) {
        bindGroup.setTexture(name, texture.get()!, sampler ?? fetchSampler('clamp_linear'));
      }
    }
    return bindGroup;
  }
  protected onDispose() {
    super.onDispose();
    for (const { texture } of this._textures.values()) {
      texture.dispose();
    }
    this._textures.clear();
    this._bindGroups.quad?.dispose();
    this._bindGroups.mesh?.dispose();
  }
}
