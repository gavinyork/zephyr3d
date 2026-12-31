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

function isDynamic(collider: RCollider) {
  return collider.parent()?.isDynamic() ?? false;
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
  getVelocityAt(point: Vector3, out: Vector3) {
    const v = this.body.velocityAtPoint(vec(point));
    return out.setXYZ(v.x, v.y, v.z);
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

/** What is left of a move that goes into a surface, along it. */
function slideAlong(move: Vector3, normal: Vector3) {
  return Vector3.combine(move, normal, 1, -Math.min(0, Vector3.dot(move, normal)), new Vector3());
}

/** A surface as an upright wall; a flat ceiling as it is. */
function flattened(normal: Vector3) {
  const level = new Vector3(normal.x, 0, normal.z);
  return level.magnitude > 1e-2 ? level.inplaceNormalize() : normal;
}

/** The surface a move goes into the most, or null when it goes into none. */
function mostAgainst(move: Vector3, normals: readonly Vector3[]) {
  let most = -1e-6;
  let found: Vector3 | null = null;
  for (const normal of normals) {
    const into = Vector3.dot(move, normal);
    if (into < most) {
      most = into;
      found = normal;
    }
  }
  return found;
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
/** Beyond the skin, how far ahead a move looks, as a multiple of the skin: what it meets at a flat angle is near it before it is on its way. */
const LOOK_AHEAD = 8;
/** Most surfaces one move slides along. */
const SLIDE_PASSES = 8;
/** How much of what it lacks of the skin a character gets back each time it meets what it slides along: at a flat angle it comes nearer to that unseen. */
const SKIN_REGAIN = 0.25;
/** Two surfaces are the same one, or two sides of a gap, when the sine of the angle between them is smaller: they have no line in common to go along. */
const NO_CREASE = 0.02;
/** A character pressed down that gets on by less than this share of the way is held up. */
const HELD_SHARE = 0.6;
/** Farther than any collider reaches from its centre. */
const FAR = 1e4;
/** The least upward lean of ground that is level enough for the bottom of a round character to be right above where it touches it: within 2.5 degrees. */
const LEVEL = 0.999;
/** Beyond the skin, how far above a surface facing up a character still has footing on it. */
const FOOTING_EXTRA = 0.05;
/**
 * Beyond the skin kept from a step's face, how far forward a step up moves the
 * character at least, however slowly it walks: less leaves its rounded bottom below the step's edge.
 */
const STEP_MIN_FORWARD = 0.02;
/** Cosine of the most a step up turns from the way the character walks, toward the contact it walks into: 75 degrees. */
const STEP_TURN_COS = Math.cos((75 * Math.PI) / 180);
/** How much more than needed a character keeps to what it is taken away from or lifted up to, so that it does not touch it again at once. */
const APART_EXTRA = 1e-3;
/** Most a character is taken out of what it overlaps by one move, as a share of its height. */
const APART_MAX = 0.25;
/** Times what a character overlaps is gone through by one move: out of one thing it may get into another. */
const APART_PASSES = 4;
const DOWN = { x: 0, y: -1, z: 0 };
const UP = { x: 0, y: 1, z: 0 };

/** A surface a character met on its way. */
interface SlideHit {
  collider: RCollider;
  point: Vector3;
  normal: Vector3;
}

/**
 * Moves a character by shape casts: along what is in its way, up steps, and after the ground.
 *
 * @remarks
 * Rapier's own character controller casts with the skin as the distance to keep. A cast that starts
 * within that distance of a large box misses it or hits it far too low (dimforge/rapier#1066,
 * dimforge/parry#476), so a character sinks into a large floor, or sticks on it. Between two surfaces
 * that are both nearer than the skin, or wedged on two edges, it goes from one to the other until it
 * runs out of passes, and does not move at all. Under the edge of a low ceiling it is led down into
 * the ground, and then held between the two.
 *
 * Here the casts keep no distance, which reads a large box right and lets a character go along what is
 * nearer than the skin, and the skin is taken off the way afterwards. What is too steep to walk up and
 * what is slid down follow the rules of Rapier's controller. Where two surfaces are in the way it goes
 * along the line they meet in, and what holds it from going down holds it up, as in Jolt Physics'
 * CharacterVirtual (MIT). The ground is read with a cast of its own and the character rests on it at
 * twice the skin, which follows chichex/waica (MIT).
 *
 * Rapier's controller still pushes the dynamic bodies that are in the way. What a character stands on
 * takes it along by {@link RapierCharacter.carry}, and what is moved into it gets it out of the way by
 * {@link RapierCharacter.keepApart}.
 */
class RapierCharacter implements BackendCharacter {
  /** Pushes the dynamic bodies that are in the way */
  private readonly _pusher: RController;
  private _settings: CharacterSettings;
  /** Whether the character had footing after its last move; null until it moves, and after a teleport. */
  private _footing: boolean | null;
  /** Whether that is flat enough to stand on without sliding down. */
  private _isStanding: boolean;
  constructor(
    private readonly R: RapierAPI,
    private readonly _world: RWorld,
    settings: CharacterSettings
  ) {
    const pusher = _world.createCharacterController(settings.skinWidth);
    pusher.setApplyImpulsesToDynamicBodies(true);
    pusher.setUp(UP);
    pusher.setSlideEnabled(true);
    pusher.disableSnapToGround();
    pusher.disableAutostep();
    this._pusher = pusher;
    this._settings = settings;
    this._footing = null;
    this._isStanding = false;
    this.configure(settings);
  }
  configure(s: CharacterSettings) {
    this._settings = s;
    const pusher = this._pusher;
    pusher.setOffset(s.skinWidth);
    pusher.setMaxSlopeClimbAngle(s.slopeLimit);
    pusher.setMinSlopeSlideAngle(s.slideSlope);
    pusher.setCharacterMass(s.characterMass);
  }
  reset() {
    this._footing = null;
    this._isStanding = false;
  }
  move(collider: BackendCollider, desired: Vector3, filter: QueryPredicate): CharacterMove {
    const self = collider as RCollider;
    const predicate = (other: RCollider) => filter(other.handle);
    const apart = this.keepApart(self, predicate);
    if (!apart) {
      return this.moveOn(self, desired, predicate);
    }
    // What it is still inside would hold it fast, or be taken for ground it sank into
    const { moved, inside } = apart;
    const others =
      inside.length > 0
        ? (other: RCollider) => predicate(other) && !inside.includes(other.handle)
        : predicate;
    // The controller moves the collider from where it is
    const from = self.translation();
    self.setTranslation({ x: from.x + moved.x, y: from.y + moved.y, z: from.z + moved.z });
    const result = this.moveOn(self, desired, others);
    self.setTranslation(from);
    result.movement.addBy(moved);
    return result;
  }
  carry(collider: BackendCollider, displacement: Vector3, filter: QueryPredicate) {
    if (displacement.magnitude <= NO_MOVE) {
      return displacement.clone();
    }
    const self = collider as RCollider;
    const predicate = (other: RCollider) => filter(other.handle);
    return this.slide(self, self.translation(), displacement, predicate, displacement.y <= 0).moved;
  }
  dispose() {
    this._world.removeCharacterController(this._pusher);
  }

  /**
   * How far a character gets from a place, sliding along what is in the way.
   *
   * @param isStanding - Whether it stands on the ground: what its head meets does not lead it down
   *   into that then, but is in its way like a wall.
   */
  private slide(
    self: RCollider,
    from: { x: number; y: number; z: number },
    desired: Vector3,
    predicate: (other: RCollider) => boolean,
    isStanding: boolean
  ): { moved: Vector3; hits: SlideHit[] } {
    const skin = this._settings.skinWidth;
    const moved = new Vector3();
    const hits: SlideHit[] = [];
    // The surfaces it met since it last got on
    let met: Vector3[] = [];
    let left = desired;
    for (let pass = 0; pass < SLIDE_PASSES; pass++) {
      const length = left.magnitude;
      if (length <= NO_MOVE) {
        break;
      }
      const dir = Vector3.scale(left, 1 / length);
      const at = { x: from.x + moved.x, y: from.y + moved.y, z: from.z + moved.z };
      const hit = this.castAlong(self, at, dir, length + skin * LOOK_AHEAD, predicate);
      const approach = hit ? -(hit.normal1.x * dir.x + hit.normal1.y * dir.y + hit.normal1.z * dir.z) : 0;
      if (!hit || approach <= 1e-4) {
        moved.addBy(left);
        break;
      }
      const free = Math.max(0, hit.time_of_impact - skin / approach);
      if (free >= length) {
        moved.addBy(left);
        break;
      }
      const normal = new Vector3(hit.normal1.x, hit.normal1.y, hit.normal1.z);
      hits.push({
        collider: hit.collider,
        point: new Vector3(hit.witness1.x, hit.witness1.y, hit.witness1.z),
        normal
      });
      moved.addBy(Vector3.scale(dir, free));
      left = Vector3.scale(left, 1 - free / length);
      if (free > 1e-4) {
        met = [];
      }
      const surface = isStanding && normal.y < -FACING_UP ? flattened(normal) : normal;
      let next = this.along(left, surface, desired, isStanding);
      if (surface !== normal) {
        // Nor up along the ground against it
        next.y = Math.min(next.y, 0);
      }
      const other = mostAgainst(next, met);
      if (other) {
        // Between the two only along the line they meet in, and not even there against a third
        const crease = Vector3.cross(surface, other, new Vector3());
        const sine = crease.magnitude;
        if (sine > NO_CREASE) {
          next = Vector3.scale(crease, Vector3.dot(next, crease) / (sine * sine));
          if (mostAgainst(next, met)) {
            break;
          }
        }
      } else {
        const gap = hit.time_of_impact * approach;
        if (gap < skin && next.magnitude > NO_MOVE) {
          next = Vector3.combine(next, normal, 1, (skin - gap) * SKIN_REGAIN, new Vector3());
        }
      }
      // Never back
      if (Vector3.dot(next, desired) <= 0) {
        break;
      }
      met.push(surface);
      left = next;
    }
    return { moved, hits };
  }
  /**
   * What is left of a move along a surface it goes into: neither up what is too steep to walk up, unless
   * it is to rise, nor down what is flat enough to stand on by its own weight alone. Standing, it walks
   * up the latter as fast as on level ground.
   */
  private along(left: Vector3, normal: Vector3, desired: Vector3, isStanding: boolean) {
    const { slopeLimit, slideSlope } = this._settings;
    const holds = normal.y >= Math.cos(slideSlope);
    if (isStanding && holds) {
      return new Vector3(left.x, -(left.x * normal.x + left.z * normal.z) / normal.y, left.z);
    }
    const tangent = slideAlong(left, normal);
    if (normal.y < 0) {
      return tangent;
    }
    const isWall = normal.y <= Math.cos(slopeLimit);
    const level = new Vector3(-normal.z, 0, normal.x);
    const size = level.magnitude;
    const sideways =
      size > 1e-6 ? Vector3.scale(level, Vector3.dot(tangent, level) / (size * size)) : Vector3.zero();
    const climbs = tangent.y > 0 && desired.y <= 0;
    const slips = tangent.y < 0 && desired.x * normal.x + desired.z * normal.z <= 0;
    return (isWall && climbs) || (holds && slips) ? sideways : tangent;
  }
  /** Moves the character from where its collider is. */
  private moveOn(self: RCollider, desired: Vector3, predicate: (other: RCollider) => boolean): CharacterMove {
    const skin = this._settings.skinWidth;
    const restGap = skin * 2;
    const footingReach = skin + FOOTING_EXTRA;
    const rising = desired.y > 0;
    const hadFooting = this._footing ?? this.hasFooting(self, Vector3.zero(), predicate);
    const isStanding = hadFooting && !rising && this._isStanding;
    const hits: CharacterMove['hits'] = [];
    let moved = new Vector3();
    // Standing, it goes after the ground below: pressed down it would be under what it is lifted into again
    const way = isStanding ? new Vector3(desired.x, 0, desired.z) : desired;
    if (way.magnitude > NO_MOVE) {
      const slid = this.slide(self, self.translation(), way, predicate, isStanding);
      moved = slid.moved;
      const pushed = new Set<number>();
      for (const { collider, point, normal } of slid.hits) {
        hits.push({ key: collider.handle, point, normal });
        if (isDynamic(collider)) {
          pushed.add(collider.handle);
        }
      }
      if (this._settings.pushBodies && pushed.size > 0) {
        this._pusher.computeColliderMovement(
          self,
          vec(desired),
          this.R.QueryFilterFlags.EXCLUDE_SENSORS,
          undefined,
          (other) => pushed.has(other.handle)
        );
      }
      if (hadFooting && !rising && this._settings.stepHeight > 0) {
        const step = this.stepUp(self, desired, moved, slid.hits, predicate);
        if (step) {
          moved.addBy(step);
        }
      }
    }
    let footing = this.footingUnder(self, moved, predicate);
    // Snapped when it had footing as the move began and does not rise: down a step or a slope, or
    // off an edge it walks over, as far as the snap reaches, or up out of ground it sank into
    if (hadFooting && !rising && footing && footing.gap - restGap <= this._settings.snapToGround) {
      const lift = this.headroom(self, moved, restGap - footing.gap, predicate);
      moved.y += lift;
      footing = { ...footing, gap: footing.gap + lift };
    }
    if (!rising && !(footing && footing.gap <= footingReach) && (hadFooting || hits.length > 0)) {
      footing = this.heldBy(self, moved, predicate) ?? footing;
    }
    this._footing = !!footing && footing.gap <= footingReach;
    this._isStanding = this._footing && footing!.normal.y >= Math.cos(this._settings.slideSlope);
    // Grounded as the controller counts it, on anything facing up within reach, steep or not: a
    // character on a slope too steep to stand on keeps a small downward speed and slides off it.
    // A character rising from a jump is not
    const grounded = !rising && this._footing;
    if (grounded && !hits.some((hit) => hit.key === footing!.key)) {
      hits.push({ key: footing!.key, point: footing!.point, normal: footing!.normal });
    }
    return { movement: moved, grounded, ground: grounded ? footing!.key : null, hits };
  }

  /**
   * How far the character has to go to be clear of kinematic bodies, which are moved into it or it
   * into them: other characters, doors, lifts. Null when nothing is too near.
   *
   * @remarks
   * Goes through what is near as Rapier's `check_and_fix_penetrations` does, which only runs when the
   * character is not to move, but sweeps the way out, so that it does not lead into a wall.
   *
   * @returns The way out, and the handles of what it is still inside after that, for want of room or
   * because it was in too deep for one move.
   */
  private keepApart(
    self: RCollider,
    predicate: (other: RCollider) => boolean
  ): { moved: Vector3; inside: number[] } | null {
    const shape = self.shape as InstanceType<RapierAPI['Capsule']>;
    const at = self.translation();
    const rotation = self.rotation();
    const skin = this._settings.skinWidth;
    const gap = skin + APART_EXTRA;
    const height = shape.halfHeight + shape.radius;
    const near: RCollider[] = [];
    this._world.collidersWithAabbIntersectingAabb(
      at,
      { x: shape.radius + gap, y: height + gap, z: shape.radius + gap },
      (other) => {
        if (other !== self && other.parent()?.isKinematic() && !other.isSensor() && predicate(other)) {
          near.push(other);
        }
        return true;
      }
    );
    // Another character on the way out makes room in turn, or is got out of by the next pass
    const fixed = (other: RCollider) => !other.parent()?.isKinematic() && predicate(other);
    let left = height * 2 * APART_MAX;
    let inside: number[] = [];
    const moved = new Vector3();
    for (let pass = 0; pass < APART_PASSES && near.length > 0; pass++) {
      let corrected = false;
      inside = [];
      for (const other of near) {
        const place = { x: at.x + moved.x, y: at.y + moved.y, z: at.z + moved.z };
        const contact = other.contactShape(shape, place, rotation, gap);
        // What it stands on is kept at a distance of its own
        if (!contact || contact.distance >= (contact.normal1.y > FACING_UP ? 0 : skin - 1e-4)) {
          continue;
        }
        // Two characters in the very same place are told to touch
        if (contact.distance < NO_MOVE) {
          inside.push(other.handle);
        }
        const out = contact.normal1;
        const push = Math.min(gap - contact.distance, left);
        if (push < NO_MOVE) {
          continue;
        }
        const hit = this.castAlong(self, place, out, push, fixed);
        const free = hit ? Math.min(push, hit.time_of_impact - skin) : push;
        if (free < NO_MOVE) {
          continue;
        }
        moved.x += out.x * free;
        moved.y += out.y * free;
        moved.z += out.z * free;
        left -= free;
        corrected = true;
      }
      if (!corrected) {
        break;
      }
    }
    return moved.magnitudeSq > 0 || inside.length > 0 ? { moved, inside } : null;
  }

  /**
   * Walks the character up a step it was stopped at, after it slid along that: up by
   * as much as the step height, forward by what the move fell short of, and down onto the step,
   * which must be no lower than where it started and not too steep to stand on. Returns how much
   * further it moves, or null when it does not step.
   *
   * @remarks
   * Follows the stair walk of Jolt Physics' CharacterVirtual (MIT). Moved forward by no more
   * than what is left of the move, at a walk the rounded bottom would land on the step's edge and
   * slide back off it. Therefore it steps forward at least
   * {@link STEP_MIN_FORWARD} past the skin it keeps from the step's face, and where it lands on the
   * edge, the floor is read the step's least width further on, which it is let to stand on when that
   * floor is not too steep. The forward pass is a straight cast, where Jolt's slides.
   */
  private stepUp(
    self: RCollider,
    desired: Vector3,
    moved: Vector3,
    hits: readonly SlideHit[],
    predicate: (other: RCollider) => boolean
  ): Vector3 | null {
    const s = this._settings;
    const skin = s.skinWidth;
    const wanted = Math.hypot(desired.x, desired.z);
    if (wanted < NO_MOVE) {
      return null;
    }
    const forward = { x: desired.x / wanted, z: desired.z / wanted };
    // Only what it moved the way it wanted to counts: sliding down a slope while it walks up it does not
    const achieved = Math.max(0, moved.x * forward.x + moved.z * forward.z);
    if (achieved + 1e-4 >= wanted) {
      return null;
    }
    // The contacts too steep to stand on that it walks into, as the horizontal way into each; the
    // step goes toward the one most against the way it walks, so it steps up stairs it walks along
    // at an angle. Dynamic bodies are pushed, not stepped onto. A slope it slides down is too steep
    // to stand on even where it can walk up it: on a step's edge the rounded bottom rests on such a
    // slope, and walking slowly it slides back off it
    const minUp = Math.cos(Math.min(s.slopeLimit, s.slideSlope));
    const into: { x: number; z: number }[] = [];
    let dir = forward;
    let best = STEP_TURN_COS;
    for (const { collider, normal: n } of hits) {
      if (n.y >= minUp || n.x * forward.x + n.z * forward.z >= 0) {
        continue;
      }
      const len = Math.hypot(n.x, n.z);
      if (len < 1e-6 || isDynamic(collider)) {
        continue;
      }
      const way = { x: -n.x / len, z: -n.z / len };
      into.push(way);
      const dot = way.x * forward.x + way.z * forward.z;
      if (dot > best) {
        best = dot;
        dir = way;
      }
    }
    if (into.length === 0) {
      return null;
    }
    const start = self.translation();
    const at = { x: start.x + moved.x, y: start.y + moved.y, z: start.z + moved.z };
    let lift = s.stepHeight;
    const above = this.castAlong(self, at, UP, lift, predicate);
    if (above) {
      lift = above.time_of_impact - skin;
      if (lift < 1e-6) {
        return null;
      }
    }
    const raised = { x: at.x, y: at.y + lift, z: at.z };
    const length = Math.max(skin + STEP_MIN_FORWARD, wanted - achieved);
    const ahead = this.advance(self, raised, dir, length, predicate);
    if (ahead * ahead < 1e-8) {
      return null;
    }
    // Moving toward none of the contacts is sliding along them, which the move already did
    const progress = into.some((way) => {
      const dot = way.x * dir.x + way.z * dir.z;
      return dot > Math.SQRT1_2 && dot * ahead > 0.05 * length;
    });
    if (!progress) {
      return null;
    }
    const over = { x: raised.x + dir.x * ahead, y: raised.y, z: raised.z + dir.z * ahead };
    const land = this.castAlong(self, over, DOWN, lift, predicate);
    if (!land || land.time_of_impact <= 0 || isDynamic(land.collider)) {
      return null;
    }
    let normal = land.normal1;
    if (normal.y < minUp) {
      // Landed on the edge: the floor further on must hold it, and lie further than the step
      if (s.stepMinWidth <= 0) {
        return null;
      }
      const further = this.advance(self, raised, dir, s.stepMinWidth, predicate);
      if (further * further <= ahead * ahead + 1e-8) {
        return null;
      }
      const beyond = { x: raised.x + dir.x * further, y: raised.y, z: raised.z + dir.z * further };
      const test = this.castAlong(self, beyond, DOWN, lift, predicate);
      if (!test || test.normal1.y < minUp) {
        return null;
      }
      normal = test.normal1;
    }
    // Resting twice the skin above it, as on any ground
    const step = new Vector3(dir.x * ahead, lift - land.time_of_impact + skin * 2, dir.z * ahead);
    // A step that gains no height against what it lands on is no step
    if (step.x * normal.x + step.y * normal.y + step.z * normal.z < 1e-4) {
      return null;
    }
    return step;
  }
  /** How far the collider moves from `from` along `dir`, up to `length`, keeping the skin to what it hits. */
  private advance(
    self: RCollider,
    from: { x: number; y: number; z: number },
    dir: { x: number; z: number },
    length: number,
    predicate: (other: RCollider) => boolean
  ) {
    const hit = this.castAlong(self, from, { x: dir.x, y: 0, z: dir.z }, length, predicate);
    return hit ? Math.max(0, hit.time_of_impact - this._settings.skinWidth) : length;
  }
  /** The collider cast from `from` along `dir`, keeping no distance to what it hits; what it starts inside and moves out of is not hit. */
  private castAlong(
    self: RCollider,
    from: { x: number; y: number; z: number },
    dir: { x: number; y: number; z: number },
    length: number,
    predicate: (other: RCollider) => boolean
  ) {
    return this._world.castShape(
      from,
      self.rotation(),
      dir,
      self.shape,
      0,
      length,
      false,
      this.R.QueryFilterFlags.EXCLUDE_SENSORS,
      undefined,
      self,
      undefined,
      predicate
    );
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
    const under = this.groundUnder(self, next, reach, predicate);
    const footingAt = (lift: number) => {
      const from = { x: next.x, y: next.y + lift, z: next.z };
      const hit = this.castAlong(self, from, DOWN, lift + reach, predicate);
      // A hit at the very start is the lifted collider overlapping something, which a cast misreads
      if (!hit || (lift > 0 && hit.time_of_impact <= skin)) {
        return null;
      }
      const key = hit.collider.handle;
      const footing = this.footingOn(hit.time_of_impact - lift, key, hit.witness1, hit.normal1);
      // The lowest point of the character is what touches level ground. The top of a box of a kilometer
      // is read more than a hand off by the cast, but not by the ray
      return footing && footing.normal.y > LEVEL && under?.key === key ? under : footing;
    };
    const footing = footingAt(PROBE_LIFT);
    if (footing) {
      return footing;
    }
    return under && under.gap < 0 ? under : (footingAt(0) ?? under);
  }
  /** How much of a way up or down the character can take where `moved` leaves it; down, all of it. */
  private headroom(self: RCollider, moved: Vector3, lift: number, predicate: (other: RCollider) => boolean) {
    if (lift <= APART_EXTRA) {
      return lift;
    }
    const at = self.translation();
    const above = this.castAlong(
      self,
      { x: at.x + moved.x, y: at.y + moved.y, z: at.z + moved.z },
      UP,
      lift + APART_EXTRA,
      predicate
    );
    return above ? Math.min(lift, Math.max(0, above.time_of_impact - APART_EXTRA)) : lift;
  }
  /**
   * What holds the character up where `moved` leaves it with no ground under it: the edges or slopes it
   * is wedged between, which are found by trying to get down.
   */
  private heldBy(self: RCollider, moved: Vector3, predicate: (other: RCollider) => boolean): Footing | null {
    const at = self.translation();
    const from = { x: at.x + moved.x, y: at.y + moved.y, z: at.z + moved.z };
    const down = this.slide(self, from, new Vector3(0, -FOOTING_EXTRA, 0), predicate, false);
    if (down.moved.magnitude >= FOOTING_EXTRA * HELD_SHARE) {
      return null;
    }
    let best: SlideHit | null = null;
    for (const hit of down.hits) {
      if (hit.normal.y > (best?.normal.y ?? FACING_UP)) {
        best = hit;
      }
    }
    return best && this.footingOn(this._settings.skinWidth, best.collider.handle, best.point, best.normal);
  }
  /**
   * The ground under the middle of a character at `next`, as far down as `reach` below its feet, or
   * above them when it sank into that: read with rays along the vertical through its centre, which read
   * a large box right where a cast that starts inside it does not. A box it overlaps from the side is
   * not under its centre, so it is not lifted onto it.
   */
  private groundUnder(
    self: RCollider,
    next: { x: number; y: number; z: number },
    reach: number,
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
      below + reach,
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
  /** Stays empty, see {@link RapierCharacter} */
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
