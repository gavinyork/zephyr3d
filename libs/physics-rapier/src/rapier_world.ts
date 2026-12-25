import { Vector3 } from '@zephyr3d/base';
import type { Quaternion } from '@zephyr3d/base';
import type { RapierAPI } from './rapier_loader';
import type {
  BackendBody,
  BackendCollider,
  BackendRayHit,
  BackendShapeHit,
  BackendWorld,
  BackendCharacter,
  BackendJoint,
  BodyDesc,
  CharacterMove,
  ColliderMaterialDesc,
  CollisionCallback,
  JointDesc,
  JointKind,
  MotorMode,
  QueryPredicate,
  ShapeDesc,
  BackendVehicle,
  VehicleWheelDesc,
  VehicleWheelState
} from '@zephyr3d/physics';
import type { CharacterSettings, MotionType, PhysicsContactInfo } from '@zephyr3d/scene';

type RWorld = InstanceType<RapierAPI['World']>;
type RBody = ReturnType<RWorld['createRigidBody']>;
type RCollider = ReturnType<RWorld['createCollider']>;
type RShape = InstanceType<RapierAPI['Shape']>;
type RJoint = ReturnType<RWorld['createImpulseJoint']>;
type RUnitJoint = InstanceType<RapierAPI['RevoluteImpulseJoint']>;
type RController = ReturnType<RWorld['createCharacterController']>;
type RVehicle = ReturnType<RWorld['createVehicleController']>;

/** Rapier's motors stop at this force by default: in effect unlimited. */
const UNLIMITED_FORCE = 3.4e38;
/** Joint axis numbers of Rapier's raw joint API. */
const ANG_X = 3;
const ANG_Y = 4;
const ANG_Z = 5;

function bodyType(R: RapierAPI, type: MotionType) {
  return type === 'dynamic'
    ? R.RigidBodyType.Dynamic
    : type === 'kinematic'
      ? R.RigidBodyType.KinematicPositionBased
      : R.RigidBodyType.Fixed;
}

function vec(v: Vector3) {
  return { x: v.x, y: v.y, z: v.z };
}

function quat(q: Quaternion) {
  return { x: q.x, y: q.y, z: q.z, w: q.w };
}

/**
 * Origins to cast a ray from so that it cannot slip between height field cells.
 *
 * @remarks
 * Rapier misses a height field with a ray lying exactly in one of the planes
 * between its cells, e.g. straight down from whole-number coordinates over a
 * terrain with whole-number spacing (dimforge/rapier#165, still open in 0.21).
 * A ray along such a plane is also cast moved off it on either side, by a
 * distance far below anything visible but large enough to survive Rapier's
 * single precision, and the nearest hit wins. Either side, because a ray along
 * the outer edge of a field only hits from the inside. Distances along the ray
 * are unaffected; hit points are worked out from the original origin.
 */
function rayOrigins(origin: Vector3, direction: Vector3) {
  const o = { x: origin.x, y: origin.y, z: origin.z };
  const alongX = Math.abs(direction.x) < 1e-6;
  const alongZ = Math.abs(direction.z) < 1e-6;
  if (!alongX && !alongZ) {
    return [o];
  }
  const ex = alongX ? Math.max(1e-5, Math.abs(o.x) * 4e-7) : 0;
  const ez = alongZ ? Math.max(1e-5, Math.abs(o.z) * 4e-7) : 0;
  return [o, { x: o.x + ex, y: o.y, z: o.z + ez }, { x: o.x - ex, y: o.y, z: o.z - ez }];
}

class RapierBody implements BackendBody {
  constructor(
    private readonly R: RapierAPI,
    readonly body: RBody
  ) {}
  setMotionType(type: MotionType) {
    this.body.setBodyType(bodyType(this.R, type), true);
  }
  setMass(mass: number) {
    // Colliders carry no density (see createCollider): the body's mass is set
    // here, and Rapier derives the inertia from the collider shapes.
    this.body.setAdditionalMass(Math.max(mass, 1e-6), true);
    // Otherwise only applied at the next step, after impulses queued for it.
    this.body.recomputeMassPropertiesFromColliders();
  }
  setDamping(linear: number, angular: number) {
    this.body.setLinearDamping(linear);
    this.body.setAngularDamping(angular);
  }
  setGravityScale(scale: number) {
    this.body.setGravityScale(scale, true);
  }
  setCcd(enabled: boolean) {
    this.body.enableCcd(enabled);
  }
  setCanSleep(enabled: boolean) {
    // Not settable after creation in Rapier; a body that may not sleep is kept awake.
    if (!enabled) {
      this.body.wakeUp();
    }
  }
  setEnabled(enabled: boolean) {
    this.body.setEnabled(enabled);
  }
  setEnabledAxes(translation: [boolean, boolean, boolean], rotation: [boolean, boolean, boolean]) {
    this.body.setEnabledTranslations(translation[0], translation[1], translation[2], true);
    this.body.setEnabledRotations(rotation[0], rotation[1], rotation[2], true);
  }
  setPose(position: Vector3, rotation: Quaternion) {
    this.body.setTranslation(vec(position), true);
    this.body.setRotation(quat(rotation), true);
  }
  setKinematicTarget(position: Vector3, rotation: Quaternion) {
    this.body.setNextKinematicTranslation(vec(position));
    this.body.setNextKinematicRotation(quat(rotation));
  }
  getPosition(out: Vector3) {
    const t = this.body.translation();
    return out.setXYZ(t.x, t.y, t.z);
  }
  getRotation(out: Quaternion) {
    const r = this.body.rotation();
    return out.setXYZW(r.x, r.y, r.z, r.w);
  }
  getLinearVelocity(out: Vector3) {
    const v = this.body.linvel();
    return out.setXYZ(v.x, v.y, v.z);
  }
  setLinearVelocity(v: Vector3) {
    this.body.setLinvel(vec(v), true);
  }
  getAngularVelocity(out: Vector3) {
    const v = this.body.angvel();
    return out.setXYZ(v.x, v.y, v.z);
  }
  setAngularVelocity(v: Vector3) {
    this.body.setAngvel(vec(v), true);
  }
  setForce(force: Vector3, torque: Vector3) {
    const wake =
      force.x !== 0 || force.y !== 0 || force.z !== 0 || torque.x !== 0 || torque.y !== 0 || torque.z !== 0;
    this.body.resetForces(false);
    this.body.resetTorques(false);
    if (wake) {
      this.body.addForce(vec(force), true);
      this.body.addTorque(vec(torque), true);
    }
  }
  applyImpulse(impulse: Vector3, torqueImpulse: Vector3) {
    this.body.applyImpulse(vec(impulse), true);
    this.body.applyTorqueImpulse(vec(torqueImpulse), true);
  }
  isSleeping() {
    return this.body.isSleeping();
  }
  wakeUp() {
    this.body.wakeUp();
  }
}

class RapierJoint implements BackendJoint {
  constructor(
    readonly joint: RJoint,
    private readonly _type: JointKind
  ) {}
  setContactsEnabled(enabled: boolean) {
    this.joint.setContactsEnabled(enabled);
  }
  setLimits(min: number, max: number) {
    if (this._type === 'hinge' || this._type === 'slider') {
      (this.joint as RUnitJoint).setLimits(min, max);
    }
  }
  setBallLimits(twist: number, swing: number) {
    if (this._type !== 'ball') {
      return;
    }
    // Not exposed on Rapier's spherical joint class, but supported per axis by
    // the joint underneath.
    const raw = (this.joint as unknown as { rawSet: { jointSetLimits: (...a: number[]) => void } }).rawSet;
    const handle = this.joint.handle;
    raw.jointSetLimits(handle, ANG_X, -twist, twist);
    raw.jointSetLimits(handle, ANG_Y, -swing, swing);
    raw.jointSetLimits(handle, ANG_Z, -swing, swing);
  }
  setMotor(mode: MotorMode, target: number, stiffness: number, damping: number, maxForce: number) {
    if (this._type !== 'hinge' && this._type !== 'slider') {
      return;
    }
    const joint = this.joint as RUnitJoint;
    switch (mode) {
      case 'velocity':
        joint.configureMotorVelocity(target, damping);
        break;
      case 'position':
        joint.configureMotorPosition(target, stiffness, damping);
        break;
      default:
        // Zero gains are not enough: with force to spare, Rapier holds the
        // axis rigidly in place. No force is what turns a motor off.
        joint.configureMotor(0, 0, 0, 0);
        joint.setMotorMaxForce(0);
        return;
    }
    joint.setMotorMaxForce(maxForce > 0 ? maxForce : UNLIMITED_FORCE);
  }
}

class RapierVehicle implements BackendVehicle {
  private readonly _controller: RVehicle;
  constructor(
    private readonly R: RapierAPI,
    private readonly _world: RWorld,
    chassis: RapierBody,
    forwardAxis: number,
    wheels: VehicleWheelDesc[]
  ) {
    const c = _world.createVehicleController(chassis.body);
    this._controller = c;
    c.indexUpAxis = 1;
    // The binding names this setter oddly; it sets the forward axis.
    c.setIndexForwardAxis = forwardAxis;
    wheels.forEach((w, i) => {
      c.addWheel(vec(w.connection), vec(w.direction), vec(w.axle), w.restLength, w.radius);
      c.setWheelSuspensionStiffness(i, w.stiffness);
      c.setWheelSuspensionCompression(i, w.compression);
      c.setWheelSuspensionRelaxation(i, w.relaxation);
      c.setWheelMaxSuspensionTravel(i, w.maxTravel);
      c.setWheelMaxSuspensionForce(i, w.maxForce);
      c.setWheelFrictionSlip(i, w.frictionSlip);
      c.setWheelSideFrictionStiffness(i, w.sideFriction);
    });
  }
  setWheelInput(index: number, engineForce: number, brakeImpulse: number, steering: number) {
    const c = this._controller;
    c.setWheelEngineForce(index, engineForce);
    c.setWheelBrake(index, brakeImpulse);
    c.setWheelSteering(index, steering);
  }
  setWheelFriction(index: number, frictionSlip: number, sideFriction: number) {
    this._controller.setWheelFrictionSlip(index, frictionSlip);
    this._controller.setWheelSideFrictionStiffness(index, sideFriction);
  }
  update(dt: number, filter: QueryPredicate) {
    // Triggers are driven through, not over.
    this._controller.updateVehicle(dt, this.R.QueryFilterFlags.EXCLUDE_SENSORS, undefined, (other) =>
      filter(other.handle)
    );
  }
  wheelState(index: number, out: VehicleWheelState) {
    const c = this._controller;
    out.suspensionLength = c.wheelSuspensionLength(index) ?? 0;
    out.rotation = c.wheelRotation(index) ?? 0;
    out.steering = c.wheelSteering(index) ?? 0;
    out.inContact = c.wheelIsInContact(index);
    const p = c.wheelContactPoint(index);
    const n = c.wheelContactNormal(index);
    out.contactPoint.setXYZ(p?.x ?? 0, p?.y ?? 0, p?.z ?? 0);
    out.contactNormal.setXYZ(n?.x ?? 0, n?.y ?? 0, n?.z ?? 0);
    out.groundKey = out.inContact ? (c.wheelGroundObject(index)?.handle ?? -1) : -1;
    out.suspensionForce = c.wheelSuspensionForce(index) ?? 0;
    return out;
  }
  dispose() {
    this._world.removeVehicleController(this._controller);
  }
}

/** What holds a character up where a move leaves it: a surface facing up. */
interface Footing {
  /** How far above it the character's feet are; negative when sunk into it. */
  gap: number;
  key: number;
  point: Vector3;
  normal: Vector3;
}

/** How far above where a character moved the probe for its ground starts: ground it sank into no deeper than this lifts it back out. */
const PROBE_LIFT = 0.25;
/** A desired move shorter than this is none. */
const NO_MOVE = 1e-5;
/** The least upward lean of a normal that faces up, about 89.94 degrees from up: the controller's own test for a contact it stands on. */
const FACING_UP = 1e-3;
/** Farther than any collider reaches from its centre. */
const FAR = 1e4;
/** Beyond the skin, how far above a surface facing up a character still has footing on it. */
const FOOTING_EXTRA = 0.05;
const DOWN = { x: 0, y: -1, z: 0 };
const UP = { x: 0, y: 1, z: 0 };

/**
 * Rapier's character controller, with the ground found and snapped to here.
 *
 * @remarks
 * Rapier's own snap to the ground, and its push out of whatever a character overlaps when it asks
 * for no move, cast with the skin as the distance to keep. A cast that starts within that distance
 * of a large box misses it or hits it far too low (dimforge/rapier#1066, dimforge/parry#476), so a
 * character sinks into a large floor, or sticks on it. Here the controller only slides, steps and
 * climbs; the ground under the character is then read with a cast that keeps no distance, which
 * reads a large box right, and the character rests on it at twice the skin, since at the skin
 * itself the controller's casts along the floor graze it. The approach follows chichex/waica (MIT),
 * which works around the same fault.
 */
class RapierCharacter implements BackendCharacter {
  private readonly _controller: RController;
  private _settings: CharacterSettings;
  /** Whether the character had footing after its last move; null until it moves, and after a teleport. */
  private _footing: boolean | null;
  constructor(
    private readonly R: RapierAPI,
    private readonly _world: RWorld,
    settings: CharacterSettings
  ) {
    this._controller = _world.createCharacterController(settings.skinWidth);
    this._controller.setUp(UP);
    this._controller.setSlideEnabled(true);
    // The ground is snapped to in move()
    this._controller.disableSnapToGround();
    this._settings = settings;
    this._footing = null;
    this.configure(settings);
  }
  configure(s: CharacterSettings) {
    const c = this._controller;
    this._settings = s;
    c.setOffset(s.skinWidth);
    c.setMaxSlopeClimbAngle(s.slopeLimit);
    c.setMinSlopeSlideAngle(s.slideSlope);
    if (s.stepHeight > 0) {
      c.enableAutostep(s.stepHeight, s.stepMinWidth, false);
    } else {
      c.disableAutostep();
    }
    c.setApplyImpulsesToDynamicBodies(s.pushBodies);
    c.setCharacterMass(s.characterMass);
  }
  reset() {
    this._footing = null;
  }
  move(collider: BackendCollider, desired: Vector3, filter: QueryPredicate): CharacterMove {
    const self = collider as RCollider;
    const predicate = (other: RCollider) => filter(other.handle);
    const skin = this._settings.skinWidth;
    const restGap = skin * 2;
    const footingReach = skin + FOOTING_EXTRA;
    const rising = desired.y > 0;
    const hadFooting = this._footing ?? this.hasFooting(self, Vector3.zero(), predicate);
    const hits: CharacterMove['hits'] = [];
    const moved = new Vector3();
    // With no move, the controller pushes the character out of what it overlaps, and beside a
    // large box it reads overlap where there is a hair of gap
    if (desired.magnitude > NO_MOVE) {
      const c = this._controller;
      c.computeColliderMovement(
        self,
        vec(desired),
        // Triggers are walked through, not around.
        this.R.QueryFilterFlags.EXCLUDE_SENSORS,
        undefined,
        predicate
      );
      const m = c.computedMovement();
      moved.setXYZ(m.x, m.y, m.z);
      for (let i = 0; i < c.numComputedCollisions(); i++) {
        const hit = c.computedCollision(i);
        if (hit?.collider) {
          hits.push({
            key: hit.collider.handle,
            point: new Vector3(hit.witness1.x, hit.witness1.y, hit.witness1.z),
            normal: new Vector3(hit.normal1.x, hit.normal1.y, hit.normal1.z)
          });
        }
      }
    }
    let footing = this.footingUnder(self, moved, predicate);
    // Snapped when it had footing as the move began and does not rise: down a step or a slope, or
    // off an edge it walks over, as far as the snap reaches, or up out of ground it sank into
    if (hadFooting && !rising && footing && footing.gap - restGap <= this._settings.snapToGround) {
      moved.y += restGap - footing.gap;
      footing = { ...footing, gap: restGap };
    }
    this._footing = !!footing && footing.gap <= footingReach;
    // Grounded as the controller counts it, on anything facing up within reach, steep or not: a
    // character on a slope too steep to stand on keeps a small downward speed and slides off it.
    // A character rising from a jump is not
    const grounded = !rising && this._footing;
    if (grounded && !hits.some((hit) => hit.key === footing!.key)) {
      hits.push({ key: footing!.key, point: footing!.point, normal: footing!.normal });
    }
    return { movement: moved, grounded, hits };
  }
  dispose() {
    this._world.removeCharacterController(this._controller);
  }

  /** Whether something facing up is within reach under the character where `moved` leaves it. */
  private hasFooting(self: RCollider, moved: Vector3, predicate: (other: RCollider) => boolean) {
    const footing = this.footingUnder(self, moved, predicate);
    return !!footing && footing.gap <= this._settings.skinWidth + FOOTING_EXTRA;
  }
  /**
   * The surface facing up under the character where `moved` leaves it, or null when none is within
   * reach: its own collider cast straight down from {@link PROBE_LIFT} above, as far as it may snap.
   * When that cast finds nothing or starts inside something, the character may have sunk into its
   * ground deeper than the lift; when it has not, what the lifted collider starts inside is above
   * it (a low ceiling), and the cast starts where the character is instead.
   */
  private footingUnder(
    self: RCollider,
    moved: Vector3,
    predicate: (other: RCollider) => boolean
  ): Footing | null {
    const at = self.translation();
    const next = { x: at.x + moved.x, y: at.y + moved.y, z: at.z + moved.z };
    const skin = this._settings.skinWidth;
    const reach = Math.max(skin + FOOTING_EXTRA, this._settings.snapToGround + skin * 2);
    const lifted = this.castDown(
      self,
      { x: next.x, y: next.y + PROBE_LIFT, z: next.z },
      PROBE_LIFT + reach,
      predicate
    );
    // A hit at the very start is the lifted collider overlapping something, which a cast misreads
    if (lifted && lifted.time_of_impact > skin) {
      return this.footingOn(
        lifted.time_of_impact - PROBE_LIFT,
        lifted.collider.handle,
        lifted.witness1,
        lifted.normal1
      );
    }
    const sunk = this.sunkInto(self, next, predicate);
    if (sunk || !lifted) {
      return sunk;
    }
    const unlifted = this.castDown(self, next, reach, predicate);
    return unlifted
      ? this.footingOn(unlifted.time_of_impact, unlifted.collider.handle, unlifted.witness1, unlifted.normal1)
      : null;
  }
  /**
   * The ground a character at `next` sank into, or null when its feet are above what lies under its
   * centre: read with rays along the vertical through its centre, which read a large box right where
   * a cast that starts inside it does not. A box it overlaps from the side is not under its centre,
   * so it is not lifted onto it.
   */
  private sunkInto(
    self: RCollider,
    next: { x: number; y: number; z: number },
    predicate: (other: RCollider) => boolean
  ): Footing | null {
    const R = this.R;
    // From inside its own collider, a ray down leaves it at its bottom
    const below = self.castRay(new R.Ray(self.translation(), DOWN), FAR, false);
    if (below < 0) {
      return null;
    }
    const flags = R.QueryFilterFlags.EXCLUDE_SENSORS;
    const down = this._world.castRayAndGetNormal(
      new R.Ray(next, DOWN),
      below,
      true,
      flags,
      undefined,
      self,
      undefined,
      predicate
    );
    if (!down) {
      return null;
    }
    if (down.timeOfImpact > 0) {
      const point = { x: next.x, y: next.y - down.timeOfImpact, z: next.z };
      return this.footingOn(down.timeOfImpact - below, down.collider.handle, point, down.normal);
    }
    // The centre is inside the ground: a ray leaving a solid has the normal of the face it leaves by, turned inward
    const up = this._world.castRayAndGetNormal(
      new R.Ray(next, UP),
      below,
      false,
      flags,
      undefined,
      self,
      undefined,
      predicate
    );
    if (!up) {
      return null;
    }
    const point = { x: next.x, y: next.y + up.timeOfImpact, z: next.z };
    return this.footingOn(-(below + up.timeOfImpact), up.collider.handle, point, {
      x: -up.normal.x,
      y: -up.normal.y,
      z: -up.normal.z
    });
  }
  /** The collider cast straight down from `from`, keeping no distance to what it hits. */
  private castDown(
    self: RCollider,
    from: { x: number; y: number; z: number },
    reach: number,
    predicate: (other: RCollider) => boolean
  ) {
    return this._world.castShape(
      from,
      self.rotation(),
      DOWN,
      self.shape,
      0,
      reach,
      true,
      this.R.QueryFilterFlags.EXCLUDE_SENSORS,
      undefined,
      self,
      undefined,
      predicate
    );
  }
  /** What holds the character up `gap` above a surface, or null when the surface does not face up. */
  private footingOn(
    gap: number,
    key: number,
    point: { x: number; y: number; z: number },
    normal: { x: number; y: number; z: number }
  ): Footing | null {
    if (normal.y < FACING_UP) {
      return null;
    }
    return {
      gap,
      key,
      point: new Vector3(point.x, point.y, point.z),
      normal: new Vector3(normal.x, normal.y, normal.z)
    };
  }
}

/** @internal */
export class RapierWorld implements BackendWorld {
  private readonly _world: RWorld;
  private readonly _events: InstanceType<RapierAPI['EventQueue']>;
  constructor(private readonly R: RapierAPI) {
    this._world = new R.World({ x: 0, y: -9.81, z: 0 });
    // autoDrain: events left undrained are dropped at the next step.
    this._events = new R.EventQueue(true);
  }
  setGravity(gravity: Vector3) {
    this._world.gravity = vec(gravity);
  }
  createBody(desc: BodyDesc): BackendBody {
    const R = this.R;
    const d = new R.RigidBodyDesc(bodyType(R, desc.motionType))
      .setTranslation(desc.position.x, desc.position.y, desc.position.z)
      .setRotation(quat(desc.rotation))
      .setLinearDamping(desc.linearDamping)
      .setAngularDamping(desc.angularDamping)
      .setGravityScale(desc.gravityScale)
      .setCcdEnabled(desc.ccd)
      .setCanSleep(desc.canSleep);
    if (desc.motionType === 'dynamic') {
      d.setAdditionalMass(Math.max(desc.mass, 1e-6));
    }
    const body = new RapierBody(R, this._world.createRigidBody(d));
    const t = desc.translationAxes;
    const r = desc.rotationAxes;
    if (!t[0] || !t[1] || !t[2] || !r[0] || !r[1] || !r[2]) {
      body.setEnabledAxes(t, r);
    }
    return body;
  }
  removeBody(body: BackendBody) {
    this._world.removeRigidBody((body as RapierBody).body);
  }
  createCollider(
    body: BackendBody,
    shape: ShapeDesc,
    position: Vector3,
    rotation: Quaternion,
    material: ColliderMaterialDesc
  ): BackendCollider | null {
    const R = this.R;
    let d: InstanceType<RapierAPI['ColliderDesc']> | null;
    switch (shape.type) {
      case 'box':
        d = R.ColliderDesc.cuboid(shape.halfExtents.x, shape.halfExtents.y, shape.halfExtents.z);
        break;
      case 'sphere':
        d = R.ColliderDesc.ball(shape.radius);
        break;
      case 'capsule':
        d = R.ColliderDesc.capsule(shape.halfHeight, shape.radius);
        break;
      case 'cylinder':
        d = R.ColliderDesc.cylinder(shape.halfHeight, shape.radius);
        break;
      case 'trimesh':
        d = R.ColliderDesc.trimesh(
          shape.vertices,
          shape.indices,
          R.TriMeshFlags.MERGE_DUPLICATE_VERTICES |
            R.TriMeshFlags.DELETE_DEGENERATE_TRIANGLES |
            R.TriMeshFlags.DELETE_DUPLICATE_TRIANGLES |
            // Without it, a body sliding over a flat mesh catches on the edges
            // between triangles and hops.
            R.TriMeshFlags.FIX_INTERNAL_EDGES
        );
        break;
      case 'convex':
        d = R.ColliderDesc.convexHull(shape.points);
        break;
      case 'heightfield':
        // Rapier counts cells, not samples.
        d = R.ColliderDesc.heightfield(
          shape.rows - 1,
          shape.cols - 1,
          shape.heights,
          vec(shape.scale),
          R.HeightFieldFlags.FIX_INTERNAL_EDGES
        );
        break;
    }
    if (!d) {
      return null;
    }
    d.setTranslation(position.x, position.y, position.z)
      .setRotation(quat(rotation))
      .setFriction(material.friction)
      .setRestitution(material.restitution)
      .setSensor(material.isTrigger)
      .setCollisionGroups(material.groups)
      .setActiveEvents(R.ActiveEvents.COLLISION_EVENTS)
      // Mass lives on the body (RigidBody.mass), not in collider densities.
      .setDensity(0);
    if (material.isTrigger) {
      // A trigger with no rigid body is fixed; by default Rapier reports nothing
      // between fixed or kinematic colliders, so a trigger zone could not sense
      // a kinematic character.
      d.setActiveCollisionTypes(
        R.ActiveCollisionTypes.DEFAULT |
          R.ActiveCollisionTypes.KINEMATIC_FIXED |
          R.ActiveCollisionTypes.KINEMATIC_KINEMATIC
      );
    }
    return this._world.createCollider(d, (body as RapierBody).body);
  }
  removeCollider(collider: BackendCollider) {
    this._world.removeCollider(collider as RCollider, true);
  }
  createJoint(desc: JointDesc, body1: BackendBody, body2: BackendBody): BackendJoint {
    const R = this.R;
    const a1 = vec(desc.anchor1);
    const a2 = vec(desc.anchor2);
    const x = { x: 1, y: 0, z: 0 };
    let data: ReturnType<RapierAPI['JointData']['fixed']>;
    switch (desc.type) {
      case 'fixed':
        data = R.JointData.fixed(a1, quat(desc.frame1), a2, quat(desc.frame2));
        break;
      case 'hinge':
        data = R.JointData.revolute(a1, a2, x);
        break;
      case 'slider':
        data = R.JointData.prismatic(a1, a2, x);
        break;
      case 'ball':
        data = R.JointData.spherical(a1, a2);
        break;
      case 'rope':
        data = R.JointData.rope(desc.length, a1, a2);
        break;
      case 'spring':
        data = R.JointData.spring(desc.length, desc.stiffness, desc.damping, a1, a2);
        break;
    }
    const joint = this._world.createImpulseJoint(
      data,
      (body1 as RapierBody).body,
      (body2 as RapierBody).body,
      true
    );
    if (desc.type === 'hinge' || desc.type === 'slider' || desc.type === 'ball') {
      // Rapier derives these frames from the axis alone, separately for each
      // body, so the two seldom agree about where angle 0 is. Both are set from
      // the one world frame instead: the joint starts at 0 in the pose it was
      // placed in.
      joint.setLocalFrame1(a1, quat(desc.frame1));
      joint.setLocalFrame2(a2, quat(desc.frame2));
    }
    joint.setContactsEnabled(desc.collideConnected);
    return new RapierJoint(joint, desc.type);
  }
  removeJoint(joint: BackendJoint) {
    const j = (joint as RapierJoint).joint;
    // Removing either body has already taken the joint with it.
    if (j.isValid()) {
      this._world.removeImpulseJoint(j, true);
    }
  }
  createCharacter(settings: CharacterSettings): BackendCharacter {
    return new RapierCharacter(this.R, this._world, settings);
  }
  createVehicle(chassis: BackendBody, forwardAxis: number, wheels: VehicleWheelDesc[]): BackendVehicle {
    return new RapierVehicle(this.R, this._world, chassis as RapierBody, forwardAxis, wheels);
  }
  syncColliders() {
    this._world.propagateModifiedBodyPositionsToColliders();
  }
  updateQueries() {
    // The query structure is rebuilt by a step; a step of zero time moves nothing. Gravity
    // and velocities integrate over the timestep, and no event queue is given, so no
    // contacts are reported either.
    const dt = this._world.timestep;
    this._world.timestep = 0;
    this._world.propagateModifiedBodyPositionsToColliders();
    this._step();
    this._world.timestep = dt;
  }
  colliderKey(collider: BackendCollider) {
    return (collider as RCollider).handle;
  }
  colliderTriangles(collider: BackendCollider) {
    const c = collider as RCollider;
    const type = c.shape.type;
    if (type !== this.R.ShapeType.TriMesh && type !== this.R.ShapeType.ConvexPolyhedron) {
      return null;
    }
    const indices = c.indices();
    return indices ? { vertices: c.vertices(), indices } : null;
  }
  setColliderGroups(collider: BackendCollider, groups: number) {
    (collider as RCollider).setCollisionGroups(groups);
  }
  step(dt: number, onCollision?: CollisionCallback) {
    this._world.timestep = dt;
    this._step(this._events);
    if (onCollision) {
      this._events.drainCollisionEvents(onCollision);
    }
  }
  /**
   * World.step without what it does after the pipeline step: wrapping the soft
   * bodies, proxies and colliders that tears split off, which visits every
   * body and collider across the wasm boundary - milliseconds a step in a
   * scene of a few hundred colliders. This world makes no soft bodies, so
   * nothing is ever created or removed but through it, and removing keeps the
   * wrappers in step on its own.
   */
  private _step(events?: InstanceType<RapierAPI['EventQueue']>) {
    const w = this._world;
    w.physicsPipeline.step(
      w.gravity,
      w.integrationParameters,
      w.islands,
      w.broadPhase,
      w.narrowPhase,
      w.bodies,
      w.colliders,
      w.softBodies,
      w.impulseJoints,
      w.multibodyJoints,
      w.ccdSolver,
      events
    );
  }
  contactInfo(c1: BackendCollider, c2: BackendCollider): PhysicsContactInfo | null {
    const normal = new Vector3();
    const points: Vector3[] = [];
    let impulse = 0;
    let found = false;
    this._world.contactPair(c1 as RCollider, c2 as RCollider, (manifold, flipped) => {
      // The first manifold sets the normal; compound shapes may have several.
      if (!found) {
        const n = manifold.normal();
        normal.setXYZ(n.x, n.y, n.z);
        if (flipped) {
          normal.scaleBy(-1);
        }
      }
      found = true;
      for (let i = 0; i < manifold.numSolverContacts(); i++) {
        const p = manifold.solverContactPoint(i);
        if (p) {
          points.push(new Vector3(p.x, p.y, p.z));
        }
      }
      for (let i = 0; i < manifold.numContacts(); i++) {
        impulse += manifold.contactImpulse(i);
      }
    });
    return found ? { normal, points, impulse } : null;
  }
  castRay(origin: Vector3, direction: Vector3, maxDistance: number, filter: QueryPredicate) {
    let best: BackendRayHit | null = null;
    for (const o of rayOrigins(origin, direction)) {
      const hit = this._world.castRayAndGetNormal(
        new this.R.Ray(o, vec(direction)),
        maxDistance,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        (c) => filter(c.handle)
      );
      if (hit && (!best || hit.timeOfImpact < best.distance)) {
        best = {
          key: hit.collider.handle,
          distance: hit.timeOfImpact,
          normal: new Vector3(hit.normal.x, hit.normal.y, hit.normal.z)
        };
      }
    }
    return best;
  }
  castRayAll(origin: Vector3, direction: Vector3, maxDistance: number, filter: QueryPredicate) {
    // Nearest hit per collider, over every origin cast from.
    const hits = new Map<number, BackendRayHit>();
    for (const o of rayOrigins(origin, direction)) {
      this._world.intersectionsWithRay(
        new this.R.Ray(o, vec(direction)),
        maxDistance,
        true,
        (hit) => {
          const key = hit.collider.handle;
          const prev = hits.get(key);
          if (!prev || hit.timeOfImpact < prev.distance) {
            hits.set(key, {
              key,
              distance: hit.timeOfImpact,
              normal: new Vector3(hit.normal.x, hit.normal.y, hit.normal.z)
            });
          }
          return true;
        },
        undefined,
        undefined,
        undefined,
        undefined,
        (c) => filter(c.handle)
      );
    }
    // Ties broken by key, so the order never depends on traversal order.
    return [...hits.values()].sort((a, b) => a.distance - b.distance || a.key - b.key);
  }
  castShape(
    shape: ShapeDesc,
    position: Vector3,
    rotation: Quaternion,
    direction: Vector3,
    maxDistance: number,
    filter: QueryPredicate
  ): BackendShapeHit | null {
    const hit = this._world.castShape(
      vec(position),
      quat(rotation),
      vec(direction),
      this._shape(shape),
      0,
      maxDistance,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      (c) => filter(c.handle)
    );
    return hit
      ? {
          key: hit.collider.handle,
          distance: hit.time_of_impact,
          point: new Vector3(hit.witness1.x, hit.witness1.y, hit.witness1.z),
          normal: new Vector3(hit.normal1.x, hit.normal1.y, hit.normal1.z)
        }
      : null;
  }
  overlapShape(shape: ShapeDesc, position: Vector3, rotation: Quaternion, filter: QueryPredicate) {
    const keys: number[] = [];
    this._world.intersectionsWithShape(
      vec(position),
      quat(rotation),
      this._shape(shape),
      (c) => {
        keys.push(c.handle);
        return true;
      },
      undefined,
      undefined,
      undefined,
      undefined,
      (c) => filter(c.handle)
    );
    return keys.sort((a, b) => a - b);
  }
  overlapPoint(point: Vector3, filter: QueryPredicate) {
    const keys: number[] = [];
    this._world.intersectionsWithPoint(
      vec(point),
      (c) => {
        keys.push(c.handle);
        return true;
      },
      undefined,
      undefined,
      undefined,
      undefined,
      (c) => filter(c.handle)
    );
    return keys.sort((a, b) => a - b);
  }
  dispose() {
    this._events.free();
    this._world.free();
  }
  private _shape(shape: ShapeDesc): RShape {
    const R = this.R;
    switch (shape.type) {
      case 'box':
        return new R.Cuboid(shape.halfExtents.x, shape.halfExtents.y, shape.halfExtents.z);
      case 'sphere':
        return new R.Ball(shape.radius);
      case 'capsule':
        return new R.Capsule(shape.halfHeight, shape.radius);
      case 'cylinder':
        return new R.Cylinder(shape.halfHeight, shape.radius);
      default:
        throw new Error(`Shape type '${shape.type}' cannot be used in queries`);
    }
  }
}
