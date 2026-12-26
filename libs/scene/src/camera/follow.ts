import type { Nullable } from '@zephyr3d/base';
import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { IControllerMouseEvent, IControllerWheelEvent, CameraControllerUpdatePhase } from './base';
import { BaseCameraController } from './base';
import type { SceneNode } from '../scene/scene_node';
import type { NodePhysics } from '../physics/node_physics';
import type { Collider } from '../physics/collider';

/**
 * Options of {@link FollowCameraController}. Angles are in radians, distances in
 * world units, rates in 1/s.
 *
 * @public
 */
export interface FollowCameraOptions {
  /**
   * `'free'`: the player turns the camera; it stays where it was turned.
   * `'chase'`: as free, but after `recenterDelay` seconds without look input the
   * camera swings back behind the target while the target moves.
   */
  mode: 'free' | 'chase';
  /** World-space offset from the target's origin to the point the camera orbits and looks at. */
  pivotOffset: Vector3;
  /** Wanted distance from the pivot. Changed by zoom input within the limits below. */
  armLength: number;
  minArmLength: number;
  maxArmLength: number;
  /** Lowest and highest pitch. Positive pitch puts the camera above the pivot, looking down. */
  minPitch: number;
  maxPitch: number;
  /** How fast the pivot catches up with the target; 0 follows rigidly. */
  positionLag: number;
  /** Chase mode: the target's local forward axis. */
  forwardAxis: Vector3;
  /** Chase mode: pitch the camera returns to. */
  chasePitch: number;
  /** Chase mode: how fast the camera swings back behind the target. */
  chaseStiffness: number;
  /**
   * Chase mode: share of the target's turning, 0 to 1, that the camera turns along with
   * straight away, also while the player is turning the camera. With 0 only the swing back
   * brings it round, which trails a target in a long turn by its turn rate over
   * `chaseStiffness`; 1 keeps the camera behind a fast-turning vehicle. The turn rate is
   * smoothed over a quarter of a second, so turning in still shows. Leave it at 0 for a
   * character that turns on the spot, or the camera swings round whenever it turns.
   */
  chaseTurnFollow: number;
  /** Chase mode: seconds without look input before swinging back. */
  recenterDelay: number;
  /** Chase mode: the target must move at least this fast for the camera to swing back. */
  recenterMinSpeed: number;
  /**
   * Least radius of the sphere swept from the pivot to the camera. For a
   * perspective camera the sweep uses at least the distance from the eye to the
   * near plane's corners, or the near plane would cut into walls; keep the near
   * plane small (around 0.1) so that this stays small too.
   */
  probeRadius: number;
  /** Collider layers that block the camera, as bits `1 << layer`. */
  collisionMask: number;
  /**
   * Whether the camera moves in front of colliders between the pivot and it, keeping the target
   * in sight. When false it only keeps itself out of colliders: it stays at its distance with
   * walls or ledges in between, which can hide the target, and moves in only as far as it takes
   * to leave a collider it would be inside, below a terrain or inside a closed mesh included.
   */
  lineOfSight: boolean;
  /** Physics object the sweep ignores. Defaults to the target's own `physics`. */
  exclude: Nullable<NodePhysics>;
  /** How fast the camera moves back out after an obstacle clears. Moving in is immediate. */
  zoomOutSpeed: number;
  /** Radians per pixel of mouse drag, for input through `camera.handleEvent`. */
  mouseSensitivity: number;
  /** Mouse buttons (as `MouseEvent.button`) that rotate the camera when dragged; empty for none. */
  mouseButtons: number[];
  /**
   * Widen the field of view with the target's speed: by `maxBoost` at `maxSpeed`
   * and above. Perspective cameras only; null disables it.
   */
  fovBoost: Nullable<{ maxBoost: number; maxSpeed: number }>;
}

const defaultOptions = (): FollowCameraOptions => ({
  mode: 'free',
  pivotOffset: new Vector3(0, 1.5, 0),
  armLength: 4,
  minArmLength: 1.5,
  maxArmLength: 12,
  minPitch: -1.0,
  maxPitch: 1.3,
  positionLag: 10,
  forwardAxis: new Vector3(0, 0, 1),
  chasePitch: 0.3,
  chaseStiffness: 3,
  chaseTurnFollow: 0,
  recenterDelay: 1.5,
  recenterMinSpeed: 1,
  probeRadius: 0.15,
  collisionMask: ~0,
  lineOfSight: true,
  exclude: null,
  zoomOutSpeed: 4,
  mouseSensitivity: 0.005,
  mouseButtons: [0, 2],
  fovBoost: null
});

const identity = Quaternion.identity();
/** Closest the camera comes to the pivot */
const MIN_DISTANCE = 0.05;
/** A sweep hit closer than this started inside something */
const START_OVERLAP = 1e-3;
/** Without line of sight, the camera looks this many places at most along the arm for a clear one */
const CLEAR_STEPS = 32;
/** Most surfaces of meshes and terrains counted between the camera and the pivot */
const MAX_CROSSINGS = 8;
/** How far past a surface the look for the next one starts */
const CROSSING_SKIP = 1e-3;
/** Above this, a near plane is warned about as too far from the eye */
const LARGE_NEAR_RADIUS = 0.5;
/** Seconds over which the target's turn rate is smoothed for `chaseTurnFollow` */
const TURN_RATE_SMOOTHING = 0.25;

/**
 * Third-person camera on a spring arm.
 *
 * The camera orbits a pivot above its target at `armLength`, turned by look
 * input. A sphere is swept from the pivot to the camera through the scene's
 * physics world: an obstacle pulls the camera in at once, and it eases back out
 * once clear; with `lineOfSight` off only the camera itself is kept out of
 * colliders. In `'chase'` mode it swings back behind a moving target when the
 * player stops turning it, as driving games do.
 *
 * Its {@link FollowCameraController.updatePhase} is `'late'`: it is updated after
 * physics, so it follows the pose of the target rendered this frame. Feed it look
 * input from an action map, or let it read mouse drags through `camera.handleEvent`.
 *
 * The camera should have no parent; it is placed in world space.
 *
 * @example
 * ```ts
 * const follow = new FollowCameraController(car, { mode: 'chase', armLength: 7 });
 * camera.controller = follow;
 * myApp.on('tick', () => {
 *   const look = driving.vector2('look');
 *   follow.addLookInput(look.x, look.y);
 * });
 * ```
 *
 * @public
 */
export class FollowCameraController extends BaseCameraController {
  /** Options; may be changed at any time. */
  readonly options: FollowCameraOptions;
  private _target: Nullable<SceneNode>;
  private _yaw: number;
  private _pitch: number;
  private readonly _pivot: Vector3;
  private readonly _lastTargetPos: Vector3;
  private _distance: number;
  private _idleTime: number;
  private _speed: number;
  private _lastChaseYaw: number;
  private _turnRate: number;
  private _baseFovY: number;
  private _snap: boolean;
  private _blendTime: number;
  private _blendElapsed: number;
  private readonly _blendEye: Vector3;
  private readonly _blendLookAt: Vector3;
  private readonly _eye: Vector3;
  private readonly _lookAt: Vector3;
  private _dragging: boolean;
  private _lastX: number;
  private _lastY: number;
  private _warnedNear = false;
  /**
   * @param target - Node to follow.
   * @param options - Options; unspecified ones take their defaults.
   */
  constructor(target: Nullable<SceneNode>, options?: Partial<FollowCameraOptions>) {
    super();
    this.options = { ...defaultOptions(), ...options };
    this._target = target;
    this._yaw = 0;
    this._pitch = this.options.chasePitch;
    this._pivot = new Vector3();
    this._lastTargetPos = new Vector3();
    this._distance = this.options.armLength;
    this._idleTime = 0;
    this._speed = 0;
    this._lastChaseYaw = 0;
    this._turnRate = 0;
    this._baseFovY = 0;
    this._snap = true;
    this._blendTime = 0;
    this._blendElapsed = 0;
    this._blendEye = new Vector3();
    this._blendLookAt = new Vector3();
    this._eye = new Vector3();
    this._lookAt = new Vector3();
    this._dragging = false;
    this._lastX = 0;
    this._lastY = 0;
  }
  /** @override */
  get updatePhase(): CameraControllerUpdatePhase {
    return 'late';
  }
  /** The node being followed. */
  get target() {
    return this._target;
  }
  /** Horizontal angle of the arm. 0 puts the camera on the pivot's +Z side. */
  get yaw() {
    return this._yaw;
  }
  set yaw(val: number) {
    this._yaw = val;
  }
  /** Vertical angle of the arm, clamped to the pitch limits. */
  get pitch() {
    return this._pitch;
  }
  set pitch(val: number) {
    this._pitch = Math.min(Math.max(val, this.options.minPitch), this.options.maxPitch);
  }
  /** Current camera distance from the pivot, after collision. */
  get distance() {
    return this._distance;
  }
  /** Speed of the target in units per second, estimated from its movement. */
  get targetSpeed() {
    return this._speed;
  }
  /**
   * Switches to another target, e.g. when the player gets into a vehicle.
   *
   * @param target - Node to follow.
   * @param options - `blendTime`: seconds to ease from the current view to the new
   *   one, 0 to cut. `options`: options to change at the same time.
   */
  setTarget(
    target: Nullable<SceneNode>,
    options?: { blendTime?: number; options?: Partial<FollowCameraOptions> }
  ) {
    const camera = this._getCamera();
    this._blendTime = options?.blendTime ?? 0;
    this._blendElapsed = 0;
    if (camera && this._blendTime > 0 && !this._snap) {
      this._blendEye.set(this._eye);
      this._blendLookAt.set(this._lookAt);
    } else {
      this._blendTime = 0;
    }
    Object.assign(this.options, options?.options ?? {});
    this._target = target;
    this._snap = true;
  }
  /**
   * Turns the camera. Call every frame with the frame's look input, such as the
   * value of a look action.
   *
   * @param x - Radians to turn right.
   * @param y - Radians to turn up.
   */
  addLookInput(x: number, y: number) {
    if (x !== 0 || y !== 0) {
      this._yaw -= x;
      this.pitch = this._pitch - y;
      this._idleTime = 0;
    }
  }
  /**
   * Zooms the camera. The arm length is scaled by `exp(amount)`: positive moves
   * the camera out.
   *
   * @param amount - Zoom amount.
   */
  addZoomInput(amount: number) {
    const o = this.options;
    o.armLength = Math.min(Math.max(o.armLength * Math.exp(amount), o.minArmLength), o.maxArmLength);
  }
  /** Jumps to the wanted view on the next update, without lag or easing. */
  snap() {
    this._snap = true;
    this._blendTime = 0;
  }
  /** @override */
  reset() {
    this._snap = true;
    this._blendTime = 0;
  }
  /** @override */
  protected _onMouseDown(evt: IControllerMouseEvent): boolean {
    if (this.options.mouseButtons.includes(evt.button)) {
      this._dragging = true;
      this._lastX = evt.offsetX;
      this._lastY = evt.offsetY;
      return true;
    }
    return false;
  }
  /** @override */
  protected _onMouseUp(evt: IControllerMouseEvent): boolean {
    if (this._dragging && this.options.mouseButtons.includes(evt.button)) {
      this._dragging = false;
      return true;
    }
    return false;
  }
  /** @override */
  protected _onMouseMove(evt: IControllerMouseEvent): boolean {
    if (this._dragging) {
      const s = this.options.mouseSensitivity;
      this.addLookInput((evt.offsetX - this._lastX) * s, -(evt.offsetY - this._lastY) * s);
      this._lastX = evt.offsetX;
      this._lastY = evt.offsetY;
      return true;
    }
    return false;
  }
  /** @override */
  protected _onMouseWheel(evt: IControllerWheelEvent): boolean {
    this.addZoomInput(evt.deltaY * 0.001);
    return true;
  }
  /** @override */
  protected _onUpdate(dt: number) {
    const camera = this._getCamera();
    const target = this._target;
    if (!camera || !target) {
      return;
    }
    const o = this.options;
    const targetPos = target.getWorldPosition();
    const wantedPivot = Vector3.add(targetPos, o.pivotOffset);
    const chaseYaw = this._chaseYaw(target);
    if (this._snap) {
      this._pivot.set(wantedPivot);
      this._lastTargetPos.set(targetPos);
      this._speed = 0;
      this._idleTime = o.recenterDelay;
      this._turnRate = 0;
      if (chaseYaw !== null) {
        this._lastChaseYaw = chaseYaw;
      }
      if (o.mode === 'chase') {
        this._yaw = chaseYaw ?? this._yaw;
        this.pitch = o.chasePitch;
      }
    } else {
      // Exponential approach: frame-rate independent
      const t = o.positionLag > 0 ? 1 - Math.exp(-o.positionLag * dt) : 1;
      this._pivot.combineBy(wantedPivot, 1 - t, t);
      if (dt > 0) {
        const speed = Vector3.distance(targetPos, this._lastTargetPos) / dt;
        this._speed += (speed - this._speed) * (1 - Math.exp(-8 * dt));
      }
      this._lastTargetPos.set(targetPos);
      // How fast the target turns, smoothed
      if (chaseYaw !== null) {
        if (dt > 0) {
          const turn = chaseYaw - this._lastChaseYaw;
          const rate = Math.atan2(Math.sin(turn), Math.cos(turn)) / dt;
          this._turnRate += (rate - this._turnRate) * (1 - Math.exp(-dt / TURN_RATE_SMOOTHING));
        }
        this._lastChaseYaw = chaseYaw;
      }
      if (o.mode === 'chase' && o.chaseTurnFollow > 0) {
        this._yaw += o.chaseTurnFollow * this._turnRate * dt;
      }
      this._idleTime += dt;
      if (
        o.mode === 'chase' &&
        chaseYaw !== null &&
        this._idleTime >= o.recenterDelay &&
        this._speed >= o.recenterMinSpeed
      ) {
        const t = 1 - Math.exp(-o.chaseStiffness * dt);
        let diff = chaseYaw - this._yaw;
        // Shortest way round
        diff = Math.atan2(Math.sin(diff), Math.cos(diff));
        this._yaw += diff * t;
        this.pitch = this._pitch + (o.chasePitch - this._pitch) * t;
      }
    }
    // Spring arm: sweep from the pivot back along the view direction
    const cosPitch = Math.cos(this._pitch);
    const back = new Vector3(
      Math.sin(this._yaw) * cosPitch,
      Math.sin(this._pitch),
      Math.cos(this._yaw) * cosPitch
    );
    const free = o.lineOfSight ? this._sweep(back, o.armLength) : this._clear(back, o.armLength);
    if (this._snap || free < this._distance) {
      this._distance = free;
    } else {
      this._distance = Math.min(free, this._distance + o.zoomOutSpeed * dt);
      // Easing back out past a collider in between, which only the far end is clear of: at once
      if (!o.lineOfSight && this._distance < free && this._inside(back, this._distance)) {
        this._distance = free;
      }
    }
    // Never on the pivot itself: looking at the point the eye is on has no direction
    this._distance = Math.max(this._distance, MIN_DISTANCE);
    this._lookAt.set(this._pivot);
    Vector3.combine(this._pivot, back, 1, this._distance, this._eye);
    let eye = this._eye;
    let lookAt = this._lookAt;
    if (this._blendTime > 0) {
      this._blendElapsed += dt;
      const x = Math.min(this._blendElapsed / this._blendTime, 1);
      const s = x * x * (3 - 2 * x);
      eye = Vector3.combine(this._blendEye, this._eye, 1 - s, s);
      lookAt = Vector3.combine(this._blendLookAt, this._lookAt, 1 - s, s);
      if (x >= 1) {
        this._blendTime = 0;
      }
    }
    camera.lookAt(eye, lookAt, Vector3.axisPY());
    if (camera.isPerspective()) {
      const perspective = camera as unknown as { fovY: number };
      if (o.fovBoost) {
        // The field of view without boost is taken when boosting starts
        if (!this._baseFovY) {
          this._baseFovY = perspective.fovY;
        }
        const k = Math.min(this._speed / o.fovBoost.maxSpeed, 1);
        perspective.fovY = this._baseFovY + o.fovBoost.maxBoost * k;
      } else if (this._baseFovY) {
        // Boost was turned off: restore once, then leave the field of view alone
        perspective.fovY = this._baseFovY;
        this._baseFovY = 0;
      }
    }
    this._snap = false;
  }
  /** Yaw that puts the camera behind the target; null with its forward axis straight up or down */
  private _chaseYaw(target: SceneNode): Nullable<number> {
    const fwd = target.worldMatrix.transformVectorAffine(this.options.forwardAxis, new Vector3());
    if (fwd.x === 0 && fwd.z === 0) {
      return null;
    }
    return Math.atan2(-fwd.x, -fwd.z);
  }
  /** How far the camera can go back from the pivot along `dir`, up to `length` */
  private _sweep(dir: Vector3, length: number) {
    const camera = this._getCamera();
    const world = camera?.scene?.physicsWorld;
    if (!world || length <= 0) {
      return length;
    }
    const o = this.options;
    const radius = this._radius();
    const options = this._queryOptions();
    let hit = world.shapeCast({ type: 'sphere', radius }, this._pivot, identity, dir, length, options);
    if (hit && hit.distance <= START_OVERLAP && radius > o.probeRadius) {
      // The sphere is already in a wall at the pivot: there is no room for the
      // near plane anyway, so fall back to the small probe rather than the pivot
      hit = world.shapeCast(
        { type: 'sphere', radius: o.probeRadius },
        this._pivot,
        identity,
        dir,
        length,
        options
      );
    }
    return hit ? hit.distance : length;
  }
  /**
   * How far back from the pivot along `dir`, up to `length`, the camera can be outside every
   * collider: all of `length` when it is clear there, whatever is in between; otherwise the
   * farthest clear place in from there, up against the collider it would be inside.
   */
  private _clear(dir: Vector3, length: number) {
    const world = this._getCamera()?.scene?.physicsWorld;
    if (!world || length <= 0 || !this._inside(dir, length)) {
      return length;
    }
    const sphere = { type: 'sphere' as const, radius: this._radius() };
    const options = this._queryOptions();
    // In toward the pivot about a sphere's width at a time, to the first clear place
    const step = Math.max(sphere.radius, length / CLEAR_STEPS);
    for (let d = length - step; d > 0; d -= step) {
      if (!this._inside(dir, d)) {
        // Then out from it, up to the collider
        const from = Vector3.combine(this._pivot, dir, 1, d, new Vector3());
        const hit = world.shapeCast(sphere, from, identity, dir, length - d, options);
        return hit && hit.distance > START_OVERLAP ? d + hit.distance : d;
      }
    }
    // Nothing clear along the arm, the pivot itself in a collider
    return this._sweep(dir, length);
  }
  /**
   * Whether the camera, `distance` back from the pivot along `dir`, is inside a collider.
   *
   * @remarks
   * Meshes and terrains are surfaces only: a sphere wholly inside a closed mesh, or below a
   * terrain, touches nothing. The camera is in one of those when the way from it to the pivot,
   * which is taken to be outside, crosses that collider's surface an odd number of times (the
   * crossing-number test, E. Haines, "Point in Polygon Strategies", Graphics Gems IV, 1994).
   * A whole ledge or wall in between is crossed twice, going in and coming out.
   */
  private _inside(dir: Vector3, distance: number) {
    const world = this._getCamera()?.scene?.physicsWorld;
    if (!world) {
      return false;
    }
    const at = Vector3.combine(this._pivot, dir, 1, distance, new Vector3());
    const sphere = { type: 'sphere' as const, radius: this._radius() };
    const options = this._queryOptions();
    if (world.overlap(sphere, at, identity, options).length > 0) {
      return true;
    }
    const toPivot = Vector3.scale(dir, -1, new Vector3());
    const odd = new Set<Collider>();
    let left = distance;
    for (let i = 0; i < MAX_CROSSINGS && left > 0; i++) {
      // Every collider's first hit, nearest first: the nearest surface is the next crossing
      const hit = world
        .raycastAll(at, toPivot, left, options)
        .find((h) => h.collider.shape === 'mesh' || h.collider.shape === 'terrain');
      if (!hit) {
        break;
      }
      if (!odd.delete(hit.collider)) {
        odd.add(hit.collider);
      }
      const skip = hit.distance + CROSSING_SKIP;
      Vector3.combine(at, toPivot, 1, skip, at);
      left -= skip;
    }
    return odd.size > 0;
  }
  private _queryOptions() {
    const o = this.options;
    return { layerMask: o.collisionMask, exclude: o.exclude ?? this._target?.physics ?? null };
  }
  /** Radius the camera keeps from colliders: the probe's, or the near plane's corners' if more */
  private _radius() {
    const camera = this._getCamera();
    const o = this.options;
    let radius = o.probeRadius;
    if (camera?.isPerspective()) {
      // The near plane's corners are this far from the eye: a smaller sphere
      // lets them into a wall the sphere itself stopped short of
      const p = camera as unknown as { near: number; fovY: number; aspect: number };
      const halfHeight = p.near * Math.tan(p.fovY / 2);
      const nearRadius = Math.hypot(p.near, halfHeight, halfHeight * p.aspect);
      if (nearRadius > LARGE_NEAR_RADIUS && !this._warnedNear) {
        this._warnedNear = true;
        console.warn(
          `FollowCameraController: the camera's near plane (${p.near}) is far from the eye, so ` +
            `the camera keeps ${nearRadius.toFixed(2)} away from walls and is pushed in close in ` +
            'narrow places; set the near plane to about 0.1'
        );
      }
      radius = Math.max(radius, nearRadius);
    }
    return radius;
  }
}
