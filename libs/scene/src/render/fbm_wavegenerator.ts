import type { AABB, Immutable } from '@zephyr3d/base';
import { Disposable, Vector2 } from '@zephyr3d/base';
import type { WaveGenerator } from './wavegenerator';
import type { BindGroup, PBGlobalScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import { valueNoise } from '../shaders';

/**
 * FBM wave generator.
 * @public
 */
export class FBMWaveGenerator extends Disposable implements WaveGenerator {
  private _version: number;
  private readonly _windVelocity: Vector2;
  private _numOctaves: number;
  private _amplitude: number;
  private _frequency: number;
  private readonly _lacunarity: number;
  private readonly _gain: number;
  /** Clock of the water the waves were last updated by, in seconds. See {@link update}. */
  private _time: number;
  /**
   * Creates a new FBM wave generator.
   */
  constructor() {
    super();
    this._version = 0;
    this._time = 0;
    this._numOctaves = 4;
    this._windVelocity = new Vector2(0.1, 0);
    this._amplitude = 0.3;
    this._frequency = 3;
    this._lacunarity = 1.83;
    this._gain = 0.57;
  }
  clone() {
    const other = new FBMWaveGenerator();
    other.numOctaves = this.numOctaves;
    other.wind = this.wind;
    other.amplitude = this.amplitude;
    other.frequency = this.frequency;
    return other as this;
  }
  get version() {
    return this._version;
  }
  /** Number of octaves */
  get numOctaves() {
    return this._numOctaves;
  }
  set numOctaves(val) {
    if (val !== this.numOctaves) {
      this._numOctaves = val;
      this._version++;
    }
  }
  /** Wave amplitude */
  get amplitude() {
    return this._amplitude;
  }
  set amplitude(val) {
    if (val !== this._amplitude) {
      this._amplitude = val;
      this._version++;
    }
  }
  /** Wave frequency */
  get frequency() {
    return this._frequency;
  }
  set frequency(val) {
    if (val !== this._frequency) {
      this._frequency = val;
      this._version++;
    }
  }
  /** Wind velocity */
  get wind(): Immutable<Vector2> {
    return this._windVelocity;
  }
  set wind(val: Immutable<Vector2>) {
    if (!val.equalsTo(this._windVelocity)) {
      this._windVelocity.set(val);
      this._version++;
    }
  }
  /** @internal */
  private calcWaveNormal(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    time: PBShaderExp,
    windVelocity: PBShaderExp,
    amplitude: PBShaderExp,
    frequency: PBShaderExp,
    gain: PBShaderExp,
    lacunarity: PBShaderExp,
    numOctaves: PBShaderExp
  ) {
    const pb = scope.$builder;
    const funcName = 'calcWaveNormal';
    const that = this;
    pb.func(
      funcName,
      [
        pb.vec2('worldPos'),
        pb.float('time'),
        pb.vec2('windVelocity'),
        pb.float('amplitude'),
        pb.float('frequency'),
        pb.float('gain'),
        pb.float('lacunarity'),
        pb.int('numOctaves')
      ],
      function () {
        this.$l.epsilon = pb.float(0.1);
        this.$l.hr = that.calcWaveHeight(
          this,
          pb.add(this.worldPos, pb.vec2(this.epsilon, 0)),
          this.windVelocity,
          this.amplitude,
          this.frequency,
          this.gain,
          this.lacunarity,
          this.numOctaves
        );
        this.$l.hl = that.calcWaveHeight(
          this,
          pb.sub(this.worldPos, pb.vec2(this.epsilon, 0)),
          this.windVelocity,
          this.amplitude,
          this.frequency,
          this.gain,
          this.lacunarity,
          this.numOctaves
        );
        this.$l.hu = that.calcWaveHeight(
          this,
          pb.add(this.worldPos, pb.vec2(0, this.epsilon)),
          this.windVelocity,
          this.amplitude,
          this.frequency,
          this.gain,
          this.lacunarity,
          this.numOctaves
        );
        this.$l.hd = that.calcWaveHeight(
          this,
          pb.sub(this.worldPos, pb.vec2(0, this.epsilon)),
          this.windVelocity,
          this.amplitude,
          this.frequency,
          this.gain,
          this.lacunarity,
          this.numOctaves
        );
        this.$l.dHdx = pb.div(pb.sub(this.hr, this.hl), pb.mul(this.epsilon, 2));
        this.$l.dHdz = pb.div(pb.sub(this.hu, this.hd), pb.mul(this.epsilon, 2));
        this.$l.normal = pb.normalize(pb.vec3(pb.neg(this.dHdx), 1, pb.neg(this.dHdz)));
        this.$return(this.normal);
      }
    );
    return scope[funcName](
      worldPos,
      time,
      windVelocity,
      amplitude,
      frequency,
      gain,
      lacunarity,
      numOctaves
    ) as PBShaderExp;
  }
  /** @internal */
  private calcWaveHeight(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    windVelocity: PBShaderExp,
    amplitude: PBShaderExp,
    frequency: PBShaderExp,
    gain: PBShaderExp,
    lacunarity: PBShaderExp,
    numOctaves: PBShaderExp
  ) {
    const pb = scope.$builder;
    const funcName = 'calcWaveHeight';
    const that = this;
    pb.func(
      funcName,
      [
        pb.vec2('worldPos'),
        pb.vec2('windVelocity'),
        pb.float('amplitude'),
        pb.float('frequency'),
        pb.float('gain'),
        pb.float('lacunarity'),
        pb.int('numOctaves')
      ],
      function () {
        this.$l.windOffset = pb.mul(this.windVelocity, this.fbmTime);
        this.$l.height = that.fbm(
          this,
          pb.add(pb.mul(this.worldPos, 0.01), this.windOffset),
          this.frequency,
          this.gain,
          this.lacunarity,
          this.numOctaves
        );
        this.height = pb.add(
          this.height,
          pb.mul(
            0.3,
            that.fbm(
              this,
              pb.add(pb.mul(this.worldPos, 0.05), pb.mul(this.windOffset, 1.5)),
              this.frequency,
              this.gain,
              this.lacunarity,
              this.numOctaves
            )
          )
        );
        this.height = pb.add(
          this.height,
          pb.mul(
            0.1,
            that.fbm(
              this,
              pb.add(pb.mul(this.worldPos, 0.1), pb.mul(this.windOffset, 2)),
              this.frequency,
              this.gain,
              this.lacunarity,
              this.numOctaves
            )
          )
        );
        this.$return(pb.mul(this.height, this.amplitude));
      }
    );
    return scope[funcName](
      worldPos,
      windVelocity,
      amplitude,
      frequency,
      gain,
      lacunarity,
      numOctaves
    ) as PBShaderExp;
  }
  /** @internal */
  private fbm(
    scope: PBInsideFunctionScope,
    st: PBShaderExp,
    frequency: PBShaderExp,
    gain: PBShaderExp,
    lacunarity: PBShaderExp,
    numOctaves: PBShaderExp
  ) {
    const pb = scope.$builder;
    const funcName = 'FBM';
    pb.func(
      funcName,
      [pb.vec2('st'), pb.float('frequency'), pb.float('gain'), pb.float('lacunarity'), pb.int('numOctaves')],
      function () {
        this.$l.m2 = pb.mat2(0.8, 0.6, -0.6, 0.8);
        this.$l.p = this.st; //pb.mul(this.st, 0.05);
        this.$l.a = pb.float(0);
        this.$l.b = pb.float(1);
        this.$l.c = pb.float(0);
        this.$for(pb.int('i'), 0, this.numOctaves, function () {
          this.$l.n = pb.sub(valueNoise(this, this.p), 0.5);
          this.a = pb.add(this.a, pb.mul(this.n, this.b));
          this.c = pb.add(this.c, this.b);
          this.b = pb.mul(this.b, this.gain);
          this.p = pb.mul(this.m2, this.p, this.frequency);
        });
        this.$return(pb.div(this.a, this.c));
      }
    );
    return scope[funcName](st, frequency, gain, lacunarity, numOctaves) as PBShaderExp;
  }
  /**
   * {@inheritDoc WaveGenerator.update}
   *
   * The waves drift on this clock, the water's own, so its animation speed
   * scales and pauses them.
   */
  update(timeInSeconds: number) {
    if (timeInSeconds !== this._time) {
      this._time = timeInSeconds;
      this._version++;
    }
  }
  /** {@inheritDoc WaveGenerator.needUpdate} */
  needUpdate() {
    // For the water's clock
    return true;
  }
  /** {@inheritDoc WaveGenerator.calcClipmapTileAABB} */
  calcClipmapTileAABB(minX: number, maxX: number, minZ: number, maxZ: number, y: number, outAABB: AABB) {
    const maxHeight = 1.5 * this._amplitude;
    outAABB.minPoint.setXYZ(minX, y - maxHeight, minZ);
    outAABB.maxPoint.setXYZ(maxX, y + maxHeight, maxZ);
  }
  /** {@inheritDoc WaveGenerator.calcFragmentNormal} */
  calcFragmentNormal(scope: PBInsideFunctionScope, xz: PBShaderExp, _vertexNormal: PBShaderExp) {
    const pb = scope.$builder;
    const that = this;
    pb.func('calcFragmentNormal', [pb.vec2('xz')], function () {
      this.$l.normal = that.calcWaveNormal(
        this,
        this.xz,
        this.fbmTime,
        this.windVelocity,
        this.waveAmplitude,
        this.waveFrequency,
        this.waveGain,
        this.waveLacunarity,
        this.numOctaves
      );
      this.$return(this.normal);
    });
    return scope.calcFragmentNormal(xz) as PBShaderExp;
  }
  /** {@inheritDoc WaveGenerator.calcFragmentNormalAndFoam} */
  calcFragmentNormalAndFoam(scope: PBInsideFunctionScope, xz: PBShaderExp, _vertexNormal: PBShaderExp) {
    return scope.$builder.vec4(this.calcFragmentNormal(scope, xz, _vertexNormal), 0);
  }
  /** {@inheritDoc WaveGenerator.setupUniforms} */
  setupUniforms(scope: PBGlobalScope, uniformGroup: number) {
    const pb = scope.$builder;
    scope.numOctaves = pb.int().uniform(uniformGroup);
    scope.windVelocity = pb.vec2().uniform(uniformGroup);
    scope.waveAmplitude = pb.float().uniform(uniformGroup);
    scope.waveFrequency = pb.float().uniform(uniformGroup);
    scope.waveGain = pb.float().uniform(uniformGroup);
    scope.waveLacunarity = pb.float().uniform(uniformGroup);
    /** The water's clock, in seconds */
    scope.fbmTime = pb.float().uniform(uniformGroup);
  }
  /** @internal */
  private calcNormalAndPos(
    scope: PBInsideFunctionScope,
    inPos: PBShaderExp,
    outPos: PBShaderExp,
    outNormal: PBShaderExp
  ) {
    const pb = scope.$builder;
    const that = this;
    pb.func(
      'calcPositionAndNormal',
      [pb.vec3('inPos'), pb.vec3('outPos').out(), pb.vec3('outNormal').out()],
      function () {
        this.outNormal = that.calcWaveNormal(
          this,
          this.inPos.xz,
          this.fbmTime,
          this.windVelocity,
          this.waveAmplitude,
          this.waveFrequency,
          this.waveGain,
          this.waveLacunarity,
          this.numOctaves
        );
        this.$l.h = that.calcWaveHeight(
          this,
          this.inPos.xz,
          this.windVelocity,
          this.waveAmplitude,
          this.waveFrequency,
          this.waveGain,
          this.waveLacunarity,
          this.numOctaves
        );
        this.outPos = pb.add(this.inPos, pb.vec3(0, this.h, 0));
      }
    );
    scope.calcPositionAndNormal(inPos, outPos, outNormal);
  }
  /** {@inheritDoc WaveGenerator.calcVertexPositionAndNormal} */
  calcVertexPositionAndNormal(
    scope: PBInsideFunctionScope,
    inPos: PBShaderExp,
    outPos: PBShaderExp,
    outNormal: PBShaderExp
  ) {
    this.calcNormalAndPos(scope, inPos, outPos, outNormal);
  }
  /** {@inheritDoc WaveGenerator.applyWaterBindGroup} */
  applyWaterBindGroup(bindGroup: BindGroup) {
    bindGroup.setValue('numOctaves', this._numOctaves);
    bindGroup.setValue('windVelocity', this._windVelocity);
    bindGroup.setValue('waveAmplitude', this._amplitude);
    bindGroup.setValue('waveFrequency', this._frequency);
    bindGroup.setValue('waveGain', this._gain);
    bindGroup.setValue('waveLacunarity', this._lacunarity);
    bindGroup.setValue('fbmTime', this._time);
  }
  /** {@inheritDoc WaveGenerator.isOk} */
  isOk() {
    return true;
  }
  /** {@inheritDoc WaveGenerator.getHash} */
  getHash() {
    return 'FBMWaveGenerator';
  }
}
