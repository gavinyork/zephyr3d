import type { Vector3 } from '@zephyr3d/base';
import type { SceneNode, SkeletonRig } from '@zephyr3d/scene';
import { IKChain, SkeletonModifier, TwoBoneIKSolver } from '@zephyr3d/scene';

/** Where a hand should go, and a point its elbow bends toward, in world space. */
export interface GripGoal {
  target: Vector3;
  pole: Vector3;
}

/**
 * Picks the goal of a hand from where the animation put its wrist, shoulder and elbow, or returns
 * null to leave the hand as animated.
 */
export type GripGoalFn = (wrist: Vector3, shoulder: Vector3, elbow: Vector3) => GripGoal | null;

/**
 * Moves a hand to a goal picked each frame from the animated pose, bending the arm with two bone
 * IK. Runs after the animation, as a skeleton modifier.
 */
export class GripIK extends SkeletonModifier {
  readonly solver: TwoBoneIKSolver;
  goal: GripGoalFn | null;
  private readonly _upperArm: SceneNode;
  private readonly _lowerArm: SceneNode;
  private readonly _hand: SceneNode;
  private _weight: number;

  constructor(upperArm: SceneNode, lowerArm: SceneNode, hand: SceneNode) {
    super();
    this._upperArm = upperArm;
    this._lowerArm = lowerArm;
    this._hand = hand;
    this.solver = new TwoBoneIKSolver(new IKChain([upperArm, lowerArm, hand]), null, 1);
    // Twist limits would clamp the arm's own roll, which the animation already sets
    this.solver.clearTwistConstraints();
    this.goal = null;
    this._weight = 0;
  }
  apply(_skeleton: SkeletonRig, _deltaTime: number) {
    if (!this._enabled || this._weight <= 0 || !this.goal) {
      return;
    }
    const goal = this.goal(
      this._hand.getWorldPosition(),
      this._upperArm.getWorldPosition(),
      this._lowerArm.getWorldPosition()
    );
    if (!goal) {
      return;
    }
    this.solver.poleVector = goal.pole;
    this.solver.solve(goal.target);
    this.solver.applyToNodes(this._weight);
  }
  reset() {}
  protected _getWeight() {
    return this._weight;
  }
  protected _setWeight(value: number) {
    this._weight = Math.max(0, Math.min(1, value));
  }
}
