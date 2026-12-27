import { SkeletonModifier } from './skeleton_modifier';
import type { DrivenNodeTransform } from './skeleton_modifier';
import type { SkeletonRig } from './skeleton';
import type { IKSolver } from './ik/ik_solver';
import type { Vector3 } from '@zephyr3d/base';

/**
 * Skeleton modifier for IK solvers.
 *
 * Integrates IK solving into the skeleton post-processing pipeline.
 * The IK solver is executed each frame and results are blended with the base animation.
 *
 * @public
 */
export class IKModifier<Solver extends IKSolver = IKSolver> extends SkeletonModifier {
  private _solver: Solver;
  private _target: Vector3;
  private _weight: number;

  /**
   * Create an IK post-processor.
   *
   * @param solver - The IK solver to integrate
   * @param target - Target position for the end effector
   * @param weight - Blend weight [0-1] (default: 1.0)
   */
  constructor(solver: Solver, target: Vector3, weight: number = 1.0) {
    super();
    this._weight = weight;
    this._solver = solver;
    this._target = target.clone();
  }

  /**
   * Get the IK solver.
   */
  get solver(): Solver {
    return this._solver;
  }

  /**
   * Get the current target position.
   */
  get target(): Vector3 {
    return this._target.clone();
  }

  /**
   * Set the target position for the end effector.
   *
   * @param target - New target position (will be cloned)
   */
  setTarget(target: Vector3): void {
    this._target.set(target);
  }

  /** {@inheritDoc SkeletonModifier.getDrivenTransforms} */
  getDrivenTransforms(): DrivenNodeTransform[] {
    return this._solver.chain.joints.map((joint) => ({ node: joint.node, rotation: true }));
  }

  /**
   * Apply IK solving to skeleton joints.
   */
  apply(_skeleton: SkeletonRig, _deltaTime: number): void {
    if (!this._enabled || this._weight <= 0) {
      return;
    }

    // Solve IK
    this._solver.solve(this._target);

    // Apply to nodes with blending
    this._solver.applyToNodes(this._weight);
  }

  /**
   * Reset the IK solver to initial state.
   */
  reset(): void {
    // IK solvers typically don't need explicit reset
    // as they solve based on current joint positions
  }

  protected _getWeight(): number {
    return this._weight;
  }

  protected _setWeight(value: number): void {
    this._weight = Math.max(0, Math.min(1, value));
  }
}
