import type { Nullable } from '@zephyr3d/base';
import { Disposable, Vector3 } from '@zephyr3d/base';
import type { BindGroup, GPUProgram, Texture2DArray } from '@zephyr3d/device';
import type { Camera } from '../camera/camera';
import type { SceneNode } from './scene_node';
import type { Scene } from './scene';
import { getDevice } from '../app/api';
import { RenderGraphExecutor } from '../render/rendergraph/executor';

/** Most footprints the field carries at once, live ones included; the oldest give way. */
const MAX_FOOTPRINTS = 256;
/** Vec4 per footprint in the uniform array. */
const FOOTPRINT_VEC4S = 2;
const WORKGROUP_SIZE = 8;
/** Largest frame delta accepted, so a stall does not age every footprint at once. */
const MAX_FRAME_DELTA = 0.25;
/** A disturber leaves footprints this fraction of its radius apart along its path. */
const DROP_SPACING = 1 / 3;
/** A disturber moving further than this many radii in one frame has jumped: no trail between. */
const TELEPORT_RADII = 20;
/** Remaining fraction of the push at which a footprint counts as recovered and is dropped. */
const RECOVERED = 0.01;
const LN_RECOVERED = Math.log(1 / RECOVERED);

/**
 * How trampled grass stands back up once a {@link GrassDisturber} has passed.
 *
 * - `smooth`: the grass stands back up without swinging, quickly at first and slowing as it
 *   nears upright. With a {@link GrassInteraction.lingerTime} it first stays down for a while, as
 *   if crushed.
 * - `bounce`: the push fades under a damped wave, so the grass swings back past upright and
 *   settles in smaller and smaller swings, a trail rippling behind whoever walks through it.
 *
 * @public
 */
export type GrassRecoveryMode = 'smooth' | 'bounce';

/**
 * Something that pushes grass aside as it moves through it, such as a character.
 *
 * Follows a scene node and presses the grass within {@link radius} of it on the ground plane
 * away from it, every blade far enough for its middle to clear the footprint. While the node
 * moves it leaves footprints along its path, which recover after it has passed as
 * {@link GrassInteraction.recovery} says, so it leaves a trail. Disable it while the node is
 * off the ground, a jumping character for instance: the grass under it then starts to recover.
 *
 * @public
 */
export class GrassDisturber {
  /** Node the footprint follows, or null until {@link nodeId} has been resolved. */
  node: Nullable<SceneNode>;
  /**
   * Persistent id of the node the footprint follows, for a disturber loaded from a scene before
   * the node it refers to exists. Resolved against the scene on the next update; {@link node}
   * wins when both are set.
   */
  nodeId: string;
  /** Radius of the footprint in metres, about the node's origin on the ground plane. Scaled by the node. */
  radius: number;
  /** How far the grass is pushed, 1 for out of the footprint, less to leave it partly standing. */
  strength: number;
  /** Whether the disturber presses the grass. */
  enabled: boolean;
  /** Whether the disturber had a live footprint at the last update. @internal */
  _active: boolean;
  /** Footprint now: centre and radius, world XZ. @internal */
  _x: number;
  /** @internal */
  _z: number;
  /** @internal */
  _r: number;
  /** Footprint centre at the previous update. @internal */
  _px: number;
  /** @internal */
  _pz: number;
  /** Where the last footprint was left along the path. @internal */
  _dropX: number;
  /** @internal */
  _dropZ: number;
  /**
   * Creates a disturber.
   * @param node - Node the footprint follows.
   * @param radius - Radius of the footprint in metres.
   */
  constructor(node: Nullable<SceneNode> = null, radius = 0.3) {
    this.node = node;
    this.nodeId = '';
    this.radius = radius;
    this.strength = 1;
    this.enabled = true;
    this._active = false;
    this._x = 0;
    this._z = 0;
    this._r = 0;
    this._px = 0;
    this._pz = 0;
    this._dropX = 0;
    this._dropZ = 0;
  }
}

/**
 * How grass is pushed aside by things moving through it.
 *
 * Each {@link GrassDisturber} presses the grass inside its footprint away from its centre and,
 * as it moves, leaves footprints behind that recover over time, so the grass parts in front of
 * a character and closes behind it. The model follows the particle trails of Ghost of Tsushima
 * (Sucker Punch, "How stunning visual effects bring Ghost of Tsushima to life", PlayStation Blog,
 * 2021), each footprint's push shaped over time by how the grass recovers: by default the
 * recovery force and the collision strength of Jahrmann and Wimmer ("Responsive Real-Time Grass
 * Rendering for General 3D Scenes", I3D 2017), or the damped wave of Ghost of Tsushima, see
 * {@link GrassInteraction.recovery}.
 *
 * Every frame the footprints are drawn, for the current and the previous frame, into a field
 * around the camera: per texel the push direction and distance on the ground plane, which the
 * grass reads when it is placed. The push of a footprint at a point is how far the point lies
 * inside it, the translation that takes a blade out of the footprint (Jahrmann and Wimmer,
 * equation 15), times the footprint's strength at its age. Overlapping footprints add their
 * pushes up for the direction, and the strongest one gives the distance.
 *
 * The field is drawn by a compute shader and so works on WebGPU only, as does the grass that
 * reads it.
 *
 * @public
 */
export class GrassInteraction extends Disposable {
  private static _program: Nullable<GPUProgram> = null;
  private static readonly _cameraPos = new Vector3();
  private _enabled: boolean;
  private _recovery: GrassRecoveryMode;
  private _recoveryTime: number;
  private _bounceFrequency: number;
  private _lingerTime: number;
  private _size: number;
  private _resolution: number;
  private readonly _disturbers: GrassDisturber[];
  /** Footprints left behind, oldest first, in a ring of MAX_FOOTPRINTS. */
  private readonly _footX: Float64Array;
  private readonly _footZ: Float64Array;
  private readonly _footR: Float64Array;
  private readonly _footStrength: Float64Array;
  private readonly _footBirth: Float64Array;
  private _head: number;
  private _count: number;
  /** Seconds since the field was created, and the length of the last frame. */
  private _clock: number;
  private _dt: number;
  /** Frame of the last update, which drives the field once per frame. */
  private _updateFrame: number;
  /** (first world x, first world z, 1 / size, 1 when there is anything in the field) */
  private readonly _window: Float32Array<ArrayBuffer>;
  private readonly _footprints: Float32Array<ArrayBuffer>;
  /** (footprints, texel size, unused, unused) */
  private readonly _params: Float32Array<ArrayBuffer>;
  private _texture: Nullable<Texture2DArray>;
  private _bindGroup: Nullable<BindGroup>;
  /** Frame and window the field was last drawn for. */
  private _drawnFrame: number;
  private _drawnX: number;
  private _drawnZ: number;
  /** @internal */
  constructor() {
    super();
    this._enabled = true;
    this._recovery = 'smooth';
    this._recoveryTime = 1.5;
    this._bounceFrequency = 1;
    this._lingerTime = 0;
    this._size = 32;
    this._resolution = 256;
    this._disturbers = [];
    this._footX = new Float64Array(MAX_FOOTPRINTS);
    this._footZ = new Float64Array(MAX_FOOTPRINTS);
    this._footR = new Float64Array(MAX_FOOTPRINTS);
    this._footStrength = new Float64Array(MAX_FOOTPRINTS);
    this._footBirth = new Float64Array(MAX_FOOTPRINTS);
    this._head = 0;
    this._count = 0;
    this._clock = 0;
    this._dt = 0;
    this._updateFrame = -1;
    this._window = new Float32Array(4);
    this._footprints = new Float32Array(MAX_FOOTPRINTS * FOOTPRINT_VEC4S * 4);
    this._params = new Float32Array(4);
    this._texture = null;
    this._bindGroup = null;
    this._drawnFrame = -1;
    this._drawnX = 0;
    this._drawnZ = 0;
  }
  /** Whether grass is pushed by the disturbers. */
  get enabled() {
    return this._enabled;
  }
  set enabled(val: boolean) {
    this._enabled = !!val;
  }
  /** How trampled grass stands back up, see {@link GrassRecoveryMode}. */
  get recovery() {
    return this._recovery;
  }
  set recovery(val: GrassRecoveryMode) {
    this._recovery = val === 'bounce' ? 'bounce' : 'smooth';
  }
  /**
   * Seconds the grass takes to stand back up once a disturber has passed; after it has stopped
   * lingering, see {@link GrassInteraction.lingerTime}.
   */
  get recoveryTime() {
    return this._recoveryTime;
  }
  set recoveryTime(val: number) {
    this._recoveryTime = Math.max(0.05, val);
  }
  /** How many times a second the grass swings back and forth as it stands up, `bounce` recovery only. */
  get bounceFrequency() {
    return this._bounceFrequency;
  }
  set bounceFrequency(val: number) {
    this._bounceFrequency = Math.max(0, val);
  }
  /**
   * Seconds over which trampled grass stays down and then gathers pace to stand up, `smooth`
   * recovery only. 0, the default, makes it start standing up straight away.
   */
  get lingerTime() {
    return this._lingerTime;
  }
  set lingerTime(val: number) {
    this._lingerTime = Math.max(0, val);
  }
  /**
   * Width in metres of the square around the camera in which grass is pushed. Disturbers further
   * away still leave footprints, which push the grass when the camera comes closer.
   */
  get size() {
    return this._size;
  }
  set size(val: number) {
    this._size = Math.max(1, val);
  }
  /**
   * Texels across the field, a multiple of 8. The texel size, {@link size} over this, should be
   * well under the radius of the smallest disturber.
   */
  get resolution() {
    return this._resolution;
  }
  set resolution(val: number) {
    const res = Math.max(WORKGROUP_SIZE, Math.round(val / WORKGROUP_SIZE) * WORKGROUP_SIZE);
    if (res !== this._resolution) {
      this._resolution = res;
      this.releaseTexture();
    }
  }
  /** The disturbers pushing the grass. */
  get disturbers(): readonly GrassDisturber[] {
    return this._disturbers;
  }
  /**
   * Adds a disturber.
   * @param disturber - Disturber to add.
   * @returns The disturber added.
   */
  addDisturber(disturber: GrassDisturber) {
    if (!this._disturbers.includes(disturber)) {
      this._disturbers.push(disturber);
    }
    return disturber;
  }
  /**
   * Removes a disturber. The grass it was pressing starts to recover.
   * @param disturber - Disturber to remove.
   */
  removeDisturber(disturber: GrassDisturber) {
    const index = this._disturbers.indexOf(disturber);
    if (index >= 0) {
      this.release(disturber);
      this._disturbers.splice(index, 1);
    }
  }
  /**
   * Leaves a footprint that starts to recover straight away, for a one-off push such as a
   * landing or an explosion.
   * @param x - World X of its centre.
   * @param z - World Z of its centre.
   * @param radius - Radius in metres.
   * @param strength - How far the grass is pushed, 1 for out of the footprint.
   */
  addFootprint(x: number, z: number, radius: number, strength = 1) {
    this.drop(x, z, Math.max(0, radius), strength);
  }
  /**
   * Whether the field can be drawn on a device.
   * @param device - Device to check, the current one by default.
   */
  static isSupported(device = getDevice()) {
    return device.type === 'webgpu';
  }
  /**
   * The field drawn by the last {@link GrassInteraction.prepare} call: layer 0 for the current
   * frame and layer 1 for the previous one, each texel (push direction scaled by the pushes,
   * push distance, unused). Null where the field cannot be drawn.
   * @internal
   */
  get texture() {
    return this._texture;
  }
  /**
   * Where the field lies: (first world x, first world z, 1 / size, 1 when anything is pushed).
   * @internal
   */
  get window(): Float32Array<ArrayBuffer> {
    return this._window;
  }
  /**
   * Strength of a footprint's push at an age, 1 when it is left.
   * @param age - Seconds since the footprint was left.
   */
  strengthAt(age: number): number {
    if (age <= 0) {
      return 1;
    }
    const t = this._recoveryTime;
    if (this._recovery === 'bounce') {
      if (age >= t) {
        return 0;
      }
      // A damped wave, decaying to RECOVERED over the recovery time
      return Math.exp((-LN_RECOVERED * age) / t) * Math.cos(2 * Math.PI * this._bounceFrequency * age);
    }
    // Jahrmann and Wimmer, equations 1 to 3 with the recovery force alone: the blade's
    // displacement x recovers as dx/dt = -s * max(1 - eta, 0.1) * x, the collision strength eta
    // fading linearly as eta = max(eta0 - a * t, 0) (equation 2). Here eta0 = 1, a = 1 / linger
    // time, and the stiffness s brings an undamaged blade back to RECOVERED in the recovery time,
    // so x = exp(-s * K(age)), K the integral of max(1 - eta, 0.1); with no linger time, eta is 0
    // throughout and x = exp(-s * age).
    const k = this.recoveryIntegral(age);
    return k >= t ? 0 : Math.exp((-LN_RECOVERED * k) / t);
  }
  /** Seconds after which a footprint has recovered. */
  private lifetime() {
    const t = this._recoveryTime;
    if (this._recovery === 'bounce') {
      return t;
    }
    // Inverse of recoveryIntegral() at the recovery time
    const l = this._lingerTime;
    if (l <= 1e-6) {
      return t;
    }
    if (t <= 0.01 * l) {
      return t / 0.1;
    }
    if (t <= 0.505 * l) {
      return Math.sqrt(2 * l * (t - 0.005 * l));
    }
    return t + 0.495 * l;
  }
  /**
   * Integral over [0, age] of max(1 - eta, 0.1) with eta = max(1 - t / L, 0), L the linger time:
   * 0.1 while eta is over 0.9, then rising linearly to 1 at L.
   */
  private recoveryIntegral(age: number) {
    const l = this._lingerTime;
    if (l <= 1e-6) {
      return age;
    }
    if (age < 0.1 * l) {
      return 0.1 * age;
    }
    if (age < l) {
      return 0.005 * l + (age * age) / (2 * l);
    }
    return age - 0.495 * l;
  }
  /**
   * Moves the disturbers' footprints to where their nodes are and leaves footprints along their
   * paths. Called by the scene once a frame, after everything has moved.
   * @internal
   */
  update(scene: Scene, deltaSeconds: number) {
    const frame = getDevice().frameInfo.frameCounter;
    if (frame === this._updateFrame) {
      return;
    }
    this._updateFrame = frame;
    const dt = Number.isFinite(deltaSeconds) ? Math.max(0, Math.min(deltaSeconds, MAX_FRAME_DELTA)) : 0;
    this._dt = dt;
    this._clock += dt;
    // Forget the footprints that have recovered, which are the oldest
    const lifetime = this.lifetime();
    while (this._count > 0 && this._clock - this._footBirth[this._head] >= lifetime) {
      this._head = (this._head + 1) % MAX_FOOTPRINTS;
      this._count--;
    }
    for (const d of this._disturbers) {
      if (!d.node && d.nodeId) {
        d.node = scene.findNodeById(d.nodeId) ?? null;
      }
      const node = d.node;
      const live =
        this._enabled && d.enabled && !!node && !node.disposed && node.attached && node.scene === scene;
      if (!live) {
        this.release(d);
        continue;
      }
      const m = node.worldMatrix;
      const x = m.m03;
      const z = m.m23;
      const r = d.radius * Math.max(Math.hypot(m.m00, m.m10, m.m20), Math.hypot(m.m02, m.m12, m.m22));
      if (d._active && Math.hypot(x - d._x, z - d._z) > TELEPORT_RADII * Math.max(r, d._r)) {
        // Jumped: the grass where it was starts to recover, and no trail is left in between
        this.release(d);
      }
      if (!d._active) {
        d._active = true;
        d._px = x;
        d._pz = z;
        d._dropX = x;
        d._dropZ = z;
      } else {
        d._px = d._x;
        d._pz = d._z;
      }
      d._x = x;
      d._z = z;
      d._r = r;
      // Footprints along the path since the last one, so the trail has no gaps
      const spacing = Math.max(r * DROP_SPACING, 1e-3);
      const dx = x - d._dropX;
      const dz = z - d._dropZ;
      const dist = Math.hypot(dx, dz);
      if (dist >= spacing) {
        const n = Math.floor(dist / spacing);
        for (let i = 1; i <= n; i++) {
          const f = (i * spacing) / dist;
          this.drop(d._dropX + dx * f, d._dropZ + dz * f, r, d.strength);
        }
        d._dropX += (dx * n * spacing) / dist;
        d._dropZ += (dz * n * spacing) / dist;
      }
    }
  }
  /**
   * Draws the field around a camera, once a frame unless another camera needs it elsewhere.
   * Called before the grass is placed for the camera.
   * @internal
   */
  prepare(camera: Camera) {
    const device = getDevice();
    const numLive = this._enabled ? this._disturbers.reduce((n, d) => n + (d._active ? 1 : 0), 0) : 0;
    const numFootprints = Math.min(MAX_FOOTPRINTS, numLive + (this._enabled ? this._count : 0));
    if (numFootprints === 0 || !GrassInteraction.isSupported(device)) {
      this._window[3] = 0;
      return;
    }
    // Centred on the camera, on whole texels, so the field does not swim as the camera moves
    const texel = this._size / this._resolution;
    const pos = camera.getWorldPosition(GrassInteraction._cameraPos);
    const x0 = (Math.floor(pos.x / texel) - this._resolution / 2) * texel;
    const z0 = (Math.floor(pos.z / texel) - this._resolution / 2) * texel;
    const frame = device.frameInfo.frameCounter;
    if (frame === this._drawnFrame && x0 === this._drawnX && z0 === this._drawnZ && this._window[3] > 0) {
      return;
    }
    this._drawnFrame = frame;
    this._drawnX = x0;
    this._drawnZ = z0;
    // Live footprints first, as they matter most, then the ones left behind, newest first
    const out = this._footprints;
    let n = 0;
    for (const d of this._disturbers) {
      if (d._active && n < numFootprints) {
        const o = n * FOOTPRINT_VEC4S * 4;
        out[o + 0] = d._x;
        out[o + 1] = d._z;
        out[o + 2] = d._px;
        out[o + 3] = d._pz;
        out[o + 4] = d._r;
        out[o + 5] = d.strength;
        out[o + 6] = d.strength;
        out[o + 7] = 0;
        n++;
      }
    }
    for (let i = this._count - 1; i >= 0 && n < numFootprints; i--) {
      const k = (this._head + i) % MAX_FOOTPRINTS;
      const age = this._clock - this._footBirth[k];
      const o = n * FOOTPRINT_VEC4S * 4;
      out[o + 0] = this._footX[k];
      out[o + 1] = this._footZ[k];
      out[o + 2] = this._footX[k];
      out[o + 3] = this._footZ[k];
      out[o + 4] = this._footR[k];
      out[o + 5] = this._footStrength[k] * this.strengthAt(age);
      // Left this frame: held by its disturber at the previous one
      out[o + 6] = this._footStrength[k] * this.strengthAt(age - this._dt);
      out[o + 7] = 0;
      n++;
    }
    this._params[0] = n;
    this._params[1] = texel;
    this._window[0] = x0;
    this._window[1] = z0;
    this._window[2] = 1 / this._size;
    this._window[3] = 1;
    if (!this._texture) {
      this._texture = device.createTexture2DArray('rgba16f', this._resolution, this._resolution, 2, {
        mipmapping: false,
        writable: true
      })!;
      this._texture.name = 'GrassInteraction';
    }
    const program = GrassInteraction.getProgram();
    if (!this._bindGroup) {
      this._bindGroup = device.createBindGroup(program.bindGroupLayouts[0]);
    }
    const bindGroup = this._bindGroup;
    bindGroup.setValue('window', this._window);
    bindGroup.setValue('params', this._params);
    bindGroup.setValue('footprints', this._footprints);
    bindGroup.setTexture('field', this._texture);
    RenderGraphExecutor.profileScope('GrassInteraction', () => {
      device.setProgram(program);
      device.setBindGroup(0, bindGroup);
      device.compute(this._resolution / WORKGROUP_SIZE, this._resolution / WORKGROUP_SIZE, 1);
    });
  }
  /** Leaves a footprint behind, giving way to the oldest when full. */
  private drop(x: number, z: number, r: number, strength: number) {
    if (r <= 0 || strength === 0) {
      return;
    }
    let k: number;
    if (this._count < MAX_FOOTPRINTS) {
      k = (this._head + this._count) % MAX_FOOTPRINTS;
      this._count++;
    } else {
      k = this._head;
      this._head = (this._head + 1) % MAX_FOOTPRINTS;
    }
    this._footX[k] = x;
    this._footZ[k] = z;
    this._footR[k] = r;
    this._footStrength[k] = strength;
    this._footBirth[k] = this._clock;
  }
  /** Ends a disturber's live footprint, leaving it behind to recover. */
  private release(d: GrassDisturber) {
    if (d._active) {
      d._active = false;
      this.drop(d._x, d._z, d._r, d.strength);
    }
  }
  private releaseTexture() {
    this._texture?.dispose();
    this._texture = null;
    this._bindGroup?.dispose();
    this._bindGroup = null;
    this._window[3] = 0;
  }
  private static getProgram() {
    if (!this._program) {
      this._program = getDevice().buildComputeProgram({
        label: 'GrassInteraction',
        workgroupSize: [WORKGROUP_SIZE, WORKGROUP_SIZE, 1],
        compute(pb) {
          this.window = pb.vec4().uniform(0);
          this.params = pb.vec4().uniform(0);
          // Per footprint: (centre xz, previous centre xz), (radius, strength, previous strength, unused)
          this.footprints = pb.vec4[MAX_FOOTPRINTS * FOOTPRINT_VEC4S]().uniform(0);
          this.field = pb.texStorage2DArray.rgba16float().storage(0);
          pb.main(function () {
            this.$l.p = pb.add(
              this.window.xy,
              pb.mul(pb.add(pb.vec2(this.$builtins.globalInvocationId.xy), pb.vec2(0.5)), this.params.y)
            );
            // (push direction scaled by the pushes, push distance) now and at the previous frame
            this.$l.now = pb.vec3(0);
            this.$l.prev = pb.vec3(0);
            this.$for(pb.int('i'), 0, pb.int(this.params.x), function () {
              this.$l.a = this.footprints.at(pb.mul(this.i, FOOTPRINT_VEC4S));
              this.$l.b = this.footprints.at(pb.add(pb.mul(this.i, FOOTPRINT_VEC4S), 1));
              // How far the texel lies inside the footprint, the push that takes a blade out of it
              this.$l.off = pb.sub(this.p, this.a.xy);
              this.$l.dist = pb.length(this.off);
              this.$l.depth = pb.sub(this.b.x, this.dist);
              this.$if(pb.greaterThan(this.depth, 0), function () {
                this.$l.push = pb.mul(this.depth, this.b.y);
                this.$l.dir = pb.div(this.off, pb.max(this.dist, 1e-4));
                this.now = pb.vec3(
                  pb.add(this.now.xy, pb.mul(this.dir, this.push)),
                  pb.max(this.now.z, pb.abs(this.push))
                );
              });
              this.off = pb.sub(this.p, this.a.zw);
              this.dist = pb.length(this.off);
              this.depth = pb.sub(this.b.x, this.dist);
              this.$if(pb.greaterThan(this.depth, 0), function () {
                this.$l.push = pb.mul(this.depth, this.b.z);
                this.$l.dir = pb.div(this.off, pb.max(this.dist, 1e-4));
                this.prev = pb.vec3(
                  pb.add(this.prev.xy, pb.mul(this.dir, this.push)),
                  pb.max(this.prev.z, pb.abs(this.push))
                );
              });
            });
            pb.textureArrayStore(this.field, this.$builtins.globalInvocationId.xy, 0, pb.vec4(this.now, 0));
            pb.textureArrayStore(this.field, this.$builtins.globalInvocationId.xy, 1, pb.vec4(this.prev, 0));
          });
        }
      })!;
    }
    return this._program;
  }
  /** @internal */
  protected onDispose() {
    super.onDispose();
    this.releaseTexture();
  }
}
