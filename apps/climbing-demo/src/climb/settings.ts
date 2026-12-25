/** Collider layers of the course */
export const LAYER_PROPS = 1;
/** Ledges and walls that can be climbed */
export const LAYER_CLIMBABLE = 2;
/** Ladder triggers */
export const LAYER_LADDER = 3;

/**
 * How climbing moves the character: through the character controller's `move()`, colliding on the
 * way, or by setting its position.
 */
export type ClimbMoveMode = 'move' | 'place';

/** Every tunable of the climber; lengths in meters, angles in degrees, times in seconds. */
export const settings = {
  walkSpeed: 4,
  jumpSpeed: 4,
  /** How far ahead of the capsule's surface the ledge probe reaches */
  forwardReach: 0.45,
  /** The forward probe starts this far behind the capsule's centre */
  traceBack: 0.3,
  /** Radius of the capsule swept forward to find a wall */
  forwardRadius: 0.3,
  /** Radius of the sphere swept down onto the top of the wall */
  downwardRadius: 0.3,
  /** How far into the wall, from the face found, the top is looked for */
  ledgeInset: 0.15,
  /** Ledge heights above the feet, standing, that are climbed onto straight away */
  mantleMin: 0.4,
  mantleMax: 1.3,
  /** Highest ledge above the feet that is grabbed, standing */
  hangMax: 2.3,
  /** In the air, ledges this far below and above the hands are grabbed */
  catchMin: -0.15,
  catchMax: 0.25,
  /** How far below the ledge the feet hang: where the hands are, above the feet */
  hangDrop: 2.2,
  shimmySpeed: 1,
  /** Shimmying stops at a ledge that steps more than this, up or down */
  shimmyMaxStep: 0.15,
  /** Shimmying stops where the wall turns more than this */
  shimmyMaxAngle: 30,
  ladderSpeed: 1.5,
  /**
   * How far below the top of a ladder the feet stop: where the hands are, above the feet, when
   * climbing off its top
   */
  ladderTop: 0.9,
  /** Climbing up: time to rise to the top, then to move onto it */
  climbUpRise: 0.5,
  climbUpForward: 0.3,
  /** After letting go, no ledge or ladder is grabbed for this long */
  regrabDelay: 0.4,
  /** In move mode, how far each step presses into the wall or ladder while climbing on it */
  wallPush: 0.005,
  moveMode: 'move' as ClimbMoveMode
};

export type ClimbSettings = typeof settings;
