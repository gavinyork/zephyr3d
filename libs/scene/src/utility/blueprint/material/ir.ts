import type {
  BaseTexture,
  PBInsideFunctionScope,
  PBScope,
  ProgramBuilder,
  TextureAddressMode,
  TextureFilterMode,
  TextureSampler
} from '@zephyr3d/device';
import { PBShaderExp } from '@zephyr3d/device';
import type { BaseGraphNode, BlueprintDAG, GraphNodeInput, IGraphNode } from '../node';
import {
  ConstantBooleanNode,
  ConstantBVec2Node,
  ConstantBVec3Node,
  ConstantBVec4Node,
  ConstantScalarNode,
  ConstantVec2Node,
  ConstantVec3Node,
  ConstantVec4Node
} from '../common/constants';
import type { GenericConstructor, DRef, Nullable } from '@zephyr3d/base';
import type { Vector4 } from '@zephyr3d/base';
import { ASSERT } from '@zephyr3d/base';
import {
  BaseTextureNode,
  ChannelSDFMaskNode,
  MorphBlurNode,
  PannerNode,
  TexturePropertyNode,
  TextureSampleNode
} from './texture';
import type { ComparisonMode } from '../common/math';
import {
  GenericMathNode,
  PerlinNoise2DNode,
  MakeVectorNode,
  SimplexNoise2DNode,
  TransformNode,
  Hash1Node,
  Hash2Node,
  Hash3Node,
  RotateAboutAxisNode,
  SwizzleNode,
  CompComparisonNode,
  AnyConditionNode,
  AllConditionNode,
  SelectionNode
} from '../common/math';
import {
  BillboardMatrixNode,
  InstanceIndexNode,
  InvProjMatrixNode,
  InvViewProjMatrixNode,
  ProjectionMatrixNode,
  ResolveVertexNormalNode,
  ResolveVertexPositionNode,
  ResolveVertexTangentNode,
  VertexIndexNode,
  VertexOutputNode,
  ViewMatrixNode,
  ViewProjMatrixNode
} from './inputs';
import {
  CameraNearFarNode,
  CameraPositionNode,
  CameraVectorNode,
  ElapsedTimeNode,
  PixelNormalNode,
  PixelWorldPositionNode,
  SkyEnvTextureNode,
  VertexBinormalNode,
  VertexColorNode,
  VertexNormalNode,
  VertexPositionNode,
  VertexTangentNode,
  VertexUVNode
} from './inputs';
import { ShaderHelper } from '../../../material/shader/helper';
import { FunctionCallNode, FunctionInputNode, FunctionOutputNode } from './func';
import {
  hash11,
  hash12,
  hash13,
  hash21,
  hash22,
  hash23,
  hash31,
  hash32,
  hash33,
  valueNoise
} from '../../../shaders/noise';
import { VertexBlockNode } from './pbr';

/**
 * Set while {@link MaterialBlueprintIR.createPrevFrame} generates code.
 *
 * The inputs that change from one frame to the next - elapsed time, the world matrix and the
 * skinned vertex position - then read their previous-frame values, so a vertex graph gives
 * where its displaced vertex was a frame earlier, for the motion vector. Camera inputs keep
 * their current values: the shader has no previous camera.
 */
let generatingPrevFrame = false;

/** Elapsed time in seconds, as of the frame being generated */
function graphElapsedTime(scope: PBInsideFunctionScope): PBShaderExp {
  const time = ShaderHelper.getElapsedTime(scope);
  return generatingPrevFrame ? scope.$builder.sub(time, ShaderHelper.getElapsedTimeFrame(scope)) : time;
}

/** Skinned vertex position in object space, as of the frame being generated */
function graphObjectPosition(scope: PBInsideFunctionScope): PBShaderExp {
  return generatingPrevFrame
    ? ShaderHelper.resolvePrevVertexPosition(scope)
    : ShaderHelper.resolveVertexPosition(scope);
}

/** Skinned vertex position in world space as of the previous frame */
function prevGraphWorldPosition(scope: PBInsideFunctionScope): PBShaderExp {
  const pb = scope.$builder;
  return pb.mul(
    ShaderHelper.getPrevWorldMatrix(scope),
    pb.vec4(ShaderHelper.resolvePrevVertexPosition(scope), 1)
  ).xyz;
}

/**
 * Whether the value of a node changes from frame to frame through one of the inputs
 * {@link MaterialBlueprintIR.createPrevFrame} replaces
 */
function nodeVariesPerFrame(node: IGraphNode, visited: Set<IGraphNode>): boolean {
  if (visited.has(node)) {
    return false;
  }
  visited.add(node);
  if (
    node instanceof ElapsedTimeNode ||
    node instanceof VertexPositionNode ||
    node instanceof PixelWorldPositionNode ||
    node instanceof ResolveVertexPositionNode ||
    (node instanceof PannerNode && !node.inputs[1].inputNode) ||
    (node instanceof FunctionCallNode && node.IR.variesPerFrame())
  ) {
    return true;
  }
  return node.inputs.some((input) => !!input.inputNode && nodeVariesPerFrame(input.inputNode, visited));
}

/**
 * Represents a uniform scalar or vector value in the intermediate representation
 *
 * @remarks
 * Used to track uniform values that need to be passed to the shader at runtime.
 * The value can be either a single number or a Float32Array for vector types.
 *
 * @public
 */
export interface IRUniformValue {
  name: string;
  type: string;
  value: number[];
  minValue?: number;
  maxValue?: number;
}

/**
 * Represents a uniform scalar or vector value in the blueprint intermediate representation
 *
 * @public
 */
export interface BluePrintUniformValue extends IRUniformValue {
  inVertexShader: boolean;
  inFragmentShader: boolean;
  finalValue?: Nullable<number | Float32Array<ArrayBuffer>>;
}

/**
 * Represents a uniform texture and its sampler in the intermediate representation
 *
 * @remarks
 * Used to track texture uniforms that need to be bound to the shader at runtime.
 * Includes both the texture reference and sampler configuration.
 *
 * @public
 */
export interface IRUniformTexture {
  name: string;
  type: string;
  texture: string;
  exposed: boolean;
  sRGB: boolean;
  wrapS: string;
  wrapT: string;
  minFilter: string;
  magFilter: string;
  mipFilter: string;
}

/**
 * Represents a uniform texture and its sampler in the blueprint intermediate representation
 *
 * @public
 */
export interface BluePrintUniformTexture extends IRUniformTexture {
  inVertexShader: boolean;
  inFragmentShader: boolean;
  finalTexture?: Nullable<DRef<BaseTexture>>;
  finalSampler?: TextureSampler;
  params?: Nullable<Vector4>;
}

/**
 * Editor state of a blueprint
 *
 * @public
 */
export interface BluePrintEditorState {
  nodes: {
    id: number;
    locked: boolean;
    node: Record<string, unknown>;
    title: string;
  }[];
  links: { startNodeId: number; startSlotId: number; endNodeId: number; endSlotId: number }[];
}

/**
 * Abstract base class for intermediate representation expressions
 *
 * @remarks
 * Represents a node in the IR tree that can be compiled to shader code.
 * Uses reference counting to determine if intermediate variables are needed.
 * Each expression can be referenced multiple times in the final shader code.
 *
 * The IR expression tree is built during compilation and then translated
 * to actual shader code via the `create()` method.
 *
 * @public
 */
abstract class IRExpression {
  /** Reference count for this expression (number of times it's used) */
  protected _ref: number;
  /** Cached output expressions for each output slot */
  protected _outputs: IRExpression[];
  /**
   * Creates a new IR expression
   *
   * @remarks
   * Initializes reference count to 0 and empty outputs array.
   */
  constructor() {
    this._ref = 0;
    this._outputs = [];
  }
  /**
   * Generates shader code for this expression
   *
   * @param pb - The program builder used to generate shader code
   * @returns The generated shader expression or numeric value
   *
   * @remarks
   * This is the core method that translates the IR to actual shader code.
   * Must be implemented by all concrete expression types.
   */
  abstract create(pb: ProgramBuilder): number | boolean | PBShaderExp;
  /** Gets the array of output expressions */
  get outputs() {
    return this._outputs;
  }
  /**
   * Increments the reference count
   *
   * @returns This expression for method chaining
   *
   * @remarks
   * Called when this expression is referenced by another expression.
   * Reference count is used to determine if a temporary variable is needed.
   */
  addRef() {
    this._ref++;
    return this;
  }
  /**
   * Generates a unique temporary variable name
   *
   * @param scope - The shader scope to check for name conflicts
   * @returns A unique temporary variable name (e.g., 'tmp0', 'tmp1')
   *
   * @remarks
   * Ensures the generated name doesn't conflict with existing variables in the scope.
   */
  getTmpName(scope: PBScope) {
    let tmp = 0;
    for (;;) {
      const name = `tmp${tmp++}`;
      if (!scope[name]) {
        return name;
      }
    }
  }
  /**
   * Converts this expression to a uniform value if applicable
   *
   * @param _node - The graph node associated with this expression
   * @returns The uniform value descriptor, or null if not a uniform
   *
   * @remarks
   * Only constant expressions can be converted to uniforms.
   * Returns null by default; overridden by constant expression types.
   */
  asUniformValue(_node: IGraphNode): Nullable<IRUniformValue> {
    return null;
  }
  /**
   * Converts this expression to a uniform texture if applicable
   *
   * @param _node - The graph node associated with this expression
   * @returns The uniform texture descriptor, or null if not a texture uniform
   *
   * @remarks
   * Only texture constant expressions can be converted to texture uniforms.
   * Returns null by default; overridden by texture constant expression types.
   */
  asUniformTexture(_node: IGraphNode): Nullable<IRUniformTexture> {
    return null;
  }
  /**
   * Reset state for creation
   */
  reset() {}
}

/**
 * IR expression for a constant scalar (float) value
 *
 * @public
 */
class IRConstantf extends IRExpression {
  /** The constant float value */
  readonly value: number;
  /** The uniform parameter name, or empty string for literals */
  readonly name: string;
  /** Optional lower bound for editor-facing scalar parameters */
  readonly minValue?: number;
  /** Optional upper bound for editor-facing scalar parameters */
  readonly maxValue?: number;
  /**
   * Creates a constant float expression
   *
   * @param value - The float value
   * @param paramName - The uniform parameter name, or empty string for literals
   */
  constructor(value: number, paramName: string, minValue?: number, maxValue?: number) {
    super();
    this.value = value;
    this.name = paramName;
    this.minValue = minValue;
    this.maxValue = maxValue;
  }
  /**
   * Generates shader code for this constant
   *
   * @param pb - The program builder
   * @returns A uniform reference or literal number
   *
   * @remarks
   * If a parameter name exists, creates a uniform in the global scope.
   * Otherwise, returns the literal value.
   */
  create(pb: ProgramBuilder) {
    if (this.name) {
      if (!pb.getGlobalScope()[this.name]) {
        pb.getGlobalScope()[this.name] = pb.float().uniform(2);
      }
      return pb.getGlobalScope()[this.name];
    }
    return this.value;
  }
  /**
   * Converts to a uniform value descriptor
   *
   * @param node - The graph node
   * @returns Uniform value descriptor if this is a uniform parameter, null otherwise
   */
  asUniformValue() {
    return this.name
      ? {
          name: this.name,
          value: [this.value],
          type: 'float',
          ...(this.minValue !== undefined ? { minValue: this.minValue } : {}),
          ...(this.maxValue !== undefined ? { maxValue: this.maxValue } : {})
        }
      : null;
  }
}

/**
 * IR expression for a constant scalar (boolean) value
 *
 * @public
 */
class IRConstantb extends IRExpression {
  /** The constant boolean value */
  readonly value: boolean;
  /**
   * Creates a constant boolean expression
   *
   * @param value - The boolean value
   */
  constructor(value: boolean) {
    super();
    this.value = value;
  }
  /**
   * Generates shader code for this constant
   *
   * @returns The literal boolean value
   *
   */
  create() {
    return this.value;
  }
}

/**
 * IR expression for a constant vector value
 *
 * @public
 */
class IRConstantfv extends IRExpression {
  /** The constant vector value as an array of floats */
  readonly value: number[];
  /** The uniform parameter name, or empty string for literals */
  readonly name: string;
  /** vector type */
  readonly type: string;

  /**
   * Creates a constant vector expression
   *
   * @param value - The vector value as an array (length 2-4)
   * @param paramName - The uniform parameter name, or empty string for literals
   */
  constructor(value: number[], paramName: string, type: string) {
    super();
    this.value = value;
    this.name = paramName;
    this.type = type;
  }
  /**
   * Generates shader code for this constant vector
   *
   * @param pb - The program builder
   * @returns A uniform reference or vector constructor expression
   *
   * @remarks
   * If a parameter name exists, creates a uniform in the global scope.
   * The vector size is determined by the array length (vec2/vec3/vec4).
   */
  create(pb: ProgramBuilder) {
    if (this.name) {
      if (!pb.getGlobalScope()[this.name]) {
        // @ts-ignore
        pb.getGlobalScope()[this.name] = pb[`vec${this.value.length}`]().uniform(2);
      }
      return pb.getGlobalScope()[this.name] as PBShaderExp;
    }
    return (
      // @ts-ignore
      (Array.isArray(this.value) ? pb[`vec${this.value.length}`](...this.value) : this.value) as PBShaderExp
    );
  }
  /**
   * Converts to a uniform value descriptor
   *
   * @param node - The graph node
   * @returns Uniform value descriptor if this is a uniform parameter, null otherwise
   */
  asUniformValue() {
    return this.name
      ? {
          name: this.name,
          type: this.type,
          value: this.value
        }
      : null;
  }
}

/**
 * IR expression for a constant boolean vector value
 *
 * @public
 */
class IRConstantbv extends IRExpression {
  /** The constant vector value as an array of booleans */
  readonly value: boolean[];

  /**
   * Creates a constant boolean vector expression
   *
   * @param value - The vector value as an array (length 2-4)
   */
  constructor(value: boolean[]) {
    super();
    this.value = value;
  }
  /**
   * Generates shader code for this constant vector
   *
   * @param pb - The program builder
   *
   * @returns A boolean vector constructor expression
   */
  create(pb: ProgramBuilder) {
    // @ts-ignore
    return pb[`bvec${this.value.length}`](...this.value) as PBShaderExp;
  }
}

/**
 * IR expression for shader input variables
 *
 * @remarks
 * Represents variables that are passed into the shader from the vertex stage
 * or defined in the current scope. Examples include vertex attributes,
 * varyings, and built-in variables.
 *
 * @example
 * ```typescript
 * // Reference to vertex color
 * const vertexColor = new IRInput('zVertexColor');
 *
 * // Reference via function
 * const worldPos = new IRInput((scope) => scope.zWorldPos);
 * ```
 *
 * @public
 */
class IRInput extends IRExpression {
  /** The variable name or a function that retrieves the variable from scope */
  readonly func: string | ((scope: PBInsideFunctionScope) => PBShaderExp);
  /**
   * Creates an input variable expression
   *
   * @param func - Variable name string or function to retrieve the variable
   */
  constructor(func: string | ((scope: PBInsideFunctionScope) => PBShaderExp)) {
    super();
    this.func = func;
  }
  /**
   * Generates shader code for this input variable
   *
   * @param pb - The program builder
   * @returns The shader expression referencing the input variable
   */
  create(pb: ProgramBuilder) {
    return (
      typeof this.func === 'string' ? pb.getCurrentScope()[this.func] : this.func(pb.getCurrentScope())
    ) as PBShaderExp;
  }
}

/**
 * IR expression for function calls and operations
 *
 * @remarks
 * Represents built-in shader functions (add, mul, sin, etc.) or vector constructors.
 * Uses reference counting to determine if result should be stored in a temporary variable.
 *
 * @example
 * ```typescript
 * // Addition: a + b
 * const add = new IRFunc([exprA, exprB], 'add');
 *
 * // Vector constructor: vec3(x, y, z)
 * const vec = new IRFunc([x, y, z], 'vec3');
 * ```
 *
 * @public
 */
class IRFunc extends IRExpression {
  /** Array of parameters (can be expressions or literal numbers) */
  readonly params: (number | IRExpression)[];
  /** The function name (e.g., 'add', 'mul', 'sin', 'vec3') */
  readonly func:
    | string
    | ((pb: ProgramBuilder, ...params: (number | boolean | PBShaderExp)[]) => PBShaderExp);
  /** Cached temporary variable name if expression is referenced multiple times */
  private tmpName: string;
  /**
   * Creates a function call expression
   *
   * @param params - Array of parameters for the function
   * @param func - The function name or function implementation
   *
   * @remarks
   * Increments reference count for all expression parameters.
   */
  constructor(
    params: (number | IRExpression)[],
    func: string | ((pb: ProgramBuilder, ...params: (number | boolean | PBShaderExp)[]) => PBShaderExp)
  ) {
    super();
    this.params = params.map((param) => (param instanceof IRExpression ? param.addRef() : param));
    this.func = func;
    this.tmpName = '';
  }
  /** Reset for next creation */
  reset() {
    this.tmpName = '';
  }
  /**
   * Generates shader code for this function call
   *
   * @param pb - The program builder
   * @returns The shader expression for the function result
   *
   * @remarks
   * If referenced multiple times (_ref > 1), stores result in a temporary variable.
   * Otherwise, generates the function call inline.
   */
  create(pb: ProgramBuilder) {
    if (this.tmpName) {
      const exp = pb.getCurrentScope()[this.tmpName] as PBShaderExp;
      if (exp) {
        return exp;
      }
      // Scope changed, recompute in current scope
      this.tmpName = '';
    }
    const params = this.params.map((param) => (param instanceof IRExpression ? param.create(pb) : param));
    // @ts-ignore
    const exp = typeof this.func === 'string' ? pb[this.func](...params) : this.func(pb, ...params);
    if (this._ref === 1) {
      return exp as PBShaderExp;
    } else {
      this.tmpName = this.getTmpName(pb.getCurrentScope());
      pb.getCurrentScope()[this.tmpName] = exp;
      return pb.getCurrentScope()[this.tmpName] as PBShaderExp;
    }
  }
}

/**
 * IR expression for function output values
 *
 * @remarks
 * Represents the output of a material function (subgraph).
 * Handles caching of output values when referenced multiple times.
 *
 * @example
 * ```typescript
 * // Function returns a processed color value
 * const output = new IRFunctionOutput(colorExpression);
 * ```
 *
 * @public
 */
class IRFunctionOutput extends IRExpression {
  /** Cached temporary variable name for the output */
  private tmpName: string;
  /** The input expression to output */
  private readonly input: IRExpression | number;
  /**
   * Creates a function output expression
   *
   * @param input - The expression or value to output
   */
  constructor(input: IRExpression | number) {
    super();
    this.input = input;
    this.tmpName = '';
  }
  /** Reset for next creation */
  reset() {
    this.tmpName = '';
  }
  /**
   * Generates shader code for this function output
   *
   * @param pb - The program builder
   * @returns The shader expression or value
   *
   * @remarks
   * If referenced multiple times, stores result in a temporary variable.
   */
  create(pb: ProgramBuilder): PBShaderExp | number | boolean {
    if (this.tmpName) {
      return pb.getCurrentScope()[this.tmpName];
    }
    const exp = this.input instanceof IRExpression ? this.input.create(pb) : this.input;
    if (this._ref === 1) {
      return exp;
    } else {
      this.tmpName = this.getTmpName(pb.getCurrentScope());
      pb.getCurrentScope()[this.tmpName] = exp;
      return pb.getCurrentScope()[this.tmpName];
    }
  }
}

/**
 * IR expression for calling user-defined material functions
 *
 * @remarks
 * Represents a call to a material function (subgraph) with parameters.
 * Generates both the function definition and the call site.
 * Uses a struct return type to return multiple outputs from the function.
 *
 * @example
 * ```typescript
 * // Call to a custom "calculateLighting" function
 * const call = new IRCallFunc(functionNode, [normalExpr, lightDirExpr]);
 * ```
 *
 * @public
 */
class IRCallFunc extends IRExpression {
  /** The function call node from the graph */
  readonly node: FunctionCallNode;
  /** Array of argument expressions */
  readonly args: IRExpression[];
  /** Cached temporary variable name if result is referenced multiple times */
  tmpName: string;
  private readonly textureArgSamplerNames: Map<string, string>;
  /**
   * Creates a function call expression
   *
   * @param node - The function call node
   * @param args - Array of argument expressions
   */
  constructor(node: FunctionCallNode, args: IRExpression[]) {
    super();
    this.node = node;
    this.args = args;
    this.tmpName = '';
    this.textureArgSamplerNames = new Map();
  }
  /** Reset for next creation */
  reset() {
    this.tmpName = '';
    this.textureArgSamplerNames.clear();
  }
  private getTextureSamplerVarName(argName: string) {
    let name = this.textureArgSamplerNames.get(argName);
    if (!name) {
      name = `${argName}__sampler`;
      this.textureArgSamplerNames.set(argName, name);
    }
    return name;
  }
  private buildTextureFunctionParams(pb: ProgramBuilder) {
    const params: PBShaderExp[] = [];
    for (const arg of this.node.args) {
      // @ts-ignore
      params.push(pb[arg.type](arg.name));
      if (arg.type === 'tex2D' && pb.getDevice().type === 'webgpu') {
        params.push(pb.sampler(this.getTextureSamplerVarName(arg.name)));
      }
    }
    return params;
  }
  private buildTextureFunctionCallArgs(pb: ProgramBuilder) {
    const args: (number | boolean | PBShaderExp)[] = [];
    for (let i = 0; i < this.node.args.length; i++) {
      const argDef = this.node.args[i];
      const argExp = this.args[i].create(pb);
      args.push(argExp);
      if (argDef.type === 'tex2D' && pb.getDevice().type === 'webgpu') {
        if (!(argExp instanceof PBShaderExp)) {
          throw new Error(`Material function '${this.node.name}' expects texture argument '${argDef.name}'`);
        }
        let sampler = (pb as any).getDefaultSampler(argExp, false) as PBShaderExp | null;
        if (!sampler && argExp.$str) {
          sampler = (pb.getCurrentScope() as PBInsideFunctionScope)[
            this.getTextureSamplerVarName(argExp.$str)
          ] as PBShaderExp;
        }
        if (!sampler) {
          throw new Error(
            `Material function '${this.node.name}' cannot resolve sampler for texture argument '${argDef.name}'`
          );
        }
        args.push(sampler);
      }
    }
    return args;
  }
  private isSingleTextureOutput() {
    return this.node.outs.length === 1 && this.node.outs[0].type === 'tex2D';
  }
  private hasTextureOutput() {
    return this.node.outs.some((output) => output.type === 'tex2D');
  }
  /**
   * Generates shader code for the function definition and call
   *
   * @param pb - The program builder
   * @returns The shader expression for the function result
   *
   * @remarks
   * First generates the function definition (if not already defined),
   * then generates the function call with the provided arguments.
   * The function returns a struct containing all output values.
   */
  create(pb: ProgramBuilder): PBShaderExp {
    if (this.tmpName) {
      return pb.getCurrentScope()[this.tmpName];
    }
    if (this.hasTextureOutput() && !this.isSingleTextureOutput()) {
      throw new Error(
        `Material function '${this.node.name}' only supports tex2D as a single standalone output`
      );
    }
    const that = this;
    const ir = this.node.IR;
    // Functions are defined once per name, so a body that reads the previous frame needs its own
    const funcName =
      generatingPrevFrame && ir.variesPerFrame() ? `${this.node.name}_prevFrame` : this.node.name;
    const params = this.buildTextureFunctionParams(pb);
    pb.func(funcName, params, function () {
      const outputs = ir.create(pb)!;
      const orderedOutputs = that.node.outs.map((output) => {
        const index = ir.DAG.roots.indexOf(output.index);
        if (index < 0 || !outputs[index]) {
          throw new Error(`Material function '${that.node.name}' cannot resolve output '${output.name}'`);
        }
        return outputs[index];
      });
      if (that.isSingleTextureOutput()) {
        this.$return(orderedOutputs[0].exp);
      } else {
        const rettype = pb.defineStruct(
          that.node.outputs.map((output, index) => {
            // @ts-ignore
            return pb[that.node.outs[index].type](output.swizzle);
          })
        );
        this.$return(
          rettype(
            ...orderedOutputs.map((output) => {
              return output.exp;
            })
          )
        );
      }
    });
    const args = this.buildTextureFunctionCallArgs(pb);
    const exp = pb.getGlobalScope()[funcName](...args);
    if (this._ref === 1) {
      return exp;
    } else {
      this.tmpName = this.getTmpName(pb.getCurrentScope());
      pb.getCurrentScope()[this.tmpName] = exp;
      return pb.getCurrentScope()[this.tmpName];
    }
  }
}

class IRSelection extends IRExpression {
  readonly a: IRExpression;
  readonly b: IRExpression;
  readonly cond: IRExpression;
  tmpName: string;
  constructor(a: IRExpression, b: IRExpression, cond: IRExpression) {
    super();
    this.a = a.addRef();
    this.b = b.addRef();
    this.cond = cond.addRef();
    this.tmpName = '';
  }
  reset() {
    this.tmpName = '';
  }
  create(pb: ProgramBuilder): PBShaderExp {
    if (this.tmpName) {
      return pb.getCurrentScope()[this.tmpName];
    }
    const a = this.a.create(pb) as number | PBShaderExp;
    const b = this.b.create(pb) as number | PBShaderExp;
    const c = this.cond.create(pb);
    const exp = pb.select(a, b, typeof c === 'number' ? c !== 0 : c);
    if (this._ref === 1) {
      return exp;
    } else {
      this.tmpName = this.getTmpName(pb.getCurrentScope());
      pb.getCurrentScope()[this.tmpName] = exp;
      return pb.getCurrentScope()[this.tmpName];
    }
  }
}

class IRAny extends IRExpression {
  readonly src: IRExpression;
  tmpName: string;
  constructor(src: IRExpression) {
    super();
    this.src = src.addRef();
    this.tmpName = '';
  }
  reset() {
    this.tmpName = '';
  }
  create(pb: ProgramBuilder): PBShaderExp {
    if (this.tmpName) {
      return pb.getCurrentScope()[this.tmpName];
    }
    const src = this.src.create(pb) as PBShaderExp;
    const exp = pb.any(src);
    if (this._ref === 1) {
      return exp;
    } else {
      this.tmpName = this.getTmpName(pb.getCurrentScope());
      pb.getCurrentScope()[this.tmpName] = exp;
      return pb.getCurrentScope()[this.tmpName];
    }
  }
}

class IRAll extends IRExpression {
  readonly src: IRExpression;
  tmpName: string;
  constructor(src: IRExpression) {
    super();
    this.src = src.addRef();
    this.tmpName = '';
  }
  reset() {
    this.tmpName = '';
  }
  create(pb: ProgramBuilder): PBShaderExp {
    if (this.tmpName) {
      return pb.getCurrentScope()[this.tmpName];
    }
    const src = this.src.create(pb) as PBShaderExp;
    const exp = pb.all(src);
    if (this._ref === 1) {
      return exp;
    } else {
      this.tmpName = this.getTmpName(pb.getCurrentScope());
      pb.getCurrentScope()[this.tmpName] = exp;
      return pb.getCurrentScope()[this.tmpName];
    }
  }
}

class IRComparison extends IRExpression {
  readonly a: IRExpression;
  readonly b: IRExpression;
  readonly mode: ComparisonMode;
  tmpName: string;
  constructor(a: IRExpression, b: IRExpression, mode: ComparisonMode) {
    super();
    this.a = a.addRef();
    this.b = b.addRef();
    this.mode = mode;
    this.tmpName = '';
  }
  /** Reset for next creation */
  reset() {
    this.tmpName = '';
  }
  create(pb: ProgramBuilder): PBShaderExp {
    if (this.tmpName) {
      return pb.getCurrentScope()[this.tmpName];
    }
    const a = this.a.create(pb) as PBShaderExp;
    const b = this.b.create(pb) as PBShaderExp;
    let exp: PBShaderExp;
    switch (this.mode) {
      case 'eq':
        exp = pb.compEqual(a, b);
        break;
      case 'ne':
        exp = pb.compNotEqual(a, b);
        break;
      case 'lt':
        exp = pb.lessThan(a, b);
        break;
      case 'le':
        exp = pb.lessThanEqual(a, b);
        break;
      case 'gt':
        exp = pb.greaterThan(a, b);
        break;
      case 'ge':
        exp = pb.greaterThanEqual(a, b);
        break;
      default:
        throw new Error(`Invalid comparison mode: ${this.mode}`);
    }
    if (this._ref === 1) {
      return exp;
    } else {
      this.tmpName = this.getTmpName(pb.getCurrentScope());
      pb.getCurrentScope()[this.tmpName] = exp;
      return pb.getCurrentScope()[this.tmpName];
    }
  }
}

/**
 * IR expression for vector component swizzling
 *
 * @remarks
 * Extracts specific components from a vector using swizzle notation.
 * For scalar sources, constructs a vector with replicated values.
 *
 * @example
 * ```typescript
 * // Extract xyz from vec4
 * const xyz = new IRSwizzle(vec4Expr, 'xyz');
 *
 * // Extract single component
 * const x = new IRSwizzle(vec3Expr, 'x');
 *
 * // Swizzle and reorder
 * const bgr = new IRSwizzle(rgbExpr, 'bgr');
 * ```
 *
 * @public
 */
class IRSwizzle extends IRExpression {
  /** The source expression to swizzle */
  readonly src: IRExpression;
  /** The swizzle pattern (e.g., 'xyz', 'rgb', 'x', 'yzw') */
  readonly hash: string;
  /**
   * Creates a swizzle expression
   *
   * @param src - The source vector expression
   * @param hash - The swizzle pattern using xyzw or rgba notation
   */
  constructor(src: IRExpression, hash: string) {
    super();
    this.src = src.addRef();
    this.hash = hash;
  }
  /**
   * Generates shader code for the swizzle operation
   *
   * @param pb - The program builder
   * @returns The swizzled shader expression
   *
   * @remarks
   * If source is a scalar number, creates a vector with that value repeated.
   * Otherwise, applies the swizzle notation to the source expression.
   */
  create(pb: ProgramBuilder): number | PBShaderExp {
    const src = this.src.create(pb);
    // @ts-ignore
    return typeof src === 'number' ? pb[`vec${this.hash.length}`](src) : src[this.hash];
  }
}

/**
 * IR expression for type casting with padding
 *
 * @remarks
 * Converts a value to a different vector type by padding with zeros.
 * Used when a smaller vector needs to be converted to a larger one.
 *
 * @example
 * ```typescript
 * // Cast float to vec3: vec3(value, 0, 0)
 * const vec3 = new IRCast(floatExpr, 'vec3', 2);
 *
 * // Cast vec2 to vec4: vec4(value.xy, 0, 0)
 * const vec4 = new IRCast(vec2Expr, 'vec4', 2);
 * ```
 *
 * @public
 */
class IRCast extends IRExpression {
  /** The source expression to cast */
  readonly src: IRExpression;
  /** The values to be filled */
  readonly fill: Nullable<number[]>;
  /** The target type name (e.g., 'vec2', 'vec3', 'vec4') */
  readonly type: string;
  /** Number of zero components to append */
  readonly cast: number;
  /**
   * Creates a type cast expression
   *
   * @param src - The source expression
   * @param type - The target type name
   * @param cast - Number of zero components to append
   */
  constructor(src: IRExpression, type: string, cast: number, fill?: number[]) {
    super();
    this.src = src.addRef();
    this.cast = cast;
    this.fill = fill?.slice() ?? null;
    this.type = type;
  }
  /**
   * Generates shader code for the type cast
   *
   * @param pb - The program builder
   * @returns The casted shader expression
   *
   * @remarks
   * Creates a vector constructor with the source value followed by zeros.
   * Example: vec4(src, 0, 0) for casting vec2 to vec4.
   */
  create(pb: ProgramBuilder): PBShaderExp {
    // @ts-ignore
    return pb[this.type](this.src.create(pb), ...(this.fill ?? Array.from({ length: this.cast }).fill(0)));
  }
}

/**
 * IR expression for texture sampling
 *
 * @remarks
 * Represents a texture lookup operation with optional normal map decoding.
 * Handles both color and normal map sampling with appropriate transformations.
 * Uses reference counting to cache the sampled result if used multiple times.
 *
 * @example
 * ```typescript
 * // Sample color texture
 * const color = new IRSampleTexture(texExpr, uvExpr, 'Color');
 *
 * // Sample normal map (automatically decodes from [0,1] to [-1,1])
 * const normal = new IRSampleTexture(texExpr, uvExpr, 'Normal');
 * ```
 *
 * @public
 */
class IRSampleTexture extends IRExpression {
  /** The texture expression */
  readonly tex: IRExpression;
  /** The texture coordinate expression */
  readonly coord: IRExpression;
  /** The sampler type determining how to interpret the sampled value */
  readonly samplerType: 'Color' | 'Normal';
  /** Cached temporary variable name if result is referenced multiple times */
  tmpName: string;
  /**
   * Creates a texture sample expression
   *
   * @param tex - The texture to sample from
   * @param coord - The texture coordinates
   * @param samplerType - How to interpret the sampled value ('Color' or 'Normal')
   */
  constructor(tex: IRExpression, coord: IRExpression, samplerType: 'Color' | 'Normal') {
    super();
    this.tex = tex.addRef();
    this.coord = coord.addRef();
    this.samplerType = samplerType;
    this.tmpName = '';
  }
  /** Reset for next creation */
  reset() {
    this.tmpName = '';
  }
  /**
   * Generates shader code for the texture sample operation
   *
   * @param pb - The program builder
   * @returns The sampled color value
   *
   * @remarks
   * For normal maps, applies the transformation: normal * 2 - 1 to convert
   * from [0,1] texture space to [-1,1] tangent space.
   * Caches result in a temporary variable if referenced multiple times.
   *
   * @throws Error if texture coordinate is not a valid expression or array
   */
  create(pb: ProgramBuilder): PBShaderExp {
    if (this.tmpName) {
      return pb.getCurrentScope()[this.tmpName];
    }
    const tex = this.tex.create(pb);
    const coord = this.coord.create(pb);
    let coordExp: PBShaderExp;
    let texExp: PBShaderExp;
    if (tex instanceof PBShaderExp) {
      texExp = tex;
    } else {
      throw new Error('Invalid texture expression');
    }
    if (coord instanceof PBShaderExp) {
      coordExp = coord;
    } else if (Array.isArray(coord)) {
      // @ts-ignore
      coordExp = pb[`vec${coord.length}`](...coord);
    } else {
      throw new Error('Invalid texture coordinate');
    }
    let exp: PBShaderExp;
    const scope = pb.getCurrentScope() as PBInsideFunctionScope;
    // Material textures take the mip bias of a reduced render resolution, see
    // ShaderHelper.getTextureMipBias
    if (pb.getDevice().type === 'webgpu') {
      let sampler = (pb as any).getDefaultSampler(texExp, false) as PBShaderExp | null;
      if (!sampler && texExp.$str) {
        sampler = scope[`${texExp.$str}__sampler`] as PBShaderExp;
      }
      exp = ShaderHelper.sampleMaterialTexture(scope, texExp, coordExp, sampler ?? null);
    } else {
      exp = ShaderHelper.sampleMaterialTexture(scope, texExp, coordExp);
    }
    if (this.samplerType === 'Normal') {
      exp = pb.sub(pb.mul(exp, pb.vec4(2, 2, 2, 1)), pb.vec4(1, 1, 1, 0));
    }
    if (this._ref === 1) {
      return exp;
    } else {
      this.tmpName = this.getTmpName(pb.getCurrentScope());
      pb.getCurrentScope()[this.tmpName] = exp;
      return pb.getCurrentScope()[this.tmpName];
    }
  }
}

class IRMorphBlur extends IRExpression {
  readonly tex: IRExpression;
  readonly coord: IRExpression;
  readonly morphRadius: IRExpression | number;
  readonly blurRadius: IRExpression | number;
  readonly channelMask: IRExpression | number[];
  tmpName: string;
  constructor(
    tex: IRExpression,
    coord: IRExpression,
    morphRadius: IRExpression | number,
    blurRadius: IRExpression | number,
    channelMask: IRExpression | number[]
  ) {
    super();
    this.tex = tex.addRef();
    this.coord = coord.addRef();
    this.morphRadius = morphRadius instanceof IRExpression ? morphRadius.addRef() : morphRadius;
    this.blurRadius = blurRadius instanceof IRExpression ? blurRadius.addRef() : blurRadius;
    this.channelMask =
      channelMask instanceof IRExpression ? channelMask.addRef() : (channelMask.slice() as number[]);
    this.tmpName = '';
  }
  reset() {
    this.tmpName = '';
  }
  create(pb: ProgramBuilder): PBShaderExp {
    if (this.tmpName) {
      return pb.getCurrentScope()[this.tmpName];
    }
    const texExp = this.tex.create(pb);
    const coordExp = this.coord.create(pb);
    const morphExp =
      this.morphRadius instanceof IRExpression ? this.morphRadius.create(pb) : this.morphRadius;
    const blurExp = this.blurRadius instanceof IRExpression ? this.blurRadius.create(pb) : this.blurRadius;
    const maskExpRaw =
      this.channelMask instanceof IRExpression
        ? this.channelMask.create(pb)
        : pb.vec4(
            this.channelMask[0] ?? 0,
            this.channelMask[1] ?? 0,
            this.channelMask[2] ?? 0,
            this.channelMask[3] ?? 0
          );
    if (
      !(texExp instanceof PBShaderExp) ||
      !(coordExp instanceof PBShaderExp) ||
      !(maskExpRaw instanceof PBShaderExp)
    ) {
      throw new Error('Invalid texture sampling input');
    }
    const maskExp = maskExpRaw;
    const texVarName = texExp.$str || 'Texture';
    const funcName = `Z_MorphBlur_${texVarName.replace(/[^A-Za-z0-9_]/g, '_')}`;
    const sampleMaskedName = `${funcName}_sampleMasked`;
    const morphValueName = `${funcName}_morphValue`;
    const blurBaseName = `${funcName}_blurBase`;
    const texelSize = pb.div(pb.vec2(1), pb.vec2(pb.textureDimensions(texExp, 0)));
    pb.func(
      sampleMaskedName,
      [
        pb.tex2D('texture'),
        ...(pb.getDevice().type === 'webgpu' ? [pb.sampler('texture__sampler')] : []),
        pb.vec2('uv'),
        pb.vec4('channelMask')
      ],
      function () {
        this.$l.sampled =
          pb.getDevice().type === 'webgpu'
            ? pb.textureSample(this.texture, this.texture__sampler, this.uv)
            : pb.textureSample(this.texture, this.uv);
        this.$return(pb.dot(this.sampled, this.channelMask));
      }
    );
    pb.func(
      morphValueName,
      [
        pb.tex2D('texture'),
        ...(pb.getDevice().type === 'webgpu' ? [pb.sampler('texture__sampler')] : []),
        pb.vec2('uv'),
        pb.vec2('texelSize'),
        pb.float('morphRadius'),
        pb.vec4('channelMask')
      ],
      function () {
        this.$l.morphStep = pb.abs(this.morphRadius);
        this.$l.morphOffsets = pb.vec2[5]();
        this.morphOffsets.setAt(0, pb.vec2(0, 0));
        this.morphOffsets.setAt(1, pb.vec2(this.morphStep, 0));
        this.morphOffsets.setAt(2, pb.vec2(pb.neg(this.morphStep), 0));
        this.morphOffsets.setAt(3, pb.vec2(0, this.morphStep));
        this.morphOffsets.setAt(4, pb.vec2(0, pb.neg(this.morphStep)));
        this.$if(pb.greaterThan(this.morphRadius, 0), function () {
          this.$l.dilateValue = pb.float(0);
          this.$for(pb.int('morphIndex'), 0, 5, function () {
            this.$l.sampleUV = pb.add(this.uv, pb.mul(this.morphOffsets.at(this.morphIndex), this.texelSize));
            this.$l.sampleValue =
              pb.getDevice().type === 'webgpu'
                ? this[sampleMaskedName](this.texture, this.texture__sampler, this.sampleUV, this.channelMask)
                : this[sampleMaskedName](this.texture, this.sampleUV, this.channelMask);
            this.$if(pb.equal(this.morphIndex, 0), function () {
              this.dilateValue = this.sampleValue;
            }).$else(function () {
              this.dilateValue = pb.max(this.dilateValue, this.sampleValue);
            });
          });
          this.$return(this.dilateValue);
        })
          .$elseif(pb.lessThan(this.morphRadius, 0), function () {
            this.$l.erodeValue = pb.float(0);
            this.$for(pb.int('morphIndex'), 0, 5, function () {
              this.$l.sampleUV = pb.add(
                this.uv,
                pb.mul(this.morphOffsets.at(this.morphIndex), this.texelSize)
              );
              this.$l.sampleValue =
                pb.getDevice().type === 'webgpu'
                  ? this[sampleMaskedName](
                      this.texture,
                      this.texture__sampler,
                      this.sampleUV,
                      this.channelMask
                    )
                  : this[sampleMaskedName](this.texture, this.sampleUV, this.channelMask);
              this.$if(pb.equal(this.morphIndex, 0), function () {
                this.erodeValue = this.sampleValue;
              }).$else(function () {
                this.erodeValue = pb.min(this.erodeValue, this.sampleValue);
              });
            });
            this.$return(this.erodeValue);
          })
          .$else(function () {
            this.$return(
              pb.getDevice().type === 'webgpu'
                ? this[sampleMaskedName](this.texture, this.texture__sampler, this.uv, this.channelMask)
                : this[sampleMaskedName](this.texture, this.uv, this.channelMask)
            );
          });
      }
    );
    pb.func(
      blurBaseName,
      [
        pb.tex2D('texture'),
        ...(pb.getDevice().type === 'webgpu' ? [pb.sampler('texture__sampler')] : []),
        pb.vec2('uv'),
        pb.vec2('texelSize'),
        pb.float('blurRadius'),
        pb.vec4('channelMask'),
        pb.float('morphRadius'),
        pb.bool('useMorph')
      ],
      function () {
        this.$l.radius = pb.max(this.blurRadius, 0);
        this.$l.sigma = pb.max(pb.mul(this.radius, 0.6), 0.85);
        this.$l.invSigma2 = pb.div(0.5, pb.mul(this.sigma, this.sigma));
        this.$l.kernelRadius = pb.int(2);
        this.$if(pb.greaterThan(this.radius, 1.5), function () {
          this.kernelRadius = pb.int(3);
        });
        this.$if(pb.greaterThan(this.radius, 3), function () {
          this.kernelRadius = pb.int(4);
        });
        this.$if(pb.greaterThan(this.radius, 5), function () {
          this.kernelRadius = pb.int(5);
        });
        this.$if(pb.greaterThan(this.radius, 7.5), function () {
          this.kernelRadius = pb.int(6);
        });
        this.$if(pb.greaterThan(this.radius, 9), function () {
          this.kernelRadius = pb.int(7);
        });
        this.$if(pb.greaterThan(this.radius, 10.5), function () {
          this.kernelRadius = pb.int(8);
        });
        this.$if(pb.greaterThan(this.radius, 12), function () {
          this.kernelRadius = pb.int(9);
        });
        this.$if(pb.greaterThan(this.radius, 13.5), function () {
          this.kernelRadius = pb.int(10);
        });
        this.$if(pb.greaterThan(this.radius, 15), function () {
          this.kernelRadius = pb.int(11);
        });
        this.$if(pb.greaterThan(this.radius, 16.5), function () {
          this.kernelRadius = pb.int(12);
        });
        this.$l.kernelRadiusF = pb.max(pb.float(this.kernelRadius), 1);
        this.$l.sampleStep = pb.max(pb.div(this.radius, this.kernelRadiusF), 1);
        this.$l.supportRadius = pb.max(this.radius, 1);
        this.$l.supportRadius2 = pb.mul(this.supportRadius, this.supportRadius);
        this.$l.sum = pb.float(0);
        this.$l.weightSum = pb.float(0);
        this.$for(pb.int('blurY'), 0, 25, function () {
          this.$l.offsetY = pb.sub(this.blurY, 12);
          this.$if(pb.lessThanEqual(pb.abs(this.offsetY), this.kernelRadius), function () {
            this.$for(pb.int('blurX'), 0, 25, function () {
              this.$l.offsetX = pb.sub(this.blurX, 12);
              this.$if(pb.lessThanEqual(pb.abs(this.offsetX), this.kernelRadius), function () {
                this.$l.sampleOffset = pb.mul(
                  pb.vec2(pb.float(this.offsetX), pb.float(this.offsetY)),
                  this.sampleStep
                );
                this.$l.sampleRadius2 = pb.dot(this.sampleOffset, this.sampleOffset);
                this.$if(pb.lessThanEqual(this.sampleRadius2, this.supportRadius2), function () {
                  this.$l.sampleUV = pb.add(this.uv, pb.mul(this.sampleOffset, this.texelSize));
                  this.$l.sampleValue = this.useMorph
                    ? pb.getDevice().type === 'webgpu'
                      ? this[morphValueName](
                          this.texture,
                          this.texture__sampler,
                          this.sampleUV,
                          this.texelSize,
                          this.morphRadius,
                          this.channelMask
                        )
                      : this[morphValueName](
                          this.texture,
                          this.sampleUV,
                          this.texelSize,
                          this.morphRadius,
                          this.channelMask
                        )
                    : pb.getDevice().type === 'webgpu'
                      ? this[sampleMaskedName](
                          this.texture,
                          this.texture__sampler,
                          this.sampleUV,
                          this.channelMask
                        )
                      : this[sampleMaskedName](this.texture, this.sampleUV, this.channelMask);
                  this.$l.weight = pb.exp(pb.neg(pb.mul(this.sampleRadius2, this.invSigma2)));
                  this.sum = pb.add(this.sum, pb.mul(this.sampleValue, this.weight));
                  this.weightSum = pb.add(this.weightSum, this.weight);
                });
              });
            });
          });
        });
        this.$return(pb.div(this.sum, pb.max(this.weightSum, 1e-5)));
      }
    );
    pb.func(
      funcName,
      [
        pb.tex2D('texture'),
        ...(pb.getDevice().type === 'webgpu' ? [pb.sampler('texture__sampler')] : []),
        pb.vec2('uv'),
        pb.vec2('texelSize'),
        pb.float('morphRadius'),
        pb.float('blurRadius'),
        pb.vec4('channelMask')
      ],
      function () {
        this.$l.morphAbs = pb.abs(this.morphRadius);
        this.$l.blurAbs = pb.abs(this.blurRadius);
        this.$if(pb.lessThanEqual(this.morphAbs, 1e-4), function () {
          this.$if(pb.lessThanEqual(this.blurAbs, 1e-4), function () {
            this.$return(
              pb.getDevice().type === 'webgpu'
                ? this[sampleMaskedName](this.texture, this.texture__sampler, this.uv, this.channelMask)
                : this[sampleMaskedName](this.texture, this.uv, this.channelMask)
            );
          }).$else(function () {
            this.$return(
              pb.getDevice().type === 'webgpu'
                ? this[blurBaseName](
                    this.texture,
                    this.texture__sampler,
                    this.uv,
                    this.texelSize,
                    this.blurRadius,
                    this.channelMask,
                    this.morphRadius,
                    false
                  )
                : this[blurBaseName](
                    this.texture,
                    this.uv,
                    this.texelSize,
                    this.blurRadius,
                    this.channelMask,
                    this.morphRadius,
                    false
                  )
            );
          });
        })
          .$elseif(pb.lessThanEqual(this.blurAbs, 1e-4), function () {
            this.$return(
              pb.getDevice().type === 'webgpu'
                ? this[morphValueName](
                    this.texture,
                    this.texture__sampler,
                    this.uv,
                    this.texelSize,
                    this.morphRadius,
                    this.channelMask
                  )
                : this[morphValueName](
                    this.texture,
                    this.uv,
                    this.texelSize,
                    this.morphRadius,
                    this.channelMask
                  )
            );
          })
          .$else(function () {
            this.$return(
              pb.getDevice().type === 'webgpu'
                ? this[blurBaseName](
                    this.texture,
                    this.texture__sampler,
                    this.uv,
                    this.texelSize,
                    this.blurRadius,
                    this.channelMask,
                    this.morphRadius,
                    true
                  )
                : this[blurBaseName](
                    this.texture,
                    this.uv,
                    this.texelSize,
                    this.blurRadius,
                    this.channelMask,
                    this.morphRadius,
                    true
                  )
            );
          });
      }
    );
    const callArgs: (number | boolean | PBShaderExp)[] = [
      texExp,
      ...(pb.getDevice().type === 'webgpu'
        ? [
            ((pb as any).getDefaultSampler(texExp, false) as PBShaderExp | null) ??
              ((pb.getCurrentScope() as PBInsideFunctionScope)[`${texExp.$str}__sampler`] as PBShaderExp)
          ]
        : []),
      coordExp,
      texelSize,
      morphExp as number | PBShaderExp,
      blurExp as number | PBShaderExp,
      maskExp
    ];
    if (pb.getDevice().type === 'webgpu' && !(callArgs[1] instanceof PBShaderExp)) {
      throw new Error('Cannot resolve sampler for MorphBlur node');
    }
    const exp = pb.getGlobalScope()[funcName](...callArgs);
    if (this._ref === 1) {
      return exp;
    }
    this.tmpName = this.getTmpName(pb.getCurrentScope());
    pb.getCurrentScope()[this.tmpName] = exp;
    return pb.getCurrentScope()[this.tmpName];
  }
}

class IRChannelSDFMask extends IRExpression {
  readonly tex: IRExpression;
  readonly coord: IRExpression;
  readonly sizeOffset: IRExpression | number;
  readonly feather: IRExpression | number;
  readonly spread: IRExpression | number;
  readonly edgeCurve: IRExpression | number;
  readonly channelMask: IRExpression | number[];
  tmpName: string;
  constructor(
    tex: IRExpression,
    coord: IRExpression,
    sizeOffset: IRExpression | number,
    feather: IRExpression | number,
    spread: IRExpression | number,
    edgeCurve: IRExpression | number,
    channelMask: IRExpression | number[]
  ) {
    super();
    this.tex = tex.addRef();
    this.coord = coord.addRef();
    this.sizeOffset = sizeOffset instanceof IRExpression ? sizeOffset.addRef() : sizeOffset;
    this.feather = feather instanceof IRExpression ? feather.addRef() : feather;
    this.spread = spread instanceof IRExpression ? spread.addRef() : spread;
    this.edgeCurve = edgeCurve instanceof IRExpression ? edgeCurve.addRef() : edgeCurve;
    this.channelMask =
      channelMask instanceof IRExpression ? channelMask.addRef() : (channelMask.slice() as number[]);
    this.tmpName = '';
  }
  reset() {
    this.tmpName = '';
  }
  create(pb: ProgramBuilder): PBShaderExp {
    if (this.tmpName) {
      return pb.getCurrentScope()[this.tmpName];
    }
    const texExp = this.tex.create(pb);
    const coordExp = this.coord.create(pb);
    const sizeExp = this.sizeOffset instanceof IRExpression ? this.sizeOffset.create(pb) : this.sizeOffset;
    const featherExp = this.feather instanceof IRExpression ? this.feather.create(pb) : this.feather;
    const spreadExp = this.spread instanceof IRExpression ? this.spread.create(pb) : this.spread;
    const edgeCurveExp = this.edgeCurve instanceof IRExpression ? this.edgeCurve.create(pb) : this.edgeCurve;
    const maskExpRaw =
      this.channelMask instanceof IRExpression
        ? this.channelMask.create(pb)
        : pb.vec4(
            this.channelMask[0] ?? 0,
            this.channelMask[1] ?? 0,
            this.channelMask[2] ?? 0,
            this.channelMask[3] ?? 0
          );
    if (
      !(texExp instanceof PBShaderExp) ||
      !(coordExp instanceof PBShaderExp) ||
      !(maskExpRaw instanceof PBShaderExp)
    ) {
      throw new Error('Invalid texture sampling input');
    }
    const maskExp = maskExpRaw;
    const sampled = pb.dot(pb.textureSample(texExp, coordExp), maskExp);
    const spreadSafe = pb.max(pb.abs(spreadExp as number | PBShaderExp), 1e-5);
    const featherSafe = pb.max(pb.abs(featherExp as number | PBShaderExp), 1e-5);
    const edgeCurveSafe = pb.max(edgeCurveExp as number | PBShaderExp, 1e-5);
    const signedDistance = pb.mul(pb.sub(sampled, 0.5), pb.mul(spreadSafe, 2));
    const linearMask = pb.clamp(
      pb.add(pb.div(pb.add(signedDistance, sizeExp as number | PBShaderExp), pb.mul(featherSafe, 2)), 0.5),
      0,
      1
    );
    const linearMask2 = pb.mul(linearMask, linearMask);
    const linearMask3 = pb.mul(linearMask2, linearMask);
    const smootherMask = pb.mul(
      linearMask3,
      pb.add(pb.mul(linearMask, pb.sub(pb.mul(linearMask, 6), 15)), 10)
    );
    const softAmount = pb.clamp(pb.sub(1, pb.div(1, edgeCurveSafe)), 0, 1);
    const softenedMask = pb.mix(linearMask, smootherMask, softAmount);
    const sharpPower = pb.div(1, edgeCurveSafe);
    const belowSharp = pb.mul(0.5, pb.pow(pb.mul(linearMask, 2), sharpPower));
    const aboveSharp = pb.sub(1, pb.mul(0.5, pb.pow(pb.mul(pb.sub(1, linearMask), 2), sharpPower)));
    const sharpMask = pb.select(aboveSharp, belowSharp, pb.lessThan(linearMask, 0.5));
    const sharpAmount = pb.clamp(pb.sub(1, edgeCurveSafe), 0, 1);
    const exp = pb.mix(softenedMask, sharpMask, sharpAmount);
    if (this._ref === 1) {
      return exp;
    }
    this.tmpName = this.getTmpName(pb.getCurrentScope());
    pb.getCurrentScope()[this.tmpName] = exp;
    return pb.getCurrentScope()[this.tmpName];
  }
}

/**
 * IR expression for texture uniform constants
 *
 * @remarks
 * Represents a texture parameter that will be bound as a uniform.
 * Includes sampler configuration for texture filtering and addressing modes.
 *
 * @example
 * ```typescript
 * const tex = new IRConstantTexture(
 *   'u_baseColorMap',
 *   'tex2d',
 *   'repeat',
 *   'repeat',
 *   'linear',
 *   'linear',
 *   'linear'
 * );
 * ```
 *
 * @public
 */
class IRConstantTexture extends IRExpression {
  /** The uniform texture variable name */
  readonly name: string;
  /** The texture id */
  readonly id: string;
  /** The texture type (e.g., 'tex2d', 'texCube') */
  readonly type: string;
  /** Whether this texture should loaded in sRGB color space */
  readonly sRGB: boolean;
  /** Horizontal texture addressing mode */
  readonly addressU: TextureAddressMode;
  /** Vertical texture addressing mode */
  readonly addressV: TextureAddressMode;
  /** Minification filter mode */
  readonly filterMin: TextureFilterMode;
  /** Magnification filter mode */
  readonly filterMag: TextureFilterMode;
  /** Mipmap filter mode */
  readonly filterMip: TextureFilterMode;
  /** Whether this texture parameter should be exposed to material instances */
  readonly exposed: boolean;
  /** Whether texture params is used */
  useParams: boolean;
  /**
   * Creates a texture constant expression
   *
   * @param name - The uniform variable name
   * @param id - The texture id
   * @param type - The texture type
   * @param sRGB - Whether this texture should be loaded in sRGB color space
   * @param addressU - Horizontal addressing mode
   * @param addressV - Vertical addressing mode
   * @param minFilter - Minification filter
   * @param magFilter - Magnification filter
   * @param mipFilter - Mipmap filter
   */
  constructor(
    name: string,
    id: string,
    type: string,
    sRGB: boolean,
    addressU: TextureAddressMode,
    addressV: TextureAddressMode,
    minFilter: TextureFilterMode,
    magFilter: TextureFilterMode,
    mipFilter: TextureFilterMode,
    exposed = true
  ) {
    super();
    this.name = name;
    this.id = id;
    this.type = type;
    this.sRGB = sRGB;
    this.addressU = addressU;
    this.addressV = addressV;
    this.filterMin = minFilter;
    this.filterMag = magFilter;
    this.filterMip = mipFilter;
    this.exposed = exposed;
    this.useParams = false;
  }
  /**
   * Generates shader code for the texture uniform
   *
   * @param pb - The program builder
   * @returns The texture uniform reference
   *
   * @remarks
   * Creates the uniform declaration in the global scope if not already present.
   */
  create(pb: ProgramBuilder): PBShaderExp {
    if (!pb.getGlobalScope()[this.name]) {
      // @ts-ignore
      const exp = (pb[this.type]() as PBShaderExp).uniform(2).withSampler({
        addressU: this.addressU,
        addressV: this.addressV,
        minFilter: this.filterMin,
        magFilter: this.filterMag,
        mipFilter: this.filterMip
      });
      pb.getGlobalScope()[this.name] = exp;
    }
    return pb.getGlobalScope()[this.name];
  }
  /**
   * Converts to a uniform texture descriptor
   *
   * @param node - The texture node
   * @returns Uniform texture descriptor with texture and sampler references
   */
  asUniformTexture(): IRUniformTexture {
    return {
      name: this.name,
      texture: this.id,
      exposed: this.exposed,
      wrapS: this.addressU,
      wrapT: this.addressV,
      minFilter: this.filterMin,
      magFilter: this.filterMag,
      mipFilter: this.filterMip,
      type: this.type,
      sRGB: this.sRGB
    };
  }
}

/**
 * Material blueprint behavior flags
 *
 * @remarks
 * Tracks which vertex attributes and shader features are used by the material.
 * Used to determine which vertex data needs to be provided and which
 * shader permutations need to be compiled.
 *
 * @public
 */
export interface MaterialBlueprintIRBehaviors {
  /** Whether the material uses vertex colors */
  useVertexColor: boolean;
  /** Whether the material uses texture coordinates */
  useVertexUV: boolean;
}

/**
 * Material Blueprint Intermediate Representation
 *
 * @remarks
 * The IR is a compiled representation of the material node graph that can be
 * efficiently translated to shader code. It performs:
 * - Type checking and validation
 * - Expression optimization (common subexpression elimination via reference counting)
 * - Uniform extraction (constants become shader uniforms)
 * - Dependency analysis (determines required vertex attributes)
 *
 * The compilation process:
 * 1. Traverse the DAG in topological order
 * 2. Build an IR expression tree
 * 3. Track uniforms and behaviors
 * 4. Generate optimized shader code from the IR
 *
 * @public
 */
export class MaterialBlueprintIR {
  /** The directed acyclic graph of material nodes */
  private _dag: BlueprintDAG;
  /** Unique hash identifying this material configuration */
  private _hash: string;
  /** Editor state snapshot at time of compilation */
  private _editorState: BluePrintEditorState;
  /** Array of all IR expressions in the graph */
  private _expressions!: IRExpression[];
  /** Map from graph node to IR expression index */
  private _expressionMap!: Map<BaseGraphNode, number>;
  /** Array of uniform scalar/vector values to be set at runtime */
  private _uniformValues!: IRUniformValue[];
  /** Array of uniform textures to be bound at runtime */
  private _uniformTextures!: IRUniformTexture[];
  /** Fallback texture uniforms generated for TextureSample nodes without texture input */
  private _textureSampleFallbackMap!: Map<TextureSampleNode, IRConstantTexture>;
  /** Shared fallback texture uniforms keyed by texture identity and sampling config */
  private _sharedTextureUniformMap!: Map<string, IRConstantTexture>;
  /** Flags indicating which shader features are used */
  private _behaviors!: MaterialBlueprintIRBehaviors;
  /** Array of named output expressions (e.g., baseColor, normal, metallic) */
  private _outputs!: Nullable<{ name: string; expr: IRExpression }[]>;
  /**
   * Creates and compiles a material blueprint IR
   *
   * @param dag - The material node graph DAG
   * @param hash - Unique identifier for this material
   * @param editorState - Editor state snapshot
   *
   * @remarks
   * Automatically compiles the DAG during construction.
   * Check the `ok` property to verify successful compilation.
   */
  constructor(dag: BlueprintDAG, hash: string, editorState: BluePrintEditorState) {
    this._dag = dag ?? {
      nodeMap: {},
      roots: [],
      graph: {
        outgoing: {},
        incoming: {}
      },
      order: []
    };
    this._hash = hash;
    this._editorState = editorState;
    this.compile();
  }
  /**
   * Whether the IR compiled successfully
   *
   * @returns True if compilation succeeded, false if a required input is missing
   *
   * @remarks
   * A graph with nothing connected compiles to no outputs and is valid: a vertex block left so
   * keeps the mesh's own position, normal, tangent, color and UV.
   */
  get ok() {
    return !!this._outputs;
  }
  /** Gets the unique hash for this material */
  get hash() {
    return this._hash;
  }
  /** Gets the editor state snapshot */
  get editorState() {
    return this._editorState;
  }
  /** Gets the behavior flags indicating shader requirements */
  get behaviors() {
    return this._behaviors;
  }
  /** Gets the material node DAG */
  get DAG() {
    return this._dag;
  }
  set DAG(dag: BlueprintDAG) {
    this._dag = dag;
  }
  /** Gets the array of uniform values to set at runtime */
  get uniformValues() {
    return this._uniformValues;
  }
  /** Gets the array of uniform textures to bind at runtime */
  get uniformTextures() {
    return this._uniformTextures;
  }
  /**
   * Compiles the material node graph to IR
   *
   * @returns True if compilation succeeded, false otherwise
   *
   * @remarks
   * Processes all root nodes (typically a single material output node)
   * and builds IR expressions for all connected inputs.
   * Collects all required uniforms and sets behavior flags.
   *
   * Compilation fails if any required input is missing.
   */
  compile(): boolean {
    this.reset();
    this._outputs = [];
    for (const root of this._dag.roots) {
      const rootNode = this._dag.nodeMap[root];
      for (const input of rootNode.inputs) {
        const name = input.name;
        if (input.inputNode) {
          this._outputs.push({
            name,
            expr: this.ir(input)!.addRef()
          });
        } else if (Array.isArray(input.defaultValue)) {
          if (input.defaultValue.length === 1) {
            this._outputs.push({
              name,
              expr: new IRConstantf(input.defaultValue[0], '').addRef()
            });
          } else {
            this._outputs.push({
              name,
              expr: new IRConstantfv(input.defaultValue, '', `vec${input.defaultValue.length}`).addRef()
            });
          }
        } else if (input.required) {
          this._outputs = null;
          return false;
        }
        // Unconnected, the vertex color and UV of the mesh pass through
        if (!input.inputNode && rootNode instanceof VertexBlockNode) {
          if (input.name === 'Color') {
            this._behaviors.useVertexColor = true;
          } else if (input.name === 'UV') {
            this._behaviors.useVertexUV = true;
          }
        }
      }
    }
    return true;
  }
  /**
   * Generates shader code from the IR
   *
   * @param pb - The program builder to generate code with
   * @returns Array of named shader expressions, or null if IR is invalid
   *
   * @remarks
   * Translates all IR expressions to actual shader code.
   * Should be called within a shader function scope.
   *
   * @example
   * ```typescript
   * pb.fragmentShader(function() {
   *   const outputs = ir.create(this);
   *   this.baseColor = outputs.find(o => o.name === 'baseColor').exp;
   *   this.normal = outputs.find(o => o.name === 'normal').exp;
   * });
   * ```
   */
  create(pb: ProgramBuilder): Nullable<{ name: string; exp: PBShaderExp | number | boolean }[]> {
    if (!this._outputs) {
      return null;
    }
    for (const expr of this._expressions) {
      expr.reset();
    }
    const outputs: { name: string; exp: PBShaderExp | number | boolean }[] = [];
    for (const output of this._outputs) {
      outputs.push({ name: output.name, exp: output.expr.create(pb) });
    }
    return outputs;
  }
  /**
   * Generates one output as of the previous frame
   *
   * @remarks
   * Elapsed time, the world matrix and the skinned vertex position read their previous-frame
   * values; vertex attributes, uniforms and camera inputs are the same as in
   * {@link MaterialBlueprintIR.create}. This gives where a displaced vertex was a frame earlier,
   * for its motion vector.
   *
   * Must be called in the scope {@link MaterialBlueprintIR.create} ran in, before the scope
   * variables the graph reads (vertex color, UV, normal) are reassigned.
   *
   * @param pb - The program builder to generate code with
   * @param name - Name of the output
   * @returns The shader expression of the output, or null if there is no such output
   */
  createPrevFrame(pb: ProgramBuilder, name: string): Nullable<PBShaderExp | number | boolean> {
    const output = this._outputs?.find((output) => output.name === name);
    if (!output) {
      return null;
    }
    for (const expr of this._expressions) {
      expr.reset();
    }
    const saved = generatingPrevFrame;
    generatingPrevFrame = true;
    try {
      return output.expr.create(pb);
    } finally {
      generatingPrevFrame = saved;
    }
  }
  /**
   * Whether an output - any output when no name is given - changes from frame to frame
   * through the inputs {@link MaterialBlueprintIR.createPrevFrame} replaces
   *
   * @param name - Name of the output
   */
  variesPerFrame(name?: string): boolean {
    const visited = new Set<IGraphNode>();
    for (const root of this._dag.roots) {
      for (const input of this._dag.nodeMap[root].inputs) {
        if (
          (name === undefined || input.name === name) &&
          input.inputNode &&
          nodeVariesPerFrame(input.inputNode, visited)
        ) {
          return true;
        }
      }
    }
    return false;
  }
  /**
   * Resets the IR state for recompilation
   *
   * @remarks
   * Clears all compiled data including expressions, uniforms, and behaviors.
   * Called at the start of compilation.
   */
  private reset() {
    this._expressions = [];
    this._expressionMap = new Map();
    this._uniformTextures = [];
    this._uniformValues = [];
    this._textureSampleFallbackMap = new Map();
    this._sharedTextureUniformMap = new Map();
    this._outputs = null;
    this._behaviors = {
      useVertexColor: false,
      useVertexUV: false
    };
  }
  /** Builds a stable key for reusing identical blueprint texture uniforms */
  private getSharedTextureUniformKey(
    name: string,
    textureId: string,
    type: string,
    exposed: boolean,
    sRGB: boolean,
    addressU: TextureAddressMode,
    addressV: TextureAddressMode,
    filterMin: TextureFilterMode,
    filterMag: TextureFilterMode,
    filterMip: TextureFilterMode
  ) {
    return [
      name,
      type,
      textureId || '__default__',
      exposed ? 'exposed' : 'hidden',
      sRGB ? 'srgb' : 'linear',
      addressU,
      addressV,
      filterMin,
      filterMag,
      filterMip
    ].join('|');
  }
  /** Gets or creates a shared texture uniform for identical fallback texture sample nodes */
  private getOrCreateSharedTextureUniform(
    name: string,
    textureId: string,
    type: string,
    exposed: boolean,
    sRGB: boolean,
    addressU: TextureAddressMode,
    addressV: TextureAddressMode,
    filterMin: TextureFilterMode,
    filterMag: TextureFilterMode,
    filterMip: TextureFilterMode
  ): IRConstantTexture {
    const key = this.getSharedTextureUniformKey(
      name,
      textureId,
      type,
      exposed,
      sRGB,
      addressU,
      addressV,
      filterMin,
      filterMag,
      filterMip
    );
    let ir = this._sharedTextureUniformMap.get(key);
    if (!ir) {
      ir = new IRConstantTexture(
        name,
        textureId,
        type,
        sRGB,
        addressU,
        addressV,
        filterMin,
        filterMag,
        filterMip,
        exposed
      );
      this._sharedTextureUniformMap.set(key, ir);
      this._expressions.push(ir);
      const uniformTexture = ir.asUniformTexture();
      if (uniformTexture) {
        this._uniformTextures.push(uniformTexture);
      }
    }
    return ir;
  }
  /**
   * Converts a graph node to an IR expression
   *
   * @param node - The graph node to convert
   * @param output - The output slot ID
   * @param originType - Optional type override for type casting
   * @returns The corresponding IR expression
   *
   * @remarks
   * Main dispatch method that routes to specific converters based on node type.
   * Handles automatic type casting when originType differs from node output type.
   *
   * @throws Error if type casting is invalid
   */
  private ir(inputNode: GraphNodeInput): Nullable<IRExpression> {
    const node = inputNode.inputNode!;
    const output = inputNode.inputId!;
    const originType = inputNode.originType;
    const defaultValue = inputNode.defaultValue;
    let expr: Nullable<IRExpression> = null;
    if (node instanceof ConstantScalarNode) {
      expr = this.constantf(node, output);
    } else if (
      node instanceof ConstantVec2Node ||
      node instanceof ConstantVec3Node ||
      node instanceof ConstantVec4Node
    ) {
      expr = this.constantfv(node, output);
    } else if (node instanceof ConstantBooleanNode) {
      expr = this.constantb(node, output);
    } else if (
      node instanceof ConstantBVec2Node ||
      node instanceof ConstantBVec3Node ||
      node instanceof ConstantBVec4Node
    ) {
      expr = this.constantbv(node, output);
    } else if (node instanceof BaseTextureNode) {
      expr = this.constantTexture(node, output);
    } else if (node instanceof TextureSampleNode) {
      expr = this.textureSample(node, output);
    } else if (node instanceof ChannelSDFMaskNode) {
      expr = this.channelSDFMask(node, output);
    } else if (node instanceof MorphBlurNode) {
      expr = this.morphBlur(node, output);
    } else if (node instanceof PannerNode) {
      expr = this.panner(node, output);
    } else if (node instanceof MakeVectorNode) {
      expr = this.makeVector(node, output);
    } else if (node instanceof SwizzleNode) {
      expr = this.swizzle(node, output);
    } else if (node instanceof CompComparisonNode) {
      expr = this.comparison(node, output);
    } else if (node instanceof AnyConditionNode) {
      expr = this.any(node, output);
    } else if (node instanceof AllConditionNode) {
      expr = this.all(node, output);
    } else if (node instanceof SelectionNode) {
      expr = this.selection(node, output);
    } else if (node instanceof ResolveVertexPositionNode) {
      expr = this.resolveVertexPosition(node, output);
    } else if (node instanceof ResolveVertexNormalNode) {
      expr = this.resolveVertexNormal(node, output);
    } else if (node instanceof ResolveVertexTangentNode) {
      expr = this.resolveVertexTangent(node, output);
    } else if (node instanceof Hash1Node) {
      expr = this.hash1(node, output);
    } else if (node instanceof Hash2Node) {
      expr = this.hash2(node, output);
    } else if (node instanceof Hash3Node) {
      expr = this.hash3(node, output);
    } else if (node instanceof SimplexNoise2DNode) {
      expr = this.simplexNoise2d(node, output);
    } else if (node instanceof PerlinNoise2DNode) {
      expr = this.perlinNoise2d(node, output);
    } else if (node instanceof GenericMathNode) {
      expr = this.func(node, output);
    } else if (node instanceof TransformNode) {
      expr = this.transform(node, output);
    } else if (node instanceof RotateAboutAxisNode) {
      expr = this.rotateAboutAxis(node, output);
    } else if (node instanceof VertexOutputNode) {
      expr = this.vertexOutput(node, output);
    } else if (node instanceof VertexIndexNode) {
      expr = this.vertexIndex(node, output);
    } else if (node instanceof InstanceIndexNode) {
      expr = this.instanceIndex(node, output);
    } else if (node instanceof VertexColorNode) {
      expr = this.vertexColor(node, output);
    } else if (node instanceof VertexUVNode) {
      expr = this.vertexUV(node, output);
    } else if (node instanceof VertexPositionNode) {
      expr = this.vertexPosition(node, output);
    } else if (node instanceof PixelWorldPositionNode) {
      expr = this.pixelWorldPosition(node, output);
    } else if (node instanceof VertexNormalNode) {
      expr = this.vertexNormal(node, output);
    } else if (node instanceof PixelNormalNode) {
      expr = this.pixelNormal(node, output);
    } else if (node instanceof VertexTangentNode) {
      expr = this.vertexTangent(node, output);
    } else if (node instanceof VertexBinormalNode) {
      expr = this.vertexBinormal(node, output);
    } else if (node instanceof ViewMatrixNode) {
      expr = this.viewMatrix(node, output);
    } else if (node instanceof ProjectionMatrixNode) {
      expr = this.projectionMatrix(node, output);
    } else if (node instanceof ViewProjMatrixNode) {
      expr = this.viewProjectionMatrix(node, output);
    } else if (node instanceof InvProjMatrixNode) {
      expr = this.invProjectionMatrix(node, output);
    } else if (node instanceof InvViewProjMatrixNode) {
      expr = this.invViewProjectionMatrix(node, output);
    } else if (node instanceof BillboardMatrixNode) {
      expr = this.billboardMatrix(node, output);
    } else if (node instanceof CameraPositionNode) {
      expr = this.cameraPosition(node, output);
    } else if (node instanceof CameraVectorNode) {
      expr = this.cameraVector(node, output);
    } else if (node instanceof CameraNearFarNode) {
      expr = this.cameraNearFar(node, output);
    } else if (node instanceof SkyEnvTextureNode) {
      expr = this.skyEnvTexture(node, output);
    } else if (node instanceof ElapsedTimeNode) {
      expr = this.elapsedTime(node, output);
    } else if (node instanceof FunctionCallNode) {
      expr = this.functionCall(node, output);
    } else if (node instanceof FunctionInputNode) {
      expr = this.functionInput(node, output);
    } else if (node instanceof FunctionOutputNode) {
      expr = this.functionOutput(node, output);
    } else if (node instanceof TexturePropertyNode) {
      expr = this.textureProperty(node, output);
    }
    if (expr && originType) {
      const outputType = node.getOutputType(output);
      if (originType !== outputType) {
        if (originType === 'float') {
          if (outputType !== 'vec2' && outputType !== 'vec3' && outputType !== 'vec4') {
            throw new Error(`Cannot cast type \`${outputType}\` to \`${originType}`);
          }
          return new IRSwizzle(expr, 'x');
        } else if (outputType === 'float') {
          if (originType !== 'vec2' && originType !== 'vec3' && originType !== 'vec4') {
            throw new Error(`Cannot cast type \`${outputType}\` to \`${originType}`);
          }
          return new IRCast(expr, originType, 0);
        } else if (outputType === 'vec2' || outputType === 'vec3' || outputType === 'vec4') {
          const nOut = Number(outputType[outputType.length - 1]);
          const nOrg = Number(originType[originType.length - 1]);
          if (nOut > nOrg) {
            return new IRSwizzle(expr, 'xyzw'.slice(0, nOrg));
          } else {
            return new IRCast(expr, originType, nOrg - nOut, defaultValue?.slice(nOut - nOrg));
          }
        } else {
          throw new Error(`Cannot cast type \`${outputType}\` to \`${originType}`);
        }
      }
    }

    return expr;
  }
  /**
   * Gets or creates an IR expression for a graph node
   *
   * @param node - The graph node
   * @param outputId - The output slot ID
   * @param ctor - The IR expression constructor
   * @param args - Constructor arguments
   * @returns The cached or newly created IR expression
   *
   * @remarks
   * Implements common subexpression elimination by caching expressions per node.
   * Handles output slot swizzling and type casting.
   * Collects uniform values and textures.
   */
  private getOrCreateIRExpression<
    T extends GenericConstructor<IRExpression>,
    F extends ConstructorParameters<T>
  >(node: BaseGraphNode, outputId: number, ctor: T, ...args: F): IRExpression {
    let ir: IRExpression;
    if (!this._expressionMap.has(node)) {
      ir = new ctor(...args);
      this._expressions.push(ir);
      this._expressionMap.set(node, this._expressions.length - 1);
      const uniformValue = ir.asUniformValue(node);
      if (uniformValue) {
        this._uniformValues.push(uniformValue);
      }
      const uniformTexture = ir.asUniformTexture(node);
      if (uniformTexture) {
        this._uniformTextures.push(uniformTexture);
      }
    } else {
      ir = this._expressions[this._expressionMap.get(node)!] as InstanceType<T>;
    }
    if (!ir.outputs[outputId]) {
      const output = node.outputs.find((v) => v.id === outputId)!;
      ir.outputs[outputId] = ir;
      if (output.swizzle) {
        ir.outputs[outputId] = new IRSwizzle(ir.outputs[outputId], output.swizzle);
      }
    }
    return ir.outputs[outputId];
  }
  /** Converts a MakeVector node to IR */
  private makeVector(node: MakeVectorNode, output: number): IRExpression {
    const params: IRExpression[] = [];
    for (const input of node.inputs) {
      if (input.inputNode) {
        params.push(this.ir(input)!);
      }
    }
    const funcName = node.getOutputType(output);
    return this.getOrCreateIRExpression(node, output, IRFunc, params, funcName);
  }
  /** Converts a swizzle node to IR */
  private swizzle(node: SwizzleNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRSwizzle, this.ir(node.inputs[0])!, node.swizzle);
  }
  /** Converts a comparison node to IR */
  private comparison(node: CompComparisonNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(
      node,
      output,
      IRComparison,
      this.ir(node.inputs[0])!,
      this.ir(node.inputs[1])!,
      node.mode
    );
  }
  /** Converts an any-condition node to IR */
  private any(node: AnyConditionNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRAny, this.ir(node.inputs[0])!);
  }
  /** Converts an all-condition node to IR */
  private all(node: AllConditionNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRAll, this.ir(node.inputs[0])!);
  }
  /** Converts a selection node to IR */
  private selection(node: SelectionNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(
      node,
      output,
      IRSelection,
      this.ir(node.inputs[0])!,
      this.ir(node.inputs[1])!,
      this.ir(node.inputs[2])!
    );
  }
  /** Converts a Transform node to IR */
  private transform(node: TransformNode, output: number): IRExpression {
    const params: IRExpression[] = [];
    for (const input of node.inputs) {
      if (input.inputNode) {
        params.push(this.ir(input)!);
      }
    }
    return this.getOrCreateIRExpression(node, output, IRFunc, params, 'mul');
  }
  /** Converts a generic math function node to IR */
  private func(node: GenericMathNode, output: number): IRExpression {
    const params: IRExpression[] = [];
    for (const input of node.inputs) {
      if (input.inputNode) {
        params.push(this.ir(input)!);
      }
    }
    const funcName = node.func;
    return this.getOrCreateIRExpression(node, output, IRFunc, params, funcName);
  }
  /** Converts a function output node to IR */
  private functionOutput(node: FunctionOutputNode, output: number): IRExpression {
    const input = this.ir(node.inputs[0])!;
    return this.getOrCreateIRExpression(node, output, IRFunctionOutput, input);
  }
  /** Converts a rotate-about-axis node to IR */
  private rotateAboutAxis(node: RotateAboutAxisNode, output: number): IRExpression {
    const axis = this.ir(node.inputs[0])!;
    const angleTurns = node.inputs[1].inputNode
      ? this.ir(node.inputs[1])!
      : new IRConstantf(node.inputs[1].defaultValue?.[0] ?? 0, '');
    const pivot = node.inputs[2].inputNode
      ? this.ir(node.inputs[2])!
      : new IRConstantfv(node.inputs[2].defaultValue ?? [0, 0, 0], '', 'vec3');
    const position = this.ir(node.inputs[3])!;

    const angleRad = new IRFunc([angleTurns, 6.283185307179586], 'mul'); // turns -> radians
    const cosA = new IRFunc([angleRad], 'cos');
    const sinA = new IRFunc([angleRad], 'sin');

    const p = new IRFunc([position, pivot], 'sub');
    const term1 = new IRFunc([p, cosA], 'mul');
    const term2 = new IRFunc([new IRFunc([axis, p], 'cross'), sinA], 'mul');
    const term3 = new IRFunc(
      [axis, new IRFunc([new IRFunc([axis, p], 'dot'), new IRFunc([1, cosA], 'sub')], 'mul')],
      'mul'
    );
    const rotated = new IRFunc([new IRFunc([term1, term2], 'add'), term3], 'add');
    // Shared by several terms, these cache a temporary; listed so that each create() resets it
    this._expressions.push(angleRad, cosA, sinA, p);
    return this.getOrCreateIRExpression(node, output, IRFunc, [rotated, pivot], 'add');
  }
  /** Converts a panner node to IR */
  private panner(node: PannerNode, output: number): IRExpression {
    const coordInput = node.inputs[0];
    const timeInput = node.inputs[1];
    const speedInput = node.inputs[2];

    const coord = coordInput.inputNode
      ? this.ir(coordInput)!
      : (() => {
          this._behaviors.useVertexUV = true;
          return new IRInput((scope) => scope.zVertexUV);
        })();

    const time = timeInput.inputNode ? this.ir(timeInput)! : new IRInput(graphElapsedTime);

    const speed = speedInput.inputNode
      ? this.ir(speedInput)!
      : new IRConstantfv(speedInput.defaultValue ?? [0, 0], '', 'vec2');

    return this.getOrCreateIRExpression(
      node,
      output,
      IRFunc,
      [coord, new IRFunc([time, speed], 'mul')],
      'add'
    );
  }
  private vertexOutput(node: VertexOutputNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(
      node,
      output,
      IRInput,
      (scope) => scope.$inputs[`Output${node.index}`]
    );
  }
  private vertexIndex(node: VertexIndexNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope) =>
      scope.$builder.float(scope.$builtins.vertexIndex)
    );
  }
  private instanceIndex(node: InstanceIndexNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope) =>
      scope.$builder.float(scope.$builtins.instanceIndex)
    );
  }
  /** Converts a vertex color input node to IR */
  private vertexColor(node: VertexColorNode, output: number): IRExpression {
    this._behaviors.useVertexColor = true;
    return this.getOrCreateIRExpression(node, output, IRInput, (scope) => scope.zVertexColor);
  }
  /** Converts a vertex UV input node to IR */
  private vertexUV(node: VertexUVNode, output: number): IRExpression {
    this._behaviors.useVertexUV = true;
    return this.getOrCreateIRExpression(node, output, IRInput, (scope) => {
      return scope.zVertexUV;
    });
  }
  /** Converts a vertex normal input node to IR */
  private vertexNormal(node: VertexNormalNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope) =>
      scope.$builder.getDevice().type === 'vertex'
        ? (scope.$getVertexAttrib('normal') ?? ShaderHelper.resolveVertexNormal(scope))
        : scope.$builder.normalize(scope.zVertexNormal)
    );
  }
  /** Converts a pixel normal input node to IR */
  private pixelNormal(node: PixelNormalNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope) =>
      scope.$builder.getDevice().type === 'vertex'
        ? (scope.$getVertexAttrib('normal') ?? ShaderHelper.resolveVertexNormal(scope))
        : scope.$builder.normalize(scope.zVertexNormal)
    );
  }
  /** Converts a vertex tangent input node to IR */
  private vertexTangent(node: VertexTangentNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope) =>
      scope.$builder.getDevice().type === 'vertex'
        ? (scope.$getVertexAttrib('tangent') ?? ShaderHelper.resolveVertexTangent(scope))
        : scope.$builder.normalize(scope.zVertexTangent)
    );
  }
  /** Converts a vertex binormal input node to IR */
  private vertexBinormal(node: VertexBinormalNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope) =>
      scope.$builder.normalize(scope.zVertexBinormal)
    );
  }
  /** Converts a vertex position input node to IR */
  private vertexPosition(node: VertexPositionNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope: PBInsideFunctionScope) => {
      if (generatingPrevFrame) {
        return prevGraphWorldPosition(scope);
      }
      if (scope.$builder.getDevice().type === 'vertex') {
        const worldMatrix = ShaderHelper.getWorldMatrix(scope);
        const basePos = ShaderHelper.resolveVertexPosition(scope);
        return scope.$builder.mul(worldMatrix, scope.$builder.vec4(basePos, 1)).xyz;
      }
      return scope.zWorldPos;
    });
  }
  /** Converts a pixel world position input node to IR */
  private pixelWorldPosition(node: PixelWorldPositionNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope: PBInsideFunctionScope) => {
      if (generatingPrevFrame) {
        return prevGraphWorldPosition(scope);
      }
      if (scope.$builder.getDevice().type === 'vertex') {
        const worldMatrix = ShaderHelper.getWorldMatrix(scope);
        const basePos = ShaderHelper.resolveVertexPosition(scope);
        return scope.$builder.mul(worldMatrix, scope.$builder.vec4(basePos, 1)).xyz;
      }
      return scope.zWorldPos;
    });
  }
  /** Converts a view matrix input node to IR */
  private viewMatrix(node: ViewMatrixNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope: PBInsideFunctionScope) =>
      ShaderHelper.getViewMatrix(scope)
    );
  }
  /** Converts a projection matrix input node to IR */
  private projectionMatrix(node: ProjectionMatrixNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope: PBInsideFunctionScope) =>
      ShaderHelper.getProjectionMatrix(scope)
    );
  }
  /** Converts a view-projection matrix input node to IR */
  private viewProjectionMatrix(node: ViewProjMatrixNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope: PBInsideFunctionScope) =>
      ShaderHelper.getViewProjectionMatrix(scope)
    );
  }
  /** Converts an inverse projection matrix input node to IR */
  private invProjectionMatrix(node: InvProjMatrixNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope: PBInsideFunctionScope) =>
      ShaderHelper.getInvProjectionMatrix(scope)
    );
  }
  /** Converts an inverse view-projection matrix input node to IR */
  private invViewProjectionMatrix(node: InvViewProjMatrixNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope: PBInsideFunctionScope) =>
      ShaderHelper.getInvViewProjectionMatrix(scope)
    );
  }
  /** Converts a camera position input node to IR */
  private cameraPosition(node: CameraPositionNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope: PBInsideFunctionScope) =>
      ShaderHelper.getCameraPosition(scope)
    );
  }
  /** Converts a camera vector input node to IR */
  private cameraVector(node: CameraVectorNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope: PBInsideFunctionScope) => {
      const pb = scope.$builder;
      const worldPos =
        pb.getDevice().type === 'vertex'
          ? pb.mul(ShaderHelper.getWorldMatrix(scope), pb.vec4(ShaderHelper.resolveVertexPosition(scope), 1))
              .xyz
          : scope.zWorldPos;
      return pb.normalize(pb.sub(ShaderHelper.getCameraPosition(scope), worldPos));
    });
  }
  /** Converts a camera near/far input node to IR */
  private cameraNearFar(node: CameraNearFarNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(
      node,
      output,
      IRInput,
      (scope: PBInsideFunctionScope) => ShaderHelper.getCameraParams(scope).xy
    );
  }
  /** Converts a sky environment texture input node to IR */
  private skyEnvTexture(node: SkyEnvTextureNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, (scope: PBInsideFunctionScope) =>
      ShaderHelper.getBakedSkyTexture(scope)
    );
  }
  /** Converts an elapsed time input node to IR */
  private elapsedTime(node: ElapsedTimeNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRInput, graphElapsedTime);
  }
  /** Converts a function input node to IR */
  private functionInput(node: FunctionInputNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(
      node,
      output,
      IRInput,
      (scope: PBInsideFunctionScope) => scope[node.name]
    );
  }
  /** Converts an vertex position resolver node to IR */
  private resolveVertexPosition(node: ResolveVertexPositionNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRFunc, [], (pb: ProgramBuilder) =>
      graphObjectPosition(pb.getCurrentScope() as PBInsideFunctionScope)
    );
  }
  /** Converts an vertex normal resolver node to IR */
  private resolveVertexNormal(node: ResolveVertexNormalNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRFunc, [], (pb: ProgramBuilder) =>
      ShaderHelper.resolveVertexNormal(pb.getCurrentScope() as PBInsideFunctionScope)
    );
  }
  /** Converts an vertex tangent resolver node to IR */
  private resolveVertexTangent(node: ResolveVertexTangentNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRFunc, [], (pb: ProgramBuilder) =>
      ShaderHelper.resolveVertexTangent(pb.getCurrentScope() as PBInsideFunctionScope)
    );
  }
  /** Converts an billboard matrix input node to IR */
  private billboardMatrix(node: BillboardMatrixNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRFunc, [], (pb: ProgramBuilder) => {
      pb.func('Z_calcBillboardMatrix', [], function () {
        this.$l.objScale = pb.vec3(
          pb.length(ShaderHelper.getWorldMatrix(this)[0].xyz),
          pb.length(ShaderHelper.getWorldMatrix(this)[1].xyz),
          pb.length(ShaderHelper.getWorldMatrix(this)[2].xyz)
        );
        this.$l.rotation = pb.mat3(
          pb.div(ShaderHelper.getWorldMatrix(this)[0].xyz, this.objScale.x),
          pb.div(ShaderHelper.getWorldMatrix(this)[1].xyz, this.objScale.y),
          pb.div(ShaderHelper.getWorldMatrix(this)[2].xyz, this.objScale.z)
        );
        this.$l.cameraForward = pb.normalize(ShaderHelper.getInvViewMatrix(this)[2].xyz);
        this.$l.cameraUp = pb.normalize(ShaderHelper.getInvViewMatrix(this)[1].xyz);
        this.$l.cameraRight = pb.normalize(ShaderHelper.getInvViewMatrix(this)[0].xyz);
        this.$l.objForward = pb.normalize(pb.div(pb.mul(this.cameraForward, this.rotation), this.objScale));
        this.$l.objUp = pb.normalize(pb.div(pb.mul(this.cameraUp, this.rotation), this.objScale));
        this.$l.objRight = pb.normalize(pb.div(pb.mul(this.cameraRight, this.rotation), this.objScale));
        // make ortho
        /*
        this.objRight = pb.normalize(
          pb.sub(this.objRight, pb.mul(this.objUp, pb.dot(this.objRight, this.objUp)))
        );
        this.objForward = pb.cross(this.objUp, this.objRight);
        */
        // make rotation matrix
        this.$l.billboardMatrix = pb.mat3(
          this.objRight.x,
          this.objUp.x,
          this.objForward.x,
          this.objRight.y,
          this.objUp.y,
          this.objForward.y,
          this.objRight.z,
          this.objUp.z,
          this.objForward.z
        );
        this.$return(pb.transpose(this.billboardMatrix));
      });
      return pb.getGlobalScope().Z_calcBillboardMatrix();
    });
  }
  /** Converts a hash1 node to IR */
  private hash1(node: Hash1Node, output: number): IRExpression {
    const params: IRExpression[] = [];
    const input = node.inputs[0];
    ASSERT(!!input.inputNode);
    const type = input.inputNode.getOutputType(input.inputId!);
    ASSERT(type === 'float' || type === 'vec2' || type === 'vec3');
    params.push(this.ir(input)!);
    return this.getOrCreateIRExpression(
      node,
      output,
      IRFunc,
      params,
      (pb: ProgramBuilder, ...params: (number | boolean | PBShaderExp)[]) => {
        const scope = pb.getCurrentScope() as PBInsideFunctionScope;
        const seed = params[0] as number | PBShaderExp;
        return type === 'float'
          ? hash11(scope, seed)
          : type === 'vec2'
            ? hash21(scope, seed as PBShaderExp)
            : hash31(scope, seed as PBShaderExp);
      }
    );
  }
  /** Converts a hash2 node to IR */
  private hash2(node: Hash1Node, output: number): IRExpression {
    const params: IRExpression[] = [];
    const input = node.inputs[0];
    ASSERT(!!input.inputNode);
    const type = input.inputNode.getOutputType(input.inputId!);
    ASSERT(type === 'float' || type === 'vec2' || type === 'vec3');
    params.push(this.ir(input)!);
    return this.getOrCreateIRExpression(
      node,
      output,
      IRFunc,
      params,
      (pb: ProgramBuilder, ...params: (number | boolean | PBShaderExp)[]) => {
        const scope = pb.getCurrentScope() as PBInsideFunctionScope;
        const seed = params[0] as number | PBShaderExp;
        return type === 'float'
          ? hash12(scope, seed)
          : type === 'vec2'
            ? hash22(scope, seed as PBShaderExp)
            : hash32(scope, seed as PBShaderExp);
      }
    );
  }
  /** Converts a hash3 node to IR */
  private hash3(node: Hash1Node, output: number): IRExpression {
    const params: IRExpression[] = [];
    const input = node.inputs[0];
    ASSERT(!!input.inputNode);
    const type = input.inputNode.getOutputType(input.inputId!);
    ASSERT(type === 'float' || type === 'vec2' || type === 'vec3');
    params.push(this.ir(input)!);
    return this.getOrCreateIRExpression(
      node,
      output,
      IRFunc,
      params,
      (pb: ProgramBuilder, ...params: (number | boolean | PBShaderExp)[]) => {
        const scope = pb.getCurrentScope() as PBInsideFunctionScope;
        const seed = params[0] as number | PBShaderExp;
        return type === 'float'
          ? hash13(scope, seed)
          : type === 'vec2'
            ? hash23(scope, seed as PBShaderExp)
            : hash33(scope, seed as PBShaderExp);
      }
    );
  }
  /** Converts a simple noise node to IR */
  private simplexNoise2d(node: SimplexNoise2DNode, output: number): IRExpression {
    const params: IRExpression[] = [];
    for (const input of node.inputs) {
      if (input.inputNode) {
        params.push(this.ir(input)!);
      }
    }
    return this.getOrCreateIRExpression(
      node,
      output,
      IRFunc,
      params,
      (pb: ProgramBuilder, ...params: (number | boolean | PBShaderExp)[]) => {
        pb.func(node.toString(), [pb.vec2('uv'), pb.float('scale')], function () {
          this.$l.t = pb.float(0);
          let freq = 1;
          let amp = 0.5 * 0.5 * 0.5;
          this.t = pb.add(this.t, pb.mul(valueNoise(this, pb.mul(this.uv, this.scale, 1 / freq)), amp));
          freq *= 2;
          amp *= 2;
          this.t = pb.add(this.t, pb.mul(valueNoise(this, pb.mul(this.uv, this.scale, 1 / freq)), amp));
          freq *= 2;
          amp *= 2;
          this.t = pb.add(this.t, pb.mul(valueNoise(this, pb.mul(this.uv, this.scale, 1 / freq)), amp));
          this.$return(this.t);
        });
        return pb.getGlobalScope()[node.toString()](params[0], params[1]);
      }
    );
  }
  /** Converts a perlin noise node to IR */
  private perlinNoise2d(node: SimplexNoise2DNode, output: number): IRExpression {
    const params: IRExpression[] = [];
    for (const input of node.inputs) {
      if (input.inputNode) {
        params.push(this.ir(input)!);
      }
    }
    return this.getOrCreateIRExpression(
      node,
      output,
      IRFunc,
      params,
      (pb: ProgramBuilder, ...params: (number | boolean | PBShaderExp)[]) => {
        pb.func('Z_perlinNoise2dDir', [pb.vec2('uv')], function () {
          this.$l.p = pb.mod(this.uv, pb.vec2(289));
          this.$l.x = pb.add(pb.mod(pb.mul(pb.add(pb.mul(this.p.x, 34), 1), this.p.x), 289), this.p.y);
          this.x = pb.mod(pb.mul(pb.add(pb.mul(this.x, 34), 1), this.x), 289);
          this.x = pb.sub(pb.mul(pb.fract(pb.div(this.x, 41)), 2), 1);
          this.$return(
            pb.normalize(pb.vec2(pb.sub(this.x, pb.floor(pb.add(this.x, 0.5))), pb.sub(pb.abs(this.x), 0.5)))
          );
        });
        pb.func('Z_perlinNoise2dImpl', [pb.vec2('uv')], function () {
          this.$l.i = pb.floor(this.uv);
          this.$l.f = pb.fract(this.uv);
          this.$l.r00 = pb.dot(this.Z_perlinNoise2dDir(this.i), this.f);
          this.$l.r01 = pb.dot(
            this.Z_perlinNoise2dDir(pb.add(this.i, pb.vec2(0, 1))),
            pb.sub(this.f, pb.vec2(0, 1))
          );
          this.$l.r10 = pb.dot(
            this.Z_perlinNoise2dDir(pb.add(this.i, pb.vec2(1, 0))),
            pb.sub(this.f, pb.vec2(1, 0))
          );
          this.$l.r11 = pb.dot(
            this.Z_perlinNoise2dDir(pb.add(this.i, pb.vec2(1, 1))),
            pb.sub(this.f, pb.vec2(1, 1))
          );
          this.f = pb.mul(
            this.f,
            this.f,
            this.f,
            pb.add(pb.mul(this.f, pb.sub(pb.mul(this.f, 6), pb.vec2(15))), 10)
          );
          this.$return(
            pb.mix(pb.mix(this.r00, this.r01, this.f.y), pb.mix(this.r10, this.r11, this.f.y), this.f.x)
          );
        });
        pb.func(node.toString(), [pb.vec2('uv'), pb.float('scale')], function () {
          this.$return(pb.add(this.Z_perlinNoise2dImpl(pb.mul(this.uv, this.scale)), 0.5));
        });
        return pb.getGlobalScope()[node.toString()](params[0], params[1]);
      }
    );
  }
  /** Converts a function call node to IR */
  private functionCall(node: FunctionCallNode, output: number): IRExpression {
    const args = node.inputs.map((input) => {
      return this.ir(input)!;
    });
    return this.getOrCreateIRExpression(node, output, IRCallFunc, node, args);
  }
  /** Converts a scalar constant node to IR */
  private constantf(node: ConstantScalarNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(
      node,
      output,
      IRConstantf,
      node.x,
      node.isUniform ? node.paramName : '',
      node.isUniform && node.useRange ? node.minValue : undefined,
      node.isUniform && node.useRange ? node.maxValue : undefined
    );
  }
  /** Converts a vector constant node to IR */
  private constantfv(
    node: ConstantVec2Node | ConstantVec3Node | ConstantVec4Node,
    output: number
  ): IRExpression {
    const value =
      node instanceof ConstantVec2Node
        ? [node.x, node.y]
        : node instanceof ConstantVec3Node
          ? [node.x, node.y, node.z]
          : [node.x, node.y, node.z, node.w];
    return this.getOrCreateIRExpression(
      node,
      output,
      IRConstantfv,
      value,
      node.isUniform ? node.paramName : '',
      `vec${value.length}`
    );
  }
  /** Converts a scalar boolean constant node to IR */
  private constantb(node: ConstantBooleanNode, output: number): IRExpression {
    return this.getOrCreateIRExpression(node, output, IRConstantb, node.x);
  }
  /** Converts a boolean vector constant node to IR */
  private constantbv(
    node: ConstantBVec2Node | ConstantBVec3Node | ConstantBVec4Node,
    output: number
  ): IRExpression {
    const value =
      node instanceof ConstantBVec2Node
        ? [node.x, node.y]
        : node instanceof ConstantBVec3Node
          ? [node.x, node.y, node.z]
          : [node.x, node.y, node.z, node.w];
    return this.getOrCreateIRExpression(node, output, IRConstantbv, value);
  }
  /** Converts a texture constant node to IR */
  private constantTexture(node: BaseTextureNode, output: number): IRConstantTexture {
    return this.getOrCreateIRExpression(
      node,
      output,
      class SharedIRConstantTextureProxy extends IRExpression {
        private readonly _shared: IRConstantTexture;
        constructor(shared: IRConstantTexture) {
          super();
          this._shared = shared;
        }
        create(pb: ProgramBuilder) {
          return this._shared.create(pb);
        }
        asUniformTexture() {
          return null;
        }
      },
      this.getOrCreateSharedTextureUniform(
        node.paramName,
        node.textureId,
        node.getOutputType(1),
        node.expose,
        node.sRGB,
        node.addressU,
        node.addressV,
        node.filterMin,
        node.filterMag,
        node.filterMip
      )
    ) as unknown as IRConstantTexture;
  }
  /** Converts a texture sample node to IR */
  private textureSample(node: TextureSampleNode, output: number): IRExpression {
    const tex = node.inputs[0].inputNode ? this.ir(node.inputs[0])! : this.textureSampleFallbackTexture(node);
    const coord = node.inputs[1].inputNode
      ? this.ir(node.inputs[1])!
      : (() => {
          this._behaviors.useVertexUV = true;
          return new IRInput((scope) => scope.zVertexUV);
        })();
    return this.getOrCreateIRExpression(node, output, IRSampleTexture, tex, coord, node.samplerType);
  }
  /** Converts a texture property node to IR */
  private textureProperty(node: TexturePropertyNode, output: number): IRExpression {
    const tex = this.ir(node.inputs[0])!;
    const func: (pb: ProgramBuilder, ...params: (number | boolean | PBShaderExp)[]) => PBShaderExp =
      node.property === 'TextureSize'
        ? (pb, ...params) => {
            const texture = params[0] as PBShaderExp;
            return pb.vec2(pb.textureDimensions(texture, 0));
          }
        : (pb, ...params) => {
            const texture = params[0] as PBShaderExp;
            return pb.div(pb.vec2(1), pb.vec2(pb.textureDimensions(texture, 0)));
          };
    return this.getOrCreateIRExpression(node, output, IRFunc, [tex], func);
  }
  private channelSDFMask(node: ChannelSDFMaskNode, output: number): IRExpression {
    const tex = node.inputs[0].inputNode
      ? this.ir(node.inputs[0])!
      : this.getOrCreateSharedTextureUniform(
          node.paramName,
          node.textureId,
          'tex2D',
          node.expose,
          node.sRGB,
          node.addressU,
          node.addressV,
          node.filterMin,
          node.filterMag,
          node.filterMip
        );
    const coord = node.inputs[1].inputNode
      ? this.ir(node.inputs[1])!
      : (() => {
          this._behaviors.useVertexUV = true;
          return new IRInput((scope) => scope.zVertexUV);
        })();
    const sizeOffset = node.inputs[2].inputNode
      ? this.ir(node.inputs[2])!
      : (node.inputs[2].defaultValue?.[0] ?? 0);
    const feather = node.inputs[3].inputNode
      ? this.ir(node.inputs[3])!
      : (node.inputs[3].defaultValue?.[0] ?? 0);
    const spread = node.inputs[4].inputNode
      ? this.ir(node.inputs[4])!
      : (node.inputs[4].defaultValue?.[0] ?? 16);
    const edgeCurve = node.inputs[5].inputNode
      ? this.ir(node.inputs[5])!
      : (node.inputs[5].defaultValue?.[0] ?? 1);
    const channelMask = node.inputs[6].inputNode
      ? this.ir(node.inputs[6])!
      : (node.inputs[6].defaultValue ?? [1, 0, 0, 0]);
    return this.getOrCreateIRExpression(
      node,
      output,
      IRChannelSDFMask,
      tex,
      coord,
      sizeOffset,
      feather,
      spread,
      edgeCurve,
      channelMask
    );
  }
  private morphBlur(node: MorphBlurNode, output: number): IRExpression {
    const tex = node.inputs[0].inputNode
      ? this.ir(node.inputs[0])!
      : this.getOrCreateSharedTextureUniform(
          node.paramName,
          node.textureId,
          'tex2D',
          node.expose,
          node.sRGB,
          node.addressU,
          node.addressV,
          node.filterMin,
          node.filterMag,
          node.filterMip
        );
    const coord = node.inputs[1].inputNode
      ? this.ir(node.inputs[1])!
      : (() => {
          this._behaviors.useVertexUV = true;
          return new IRInput((scope) => scope.zVertexUV);
        })();
    const morphRadius = node.inputs[2].inputNode
      ? this.ir(node.inputs[2])!
      : (node.inputs[2].defaultValue?.[0] ?? 0);
    const blurRadius = node.inputs[3].inputNode
      ? this.ir(node.inputs[3])!
      : (node.inputs[3].defaultValue?.[0] ?? 0);
    const channelMask = node.inputs[4].inputNode
      ? this.ir(node.inputs[4])!
      : (node.inputs[4].defaultValue ?? [1, 0, 0, 0]);
    return this.getOrCreateIRExpression(
      node,
      output,
      IRMorphBlur,
      tex,
      coord,
      morphRadius,
      blurRadius,
      channelMask
    );
  }
  /** Gets or creates fallback texture uniform expression for texture sample nodes */
  private textureSampleFallbackTexture(node: TextureSampleNode): IRConstantTexture {
    let ir = this._textureSampleFallbackMap.get(node);
    if (!ir) {
      ir = this.getOrCreateSharedTextureUniform(
        node.paramName,
        node.textureId,
        'tex2D',
        node.expose,
        node.sRGB,
        node.addressU,
        node.addressV,
        node.filterMin,
        node.filterMag,
        node.filterMip
      );
      this._textureSampleFallbackMap.set(node, ir);
    }
    return ir;
  }
}
