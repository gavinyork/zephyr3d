import type { Nullable } from '@zephyr3d/base';
import { Vector3 } from '@zephyr3d/base';
import type { Camera } from '../camera/camera';
import type { Scene } from '../scene/scene';
import type { SceneNode } from '../scene/scene_node';
import type { SpatialPose } from './attenuation';
import { createPose, poseFromMatrix, poseFromVectors } from './spatial';

/** Speed in meters per second above which the listener counts as having jumped */
const TELEPORT_SPEED = 300;
/** Meters the listener may move in a frame before sounds out of range check whether they came back */
const FORCE_UPDATE_DISTANCE = 25;

/**
 * Where 3D sounds are heard from, reachable as {@link AudioSystem.listener}.
 *
 * @remarks
 * The listener has two parts. Its position and orientation decide where sounds come from, left or
 * right, ahead or behind: by default those of the main camera of the scene rendered first (the
 * lowest render layer holding a scene), or of {@link AudioListener.target}. Its attenuation
 * position decides how far sounds are, so how loud: by default the same position, or that of
 * {@link AudioListener.attenuationTarget}. A third-person game sets the player as the attenuation
 * target, so that sounds near the character are as loud as they would be to it, while their
 * direction still follows the camera behind it.
 *
 * Only 3D sounds of the scene the listener is in can be heard. The listener's speed, for the
 * Doppler effect, is measured from how far it moves each frame; a camera cut (see
 * {@link AudioListener.notifyCut}) resets it, so that a jump of the camera does not bend the pitch
 * of every sound.
 *
 * @public
 */
export class AudioListener {
  /** @internal Position and axes, meters */
  readonly _pose: SpatialPose;
  /** @internal Position distances are measured from, meters */
  readonly _attenuationPosition: Vector3;
  /** @internal Meters per second */
  readonly _velocity: Vector3;
  /** @internal Whether the listener jumped this frame */
  _cut: boolean;
  /** @internal Whether sounds out of range check at once whether they came back */
  _forceUpdate: boolean;
  private _target: Nullable<SceneNode>;
  private _attenuationTarget: Nullable<SceneNode>;
  private readonly _attenuationOffset: Vector3;
  private _manual: Nullable<{ position: Vector3; forward: Vector3; up: Vector3 }>;
  private _scene: Nullable<Scene>;
  private _metersPerUnit: number;
  private _followed: unknown;
  private _skyCuts: number;
  private _cutPending: boolean;
  private _hasPrevious: boolean;
  private readonly _previous: Vector3;
  private _overridden: boolean;
  private _targetWarned: boolean;
  /** @internal */
  constructor() {
    this._pose = createPose();
    this._attenuationPosition = new Vector3(0, 0, 0);
    this._velocity = new Vector3(0, 0, 0);
    this._cut = false;
    this._forceUpdate = false;
    this._target = null;
    this._attenuationTarget = null;
    this._attenuationOffset = new Vector3(0, 0, 0);
    this._manual = null;
    this._scene = null;
    this._metersPerUnit = 1;
    this._followed = null;
    this._skyCuts = -1;
    this._cutPending = false;
    this._hasPrevious = false;
    this._previous = new Vector3(0, 0, 0);
    this._overridden = false;
    this._targetWarned = false;
  }
  /**
   * Node whose position and orientation the listener takes, facing its -Z axis with +Y up; null
   * to follow the main camera of the scene rendered first. Falls back to that when the node is
   * disposed or leaves its scene.
   */
  get target() {
    return this._target;
  }
  set target(node: Nullable<SceneNode>) {
    this._target = node ?? null;
    this._targetWarned = false;
  }
  /**
   * Node distances to sounds are measured from, plus {@link AudioListener.attenuationOffset};
   * null to measure them from the listener's position.
   */
  get attenuationTarget() {
    return this._attenuationTarget;
  }
  set attenuationTarget(node: Nullable<SceneNode>) {
    this._attenuationTarget = node ?? null;
  }
  /** Offset in world units added to the position of the attenuation target, as up to head height. */
  get attenuationOffset(): Vector3 {
    return this._attenuationOffset.clone();
  }
  set attenuationOffset(val: Vector3) {
    this._attenuationOffset.set(val);
  }
  /**
   * Places the listener by hand, in world units, until {@link AudioListener.clearManual}.
   * @param position - Position
   * @param forward - Direction it faces
   * @param up - Direction of its top
   */
  setManual(position: Vector3, forward: Vector3, up: Vector3 = Vector3.axisPY()) {
    if (this._manual) {
      // Moving it by hand each frame is not a cut
      this._manual.position.set(position);
      this._manual.forward.set(forward);
      this._manual.up.set(up);
    } else {
      this._manual = { position: position.clone(), forward: forward.clone(), up: up.clone() };
    }
  }
  /** Goes back to following the target, or the main camera. */
  clearManual() {
    this._manual = null;
  }
  /**
   * Tells the listener it jumped, as on a camera cut: its speed counts as zero this frame. Jumps
   * of more than 300 m/s, notifications of the scene's sky (`SkyRenderer.notifyCameraCut`) and a
   * change of camera count as cuts by themselves.
   */
  notifyCut() {
    this._cutPending = true;
  }
  /** Scene whose 3D sounds can be heard; null when there is no camera to listen with. */
  get scene() {
    return this._scene;
  }
  /** Position of the listener this frame, in world units */
  get position(): Vector3 {
    const s = 1 / this._metersPerUnit;
    const p = this._pose.position;
    return new Vector3(p.x * s, p.y * s, p.z * s);
  }
  /** Direction the listener faces this frame */
  get forward(): Vector3 {
    const b = this._pose.back;
    return new Vector3(-b.x, -b.y, -b.z);
  }
  /** Direction of the listener's top this frame */
  get up(): Vector3 {
    return this._pose.up.clone();
  }
  /** Velocity of the listener this frame, in world units per second */
  get velocity(): Vector3 {
    const s = 1 / this._metersPerUnit;
    return new Vector3(this._velocity.x * s, this._velocity.y * s, this._velocity.z * s);
  }
  /** Position distances to sounds are measured from this frame, in world units */
  get attenuationPosition(): Vector3 {
    const s = 1 / this._metersPerUnit;
    const p = this._attenuationPosition;
    return new Vector3(p.x * s, p.y * s, p.z * s);
  }
  /** @internal Meters in a world unit of the listener's scene */
  get _scale() {
    return this._metersPerUnit;
  }
  /**
   * @internal Follows its target for this frame
   * @param dt - Seconds since the last frame
   * @param findCamera - Finds the camera to follow by default
   */
  _update(dt: number, findCamera: () => Nullable<Camera>) {
    let target = this._target;
    if (target && (target.disposed || !target.attached)) {
      if (!this._targetWarned) {
        this._targetWarned = true;
        console.warn(
          '[zephyr3d] The audio listener target left its scene; following the main camera instead.'
        );
      }
      target = null;
    }
    const followed: Nullable<SceneNode> = target ?? findCamera();
    const scene = followed?.scene ?? null;
    const mpu = scene?.metersPerUnit || 1;
    const source = this._manual ?? followed;
    let cut = this._cutPending || source !== this._followed || scene !== this._scene;
    this._cutPending = false;
    const skyCuts = scene?.env?.sky?.cameraCutCount ?? 0;
    if (skyCuts !== this._skyCuts) {
      cut = cut || this._skyCuts >= 0;
      this._skyCuts = skyCuts;
    }
    this._followed = source;
    this._scene = scene;
    this._metersPerUnit = mpu;
    if (this._manual) {
      poseFromVectors(this._pose, this._manual.position, this._manual.forward, this._manual.up, mpu);
    } else if (followed) {
      poseFromMatrix(this._pose, followed.worldMatrix, mpu);
    }
    const p = this._pose.position;
    let moved = 0;
    if (!this._hasPrevious || cut || !(dt > 0)) {
      this._velocity.setXYZ(0, 0, 0);
    } else {
      const dx = p.x - this._previous.x;
      const dy = p.y - this._previous.y;
      const dz = p.z - this._previous.z;
      moved = Math.hypot(dx, dy, dz);
      if (moved / dt > TELEPORT_SPEED) {
        cut = true;
        this._velocity.setXYZ(0, 0, 0);
      } else {
        this._velocity.setXYZ(dx / dt, dy / dt, dz / dt);
      }
    }
    this._previous.set(p);
    this._hasPrevious = true;
    let attenuationTarget = this._attenuationTarget;
    if (attenuationTarget && (attenuationTarget.disposed || attenuationTarget.scene !== scene)) {
      attenuationTarget = null;
    }
    if (attenuationTarget) {
      const m = attenuationTarget.worldMatrix;
      const o = this._attenuationOffset;
      this._attenuationPosition.setXYZ((m[12] + o.x) * mpu, (m[13] + o.y) * mpu, (m[14] + o.z) * mpu);
    } else {
      this._attenuationPosition.set(p);
    }
    const overridden = !!attenuationTarget;
    this._forceUpdate = cut || moved > FORCE_UPDATE_DISTANCE || overridden !== this._overridden;
    this._overridden = overridden;
    this._cut = cut;
  }
}
