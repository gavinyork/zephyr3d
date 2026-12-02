import { Disposable, PRNG, type AABB } from '@zephyr3d/base';
import type { WaveGenerator } from './wavegenerator';
import type { BindGroup, PBGlobalScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import { MAX_GERSTNER_WAVE_COUNT } from '../values';

/**
 * Gerstner wave generator.
 * @public
 */
export class GerstnerWaveGenerator extends Disposable implements WaveGenerator {
  private _version: number;
  private _waveParams: Float32Array<ArrayBuffer>;
  private _numWaves: number;
  private _rand: PRNG;
  private readonly _foamParams: Float32Array<ArrayBuffer>;
  /** Clock of the water the waves were last updated by, in seconds. See {@link update}. */
  private _time: number;
  /**
   * Creates a new Gerstner wave generator.
   */
  constructor(randomSeed = 0) {
    super();
    this._waveParams = new Float32Array(8 * MAX_GERSTNER_WAVE_COUNT);
    this._rand = new PRNG(randomSeed);
    this.randomWave(0);
    this.randomWave(1);
    this.randomWave(2);
    this.randomWave(3);
    this._numWaves = 4;
    this._version = 0;
    this._time = 0;
    // Same defaults as the FFT generator.
    this._foamParams = new Float32Array([1.2, 7.2]);
  }
  /** @internal */
  static randomWaveData(rand: PRNG, array: Float32Array, offset: number) {
    array[offset + 0] = rand.get() * Math.PI * 2;
    array[offset + 1] = rand.get() * 0.5 + 0.5;
    // Each wave its own height now; a quarter of what four used to share
    array[offset + 2] = rand.get() * 0.025;
    array[offset + 3] = rand.get() * 10;
    array[offset + 4] = rand.get() * 100 - 50;
    array[offset + 5] = 0;
    array[offset + 6] = rand.get() * 100 - 50;
    array[offset + 7] = 0;
  }
  /** @internal */
  setRaw(data: Float32Array, index: number) {
    this._waveParams.set(data, index * 8);
  }
  clone() {
    const other = new GerstnerWaveGenerator();
    other.numWaves = this.numWaves;
    other._waveParams.set(this._waveParams);
    other._foamParams.set(this._foamParams);
    return other as this;
  }
  get rand() {
    return this._rand;
  }
  get version() {
    return this._version;
  }
  /** Gets the number of waves. */
  get numWaves() {
    return this._numWaves;
  }
  set numWaves(val) {
    if (!Number.isInteger(val) || val <= 0 || val > MAX_GERSTNER_WAVE_COUNT) {
      console.error(`Invalid wave number: ${val}`);
      return;
    }
    if (val !== this._numWaves) {
      for (let i = this._numWaves; i < val; i++) {
        this.randomWave(i);
      }
      this._numWaves = val;
      this._version++;
    }
  }
  /** Delete wave at index */
  deleteWave(index: number) {
    if (index < 0 || index >= this._numWaves) {
      return;
    }
    for (let i = index; i < this._numWaves - 1; i++) {
      for (let j = 0; j < 8; j++) {
        this._waveParams[i * 8 + j] = this._waveParams[(i + 1) * 8 + j];
      }
    }
    this._numWaves--;
    this._version++;
  }
  /** Insert a wave slot at index, shifting the subsequent waves up */
  insertWave(index: number) {
    // Bounded by the parameter buffer; the shader reads this many slots.
    if (this._numWaves >= MAX_GERSTNER_WAVE_COUNT) {
      return;
    }
    // Shift from the tail backwards so the gap opens at `index`. The new slot
    // gets a random valid wave: a zero wavelength makes `w = 2*PI / length`
    // infinite and drives the vertex shader into NaN.
    for (let i = this._numWaves - 1; i >= index; i--) {
      for (let j = 0; j < 8; j++) {
        this._waveParams[(i + 1) * 8 + j] = this._waveParams[i * 8 + j];
      }
    }
    this.randomWave(index);
    this._numWaves++;
    this._version++;
  }
  /**
   * Sets the angle of the wave direction in radians.
   * @param waveIndex - index of the wave to set.
   * @param angle - angle of the wave direction in radians.
   */
  setWaveDirection(waveIndex: number, angle: number) {
    if (waveIndex < MAX_GERSTNER_WAVE_COUNT) {
      this._waveParams[waveIndex * 8 + 0] = angle;
      this._version++;
    }
  }
  /**
   * Gets the angle of the wave direction in radians.
   * @param waveIndex - index of the wave to get.
   * @returns Angle of the wave direction in radians.
   */
  getWaveDirection(waveIndex: number) {
    return waveIndex < MAX_GERSTNER_WAVE_COUNT ? this._waveParams[waveIndex * 8 + 0] : 0;
  }
  /**
   * Sets the steepness of the wave.
   * @param waveIndex - index of the wave to set.
   * @param steepness - Steepness of the wave.
   */
  setWaveSteepness(waveIndex: number, steepness: number) {
    if (waveIndex < MAX_GERSTNER_WAVE_COUNT) {
      this._waveParams[waveIndex * 8 + 1] = steepness;
      this._version++;
    }
  }
  /**
   * Gets the steepness of the wave.
   * @param waveIndex - index of the wave to set.
   * @returns Steepness of the wave.
   */
  getWaveSteepness(waveIndex: number) {
    return waveIndex < MAX_GERSTNER_WAVE_COUNT ? this._waveParams[waveIndex * 8 + 1] : 0;
  }
  /**
   * Sets the amplitude of the wave: the height of its crest above the rest
   * level, in meters. The waves add up, so the surface can reach the sum of
   * their amplitudes; 0 turns the wave off.
   * @param waveIndex - index of the wave to set.
   * @param val - Amplitude of the wave.
   */
  setWaveAmplitude(waveIndex: number, val: number) {
    if (waveIndex < MAX_GERSTNER_WAVE_COUNT) {
      this._waveParams[waveIndex * 8 + 2] = val;
      this._version++;
    }
  }
  /**
   * Gets the amplitude of the wave.
   * @param waveIndex - index of the wave to set.
   * @returns Amplitude of the wave.
   */
  getWaveAmplitude(waveIndex: number) {
    return waveIndex < MAX_GERSTNER_WAVE_COUNT ? this._waveParams[waveIndex * 8 + 2] : 0;
  }
  /**
   * Sets the length of the wave.
   * @param waveIndex - index of the wave to set.
   * @param val - Length of the wave.
   */
  setWaveLength(waveIndex: number, val: number) {
    if (waveIndex < MAX_GERSTNER_WAVE_COUNT) {
      this._waveParams[waveIndex * 8 + 3] = val;
      this._version++;
    }
  }
  /**
   * Gets the length of the wave.
   * @param waveIndex - index of the wave to set.
   * @returns Length of the wave.
   */
  getWaveLength(waveIndex: number) {
    return waveIndex < MAX_GERSTNER_WAVE_COUNT ? this._waveParams[waveIndex * 8 + 3] : 0;
  }
  /**
   * Query if the wave is an omni-directional wave.
   * @param waveIndex - index of the wave to set.
   * @returns true if the wave is an omni-directional wave, false otherwise.
   */
  isOmniWave(waveIndex: number) {
    return waveIndex < MAX_GERSTNER_WAVE_COUNT ? this._waveParams[waveIndex * 8 + 7] !== 0 : false;
  }
  /**
   * Sets whether the wave is an omni-directional wave.
   * @param waveIndex - index of the wave to set.
   * @param isOmni - true if the wave is an omni-directional wave, false otherwise.
   */
  setOmniWave(waveIndex: number, isOmni: boolean) {
    if (waveIndex < MAX_GERSTNER_WAVE_COUNT) {
      this._waveParams[waveIndex * 8 + 7] = isOmni ? 1 : 0;
      this._version++;
    }
  }
  /** Gets the foam width. */
  get foamWidth() {
    return this._foamParams[0];
  }
  set foamWidth(val) {
    if (val !== this._foamParams[0]) {
      this._foamParams[0] = val;
      this._version++;
    }
  }
  /** Gets the foam contrast. */
  get foamContrast() {
    return this._foamParams[1];
  }
  set foamContrast(val) {
    if (val !== this._foamParams[1]) {
      this._foamParams[1] = val;
      this._version++;
    }
  }
  /**
   * Gets the X coordinate of the wave origin if it is an omni-directional wave.
   * @param waveIndex - index of the wave to set.
   * @returns X coordinate of the wave origin if it is an omni-directional wave, 0 otherwise.
   */
  getOriginX(waveIndex: number) {
    return waveIndex < MAX_GERSTNER_WAVE_COUNT ? this._waveParams[waveIndex * 8 + 4] : 0;
  }
  /**
   * Gets the Z coordinate of the wave origin if it is an omni-directional wave.
   * @param waveIndex - index of the wave to set.
   * @returns Z coordinate of the wave origin if it is an omni-directional wave, 0 otherwise.
   */
  getOriginZ(waveIndex: number) {
    return waveIndex < MAX_GERSTNER_WAVE_COUNT ? this._waveParams[waveIndex * 8 + 6] : 0;
  }
  /**
   * Sets the X and Z coordinates of the wave origin if it is an omni-directional wave.
   * @param waveIndex - index of the wave to set.
   * @param x - X coordinate of the wave origin
   * @param z - Z coordinate of the wave origin
   */
  setOrigin(waveIndex: number, x: number, z: number) {
    if (waveIndex < MAX_GERSTNER_WAVE_COUNT) {
      this._waveParams[waveIndex * 8 + 4] = x;
      this._waveParams[waveIndex * 8 + 6] = z;
      this._version++;
    }
  }
  /** @internal */
  randomWave(i: number) {
    GerstnerWaveGenerator.randomWaveData(this._rand, this._waveParams, i * 8);
  }
  /**
   * {@inheritDoc WaveGenerator.update}
   *
   * The waves travel on this clock, the water's own, so its animation speed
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
    // The waves add up: crests and troughs reach the sum of the amplitudes, and
    // the sideways displacement the sum of steepness / (wave number * waves)
    let height = 0;
    let reach = 0;
    for (let i = 0; i < this._numWaves; i++) {
      const amplitude = this._waveParams[i * 8 + 2];
      if (amplitude > 0) {
        const waveNumber = Math.max(0.001, (Math.PI * 2) / this._waveParams[i * 8 + 3]);
        height += amplitude;
        reach += Math.abs(this._waveParams[i * 8 + 1]) / (waveNumber * this._numWaves);
      }
    }
    outAABB.minPoint.setXYZ(minX - reach, y - height, minZ - reach);
    outAABB.maxPoint.setXYZ(maxX + reach, y + height, maxZ + reach);
  }
  /** {@inheritDoc WaveGenerator.calcFragmentNormal} */
  calcFragmentNormal(scope: PBInsideFunctionScope, xz: PBShaderExp, _vertexNormal: PBShaderExp) {
    const pb = scope.$builder;
    const that = this;
    pb.func('calcFragmentNormal', [pb.vec2('xz')], function () {
      this.$l.inPos = pb.vec3(this.xz.x, 0, this.xz.y);
      this.$l.outPos = pb.vec3();
      this.$l.outNormal = pb.vec3();
      that.calcNormalAndPos(this, this.inPos, this.outPos, this.outNormal);
      this.$return(this.outNormal);
    });
    return scope.calcFragmentNormal(xz) as PBShaderExp;
  }
  /** {@inheritDoc WaveGenerator.calcFragmentNormalAndFoam} */
  calcFragmentNormalAndFoam(scope: PBInsideFunctionScope, xz: PBShaderExp, _vertexNormal: PBShaderExp) {
    const pb = scope.$builder;
    const that = this;
    pb.func('calcNormalAndFoam', [pb.vec2('xz')], function () {
      this.$l.inPos = pb.vec3(this.xz.x, 0, this.xz.y);
      this.$l.outPos = pb.vec3();
      this.$l.outNormal = pb.vec3(0, 1, 0);
      // Horizontal-gradient terms summed over the waves, for det(I + J), the
      // fold signal the foam is derived from (same as the FFT generator).
      this.$l.dxdx = pb.float(0);
      this.$l.dzdz = pb.float(0);
      this.$l.dxdz = pb.float(0);
      this.$for(pb.float('i'), 0, this.numWaves, function () {
        this.$l.waveNormal = pb.vec3();
        this.$l.waveDxdx = pb.float();
        this.$l.waveDzdz = pb.float();
        this.$l.waveDxdz = pb.float();
        this.$l.wavePos = that.gerstnerWave(
          this,
          this.waveParams.at(pb.mul(this.i, 2)),
          this.waveParams.at(pb.add(pb.mul(this.i, 2), 1)),
          this.inPos,
          this.waveNormal,
          this.waveDxdx,
          this.waveDzdz,
          this.waveDxdz
        );
        this.outPos = pb.add(this.outPos, this.wavePos);
        this.outNormal = pb.add(this.outNormal, this.waveNormal);
        this.dxdx = pb.add(this.dxdx, this.waveDxdx);
        this.dzdz = pb.add(this.dzdz, this.waveDzdz);
        this.dxdz = pb.add(this.dxdz, this.waveDxdz);
      });
      // Jacobian determinant of the horizontal displacement, det(I + J); below
      // the foamParams.x threshold the surface folds and foam ramps in.
      this.$l.val = pb.sub(pb.mul(pb.add(1, this.dxdx), pb.add(1, this.dzdz)), pb.mul(this.dxdz, this.dxdz));
      this.$l.foam = pb.abs(
        pb.pow(pb.neg(pb.min(0, pb.sub(this.val, this.foamParams.x))), this.foamParams.y)
      );
      this.$return(pb.vec4(pb.normalize(this.outNormal), this.foam));
    });
    return scope.calcNormalAndFoam(xz) as PBShaderExp;
  }
  /** {@inheritDoc WaveGenerator.setupUniforms} */
  setupUniforms(scope: PBGlobalScope, uniformGroup: number) {
    const pb = scope.$builder;
    scope.numWaves = pb.float().uniform(uniformGroup);
    scope.waveParams = pb.vec4[MAX_GERSTNER_WAVE_COUNT * 2]().uniform(uniformGroup);
    scope.foamParams = pb.vec2().uniform(uniformGroup);
    /** The water's clock, in seconds */
    scope.gerstnerTime = pb.float().uniform(uniformGroup);
  }
  /** @internal */
  private gerstnerWave(
    scope: PBInsideFunctionScope,
    waveParam: PBShaderExp,
    omniParam: PBShaderExp,
    inPos: PBShaderExp,
    outNormal: PBShaderExp,
    outDxdx: PBShaderExp,
    outDzdz: PBShaderExp,
    outDxdz: PBShaderExp
  ) {
    const pb = scope.$builder;
    pb.func(
      'gerstnerWave',
      [
        pb.vec4('waveParam'),
        pb.vec4('omniParam'),
        pb.vec3('inPos'),
        pb.vec3('outNormal').out(),
        pb.float('outDxdx').out(),
        pb.float('outDzdz').out(),
        pb.float('outDxdz').out()
      ],
      function () {
        this.$l.amplitude = pb.max(this.waveParam.z, 0);
        this.$l.wavelength = this.waveParam.w;
        this.$l.omniPos = this.omniParam.xz;
        this.$l.omni = this.omniParam.w;
        this.$l.direction = pb.vec2(pb.sin(this.waveParam.x), pb.cos(this.waveParam.x));
        this.$l.w = pb.max(0.001, pb.div(Math.PI * 2, this.wavelength));
        this.$l.wSpeed = pb.sqrt(pb.mul(9.8, this.w));
        this.$l.peak = this.waveParam.y;
        // The steepness of the GPU Gems form, Q / (w A N), only ever appears
        // times the amplitude, which cancels: taken as qa = Q / (w N) and
        // qwa = Q / N, no amplitude is divided by, so any is allowed down to 0.
        this.$l.qa = pb.div(this.peak, pb.mul(this.w, this.numWaves));
        this.$l.qwa = pb.div(this.peak, this.numWaves);
        // The steepness terms do not scale with the amplitude, so a wave of none
        // would still move the surface sideways and fold it: switched off with it.
        this.$l.on = pb.clamp(pb.mul(this.amplitude, 10000), 0, 1);
        this.$l.dirWaveInput = pb.mul(this.direction, pb.sub(1, this.omni));
        this.$l.omniWaveInput = pb.mul(pb.sub(this.inPos.xz, this.omniPos), this.omni);
        this.$l.windDir = pb.normalize(pb.add(this.dirWaveInput, this.omniWaveInput));
        this.$l.dir = pb.dot(this.windDir, pb.sub(this.inPos.xz, pb.mul(this.omniPos, this.omni)));
        this.$l.calc = pb.sub(pb.mul(this.dir, this.w), pb.mul(this.wSpeed, this.gerstnerTime));
        this.$l.cosCalc = pb.cos(this.calc);
        this.$l.sinCalc = pb.sin(this.calc);
        this.$l.waveXZ = pb.mul(this.windDir.xy, this.qa, this.cosCalc, this.on);
        this.$l.waveY = pb.mul(this.sinCalc, this.amplitude);
        this.$l.wave = pb.vec3(this.waveXZ.x, this.waveY, this.waveXZ.y);
        this.$l.wa = pb.mul(this.w, this.amplitude);
        // Horizontal gradient of the displacement `windDir.xy * qa * cos`: the
        // outer product of `windDir.xy` with itself scaled by `-qwa * sin`. At a
        // crest the surface is compressed, pushing det(I + J) down.
        this.$l.jac = pb.neg(pb.mul(this.qwa, this.sinCalc, this.on));
        // This wave's terms of the GPU Gems normal, (-dy/dx, -(Q / N) sin, -dy/dz):
        // the slopes of its height and the tilt of its sideways displacement.
        // The callers start the sum from (0, 1, 0) and normalize it.
        this.$l.slope = pb.neg(pb.mul(this.windDir.xy, this.wa, this.cosCalc));
        this.outNormal = pb.vec3(this.slope.x, this.jac, this.slope.y);
        this.outDxdx = pb.mul(this.jac, this.windDir.x, this.windDir.x);
        this.outDzdz = pb.mul(this.jac, this.windDir.y, this.windDir.y);
        this.outDxdz = pb.mul(this.jac, this.windDir.x, this.windDir.y);
        this.$return(this.wave);
      }
    );
    return scope.gerstnerWave(
      waveParam,
      omniParam,
      inPos,
      outNormal,
      outDxdx,
      outDzdz,
      outDxdz
    ) as PBShaderExp;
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
        this.outPos = this.inPos;
        this.outNormal = pb.vec3(0, 1, 0);
        this.$for(pb.float('i'), 0, this.numWaves, function () {
          this.$l.waveNormal = pb.vec3();
          this.$l.waveDxdx = pb.float();
          this.$l.waveDzdz = pb.float();
          this.$l.waveDxdz = pb.float();
          this.$l.wavePos = that.gerstnerWave(
            this,
            this.waveParams.at(pb.mul(this.i, 2)),
            this.waveParams.at(pb.add(pb.mul(this.i, 2), 1)),
            this.inPos,
            this.waveNormal,
            this.waveDxdx,
            this.waveDzdz,
            this.waveDxdz
          );
          this.outPos = pb.add(this.outPos, this.wavePos);
          this.outNormal = pb.add(this.outNormal, this.waveNormal);
        });
        this.outNormal = pb.normalize(this.outNormal);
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
    bindGroup.setValue('numWaves', this._numWaves);
    bindGroup.setValue('waveParams', this._waveParams);
    bindGroup.setValue('foamParams', this._foamParams);
    bindGroup.setValue('gerstnerTime', this._time);
  }
  /** {@inheritDoc WaveGenerator.isOk} */
  isOk() {
    return true;
  }
  /** {@inheritDoc WaveGenerator.getHash} */
  getHash() {
    return 'GerstnerWaveGenerator';
  }
}
