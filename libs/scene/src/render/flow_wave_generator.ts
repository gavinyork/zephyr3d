import type { AABB } from '@zephyr3d/base';
import { Disposable, Vector2 } from '@zephyr3d/base';
import type {
  AbstractDevice,
  BindGroup,
  PBGlobalScope,
  PBInsideFunctionScope,
  PBShaderExp
} from '@zephyr3d/device';
import type { WaveGenerator } from './wavegenerator';
import type { WaterFlowMap } from './water_flow';

/** Slope magnitude below which a normal counts as upright when its slopes are taken */
const FLOW_MIN_NORMAL_Y = 0.05;

/**
 * Carries the normals of the waves it wraps along the flow of the water: where the water flows,
 * the waves are evaluated twice, each time set back upstream by the distance the water has carried
 * them since that phase began, the two phases half a period apart and faded across so that neither
 * reset shows (Vlachos, "Water Flow in Portal 2", SIGGRAPH 2010). The slopes are blended so that
 * their variance holds through the fade, dividing by the root of the sum of the squared weights;
 * a plain blend would flatten the water halfway through each fade.
 *
 * Only the normals and the foam the waves make flow; the displacement of the vertices does not,
 * so the waves on a river should be small. Waves that travel on their own, such as waves aligned
 * with a wind, move at their own speed on top of the flow's: on a stream turning across the wind
 * they would cross it, so a river's waves should run every way alike. The flow is read from a
 * {@link WaterFlowMap}; where it holds none the waves are evaluated once, as they are. Wraps the
 * base generator, innermost, so that the foam field and the interaction field are evaluated where
 * they are.
 * @internal
 */
export class FlowWaveGenerator extends Disposable implements WaveGenerator {
  private readonly _base: WaveGenerator;
  private readonly _flowMap: WaterFlowMap;
  /** (clock in seconds, period in seconds) */
  private readonly _clock: Vector2;
  private _clockVersion: number;
  calcPrevVertexPosition?: WaveGenerator['calcPrevVertexPosition'];
  calcSurfaceCoverage?: WaveGenerator['calcSurfaceCoverage'];
  calcSheetThickness?: WaveGenerator['calcSheetThickness'];
  calcUnresolvedSlopeVariance?: WaveGenerator['calcUnresolvedSlopeVariance'];
  constructor(base: WaveGenerator, flowMap: WaterFlowMap) {
    super();
    this._base = base;
    this._flowMap = flowMap;
    this._clock = new Vector2(0, 2);
    this._clockVersion = 0;
    if (base.calcPrevVertexPosition) {
      this.calcPrevVertexPosition = base.calcPrevVertexPosition.bind(base);
    }
    if (base.calcSurfaceCoverage) {
      this.calcSurfaceCoverage = base.calcSurfaceCoverage.bind(base);
    }
    if (base.calcSheetThickness) {
      this.calcSheetThickness = base.calcSheetThickness.bind(base);
    }
    if (base.calcUnresolvedSlopeVariance) {
      this.calcUnresolvedSlopeVariance = base.calcUnresolvedSlopeVariance.bind(base);
    }
  }
  /** The generator whose waves flow */
  get base() {
    return this._base;
  }
  /** The flow map the waves flow along */
  get flowMap() {
    return this._flowMap;
  }
  get wind() {
    return this._base.wind;
  }
  /**
   * Seconds each phase of the waves flows before it is set back: longer stretches the waves
   * further where the flow changes, shorter shows the fade between the phases more often
   */
  get period() {
    return this._clock.y;
  }
  set period(val: number) {
    val = Math.max(0.1, val);
    if (val !== this._clock.y) {
      this._clock.y = val;
      this._clockVersion++;
    }
  }
  /** Sets the water's clock, every frame */
  setClock(timeInSeconds: number) {
    if (timeInSeconds !== this._clock.x) {
      this._clock.x = timeInSeconds;
      this._clockVersion++;
    }
  }
  clone() {
    const other = new FlowWaveGenerator(this._base.clone(), this._flowMap);
    other.period = this.period;
    return other as this;
  }
  get version() {
    return this._base.version + this._flowMap.version + this._clockVersion;
  }
  setupUniforms(scope: PBGlobalScope, uniformGroup: number) {
    const pb = scope.$builder;
    this._base.setupUniforms(scope, uniformGroup);
    this._flowMap.setupUniforms(scope, uniformGroup);
    scope.flWaveClock = pb.vec2().uniform(uniformGroup);
  }
  applyWaterBindGroup(bindGroup: BindGroup) {
    this._base.applyWaterBindGroup(bindGroup);
    this._flowMap.applyBindGroup(bindGroup);
    bindGroup.setValue('flWaveClock', this._clock);
  }
  calcVertexPositionAndNormal(
    scope: PBInsideFunctionScope,
    inPos: PBShaderExp,
    outPos: PBShaderExp,
    outNormal: PBShaderExp,
    vertexSpacing?: PBShaderExp
  ) {
    this._base.calcVertexPositionAndNormal(scope, inPos, outPos, outNormal, vertexSpacing);
  }
  calcFragmentNormal(scope: PBInsideFunctionScope, xz: PBShaderExp, vertexNormal: PBShaderExp) {
    const pb = scope.$builder;
    const that = this;
    pb.func('flCalcNormal', [pb.vec2('xz'), pb.vec3('vn')], function () {
      this.$l.flow = that._flowMap.velocity(this, this.xz);
      this.$l.normal = pb.vec3(0, 1, 0);
      this.$if(pb.lessThan(pb.dot(this.flow, this.flow), 1e-8), function () {
        this.normal = that._base.calcFragmentNormal(this, this.xz, this.vn);
      }).$else(function () {
        that.phases(this);
        this.$l.n1 = that._base.calcFragmentNormal(this, this.pos1, this.vn);
        this.$l.n2 = that._base.calcFragmentNormal(this, this.pos2, this.vn);
        this.normal = that.blendNormals(this, this.n1, this.n2);
      });
      this.$return(this.normal);
    });
    return scope.flCalcNormal(xz, vertexNormal) as PBShaderExp;
  }
  calcFragmentNormalAndFoam(
    scope: PBInsideFunctionScope,
    xz: PBShaderExp,
    vertexNormal: PBShaderExp,
    foamFlow?: PBShaderExp,
    xzGrad?: PBShaderExp
  ): PBShaderExp {
    const pb = scope.$builder;
    const that = this;
    const params = [pb.vec2('xz'), pb.vec3('vn')];
    const args = [xz, vertexNormal];
    if (foamFlow) {
      params.push(pb.vec2('fflow').inout());
      args.push(foamFlow);
    }
    if (xzGrad) {
      params.push(pb.vec4('fp'));
      args.push(xzGrad);
    }
    const funcName = `flCalcNormalAndFoam${foamFlow ? 'S' : ''}${xzGrad ? 'F' : ''}`;
    pb.func(funcName, params, function () {
      this.$l.flow = that._flowMap.velocity(this, this.xz);
      if (foamFlow) {
        // The foam texture travels with the water too
        this.fflow = pb.add(this.fflow, this.flow);
      }
      const base = (s: PBInsideFunctionScope, at: PBShaderExp) =>
        that._base.calcFragmentNormalAndFoam(s, at, s.vn, undefined, xzGrad ? s.fp : undefined);
      this.$l.nf = pb.vec4(0, 1, 0, 0);
      this.$if(pb.lessThan(pb.dot(this.flow, this.flow), 1e-8), function () {
        this.nf = base(this, this.xz);
      }).$else(function () {
        that.phases(this);
        this.$l.n1 = base(this, this.pos1);
        this.$l.n2 = base(this, this.pos2);
        this.nf = pb.vec4(
          that.blendNormals(this, this.n1.xyz, this.n2.xyz),
          pb.add(pb.mul(this.n1.w, this.weights.x), pb.mul(this.n2.w, this.weights.y))
        );
      });
      this.$return(this.nf);
    });
    return scope[funcName](...args) as PBShaderExp;
  }
  calcClipmapTileAABB(minX: number, maxX: number, minZ: number, maxZ: number, y: number, outAABB: AABB) {
    this._base.calcClipmapTileAABB(minX, maxX, minZ, maxZ, y, outAABB);
  }
  /** The material steps the base generator and sets the clock; nothing to do here */
  update() {}
  getHash() {
    return `${this._base.getHash()}:FL`;
  }
  needUpdate() {
    return true;
  }
  isOk(device: AbstractDevice) {
    return this._base.isOk(device);
  }
  /**
   * From the locals `xz` and `flow`: the two phases' positions, set back upstream, in `pos1` and
   * `pos2`, and their weights in `weights`
   */
  private phases(scope: PBInsideFunctionScope) {
    const pb = scope.$builder;
    scope.$l.period = scope.flWaveClock.y;
    scope.$l.halfPeriod = pb.mul(scope.period, 0.5);
    scope.$l.offset1 = pb.mod(scope.flWaveClock.x, scope.period);
    scope.$l.offset2 = pb.mod(pb.add(scope.flWaveClock.x, scope.halfPeriod), scope.period);
    scope.$l.weight1 = pb.sub(1, pb.abs(pb.sub(pb.div(scope.offset1, scope.halfPeriod), 1)));
    scope.$l.weights = pb.vec2(scope.weight1, pb.sub(1, scope.weight1));
    scope.$l.pos1 = pb.sub(scope.xz, pb.mul(scope.flow, scope.offset1));
    scope.$l.pos2 = pb.sub(scope.xz, pb.mul(scope.flow, scope.offset2));
  }
  /** The two phases' normals blended by their slopes, the variance held through the fade */
  private blendNormals(scope: PBInsideFunctionScope, n1: PBShaderExp, n2: PBShaderExp) {
    const pb = scope.$builder;
    scope.$l.slope1 = pb.div(n1.xz, pb.max(n1.y, FLOW_MIN_NORMAL_Y));
    scope.$l.slope2 = pb.div(n2.xz, pb.max(n2.y, FLOW_MIN_NORMAL_Y));
    scope.$l.slope = pb.div(
      pb.add(pb.mul(scope.slope1, scope.weights.x), pb.mul(scope.slope2, scope.weights.y)),
      pb.max(pb.length(scope.weights), 1e-4)
    );
    return pb.normalize(pb.vec3(scope.slope.x, 1, scope.slope.y));
  }
}
