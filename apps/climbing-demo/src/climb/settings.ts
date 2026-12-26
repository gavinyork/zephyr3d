/**
 * How climbing moves the character: through the character controller's `move()`, colliding on the
 * way, or by setting its position.
 */
export type ClimbMoveMode = 'move' | 'place';

/** Every tunable of the climber; lengths in meters, angles in degrees, times in seconds. */
export interface ClimbSettings {
  /** Collision layers of the ledges and walls that can be climbed, as a mask */
  climbableMask: number;
  /** Collision layers of the triggers of ladders, as a mask */
  ladderMask: number;
  /** How far ahead of the capsule's surface the ledge probe reaches */
  forwardReach: number;
  /** The forward probe starts this far behind the capsule's centre */
  traceBack: number;
  /** Radius of the capsule swept forward to find a wall */
  forwardRadius: number;
  /** Radius of the sphere swept down onto the top of the wall */
  downwardRadius: number;
  /** How far into the wall, from the face found, the top is looked for */
  ledgeInset: number;
  /** Ledge heights above the feet, standing, that are climbed onto straight away */
  mantleMin: number;
  mantleMax: number;
  /** Highest ledge above the feet that is grabbed, standing */
  hangMax: number;
  /**
   * In the air, ledges this far below and above the hands are grabbed; lower ones, from `mantleMin`
   * above the feet, are climbed onto
   */
  catchMin: number;
  catchMax: number;
  /** How far below the ledge the feet hang: where the hands are, above the feet */
  hangDrop: number;
  /** Ledges are climbed only from walls the movement input points into within this angle */
  inputAngle: number;
  shimmySpeed: number;
  /** Shimmying stops at a ledge that steps more than this, up or down */
  shimmyMaxStep: number;
  /** Shimmying stops where the wall turns more than this */
  shimmyMaxAngle: number;
  ladderSpeed: number;
  /**
   * How far below the top of a ladder the feet stop: where the hands are, above the feet, when
   * climbing off its top
   */
  ladderTop: number;
  /** Climbing up: time to rise to the top, then to move onto it */
  climbUpRise: number;
  climbUpForward: number;
  /** After letting go, no ledge or ladder is grabbed for this long */
  regrabDelay: number;
  /** In move mode, how far each step presses into the wall or ladder while climbing on it */
  wallPush: number;
  moveMode: ClimbMoveMode;
}

/** Settings of a climber: the defaults, with `overrides` set over them. */
export function createClimbSettings(overrides: Partial<ClimbSettings> = {}): ClimbSettings {
  return {
    climbableMask: 1 << 2,
    ladderMask: 1 << 3,
    forwardReach: 0.45,
    traceBack: 0.3,
    forwardRadius: 0.3,
    downwardRadius: 0.3,
    ledgeInset: 0.15,
    mantleMin: 0.4,
    mantleMax: 1.3,
    hangMax: 2.3,
    catchMin: -0.15,
    catchMax: 0.25,
    hangDrop: 2.2,
    inputAngle: 45,
    shimmySpeed: 1,
    shimmyMaxStep: 0.15,
    shimmyMaxAngle: 30,
    ladderSpeed: 1.5,
    ladderTop: 0.9,
    climbUpRise: 0.5,
    climbUpForward: 0.3,
    regrabDelay: 0.4,
    wallPush: 0.005,
    moveMode: 'move',
    ...overrides
  };
}
