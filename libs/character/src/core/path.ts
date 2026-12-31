import { Vector3 } from '@zephyr3d/base';

/**
 * A straight part of a way.
 *
 * @public
 */
export interface PathLeg {
  /** Where it ends. */
  to: Vector3;
  /** How long it takes. */
  seconds: number;
  /** Whether it sets off and stops gently instead of going at one speed. Default false. */
  eased?: boolean;
}

/**
 * Goes along a way of straight parts in a given time.
 *
 * @remarks
 * Hands out how far to go in each step rather than where to be, so that a character that is carried
 * along by a moving wall meanwhile goes on from where that has taken it.
 *
 * @public
 */
export class PathFollower {
  private readonly _legs: readonly PathLeg[];
  private readonly _from: Vector3;
  private readonly _at: Vector3;
  private _leg: number;
  private _time: number;
  constructor(from: Vector3, legs: readonly PathLeg[]) {
    this._legs = legs;
    this._from = from.clone();
    this._at = from.clone();
    this._leg = 0;
    this._time = 0;
  }
  /** Whether it has got to the end. */
  get done() {
    return this._leg >= this._legs.length;
  }
  /** The part of the way it is on, counted from 0. */
  get leg() {
    return this._leg;
  }
  /** Goes on for `dt` seconds. Returns how far that is. */
  advance(dt: number): Vector3 {
    const last = this._at.clone();
    let left = dt;
    while (!this.done) {
      const { to, seconds, eased } = this._legs[this._leg];
      const t = this._time + left;
      if (t < seconds) {
        this._time = t;
        const x = t / seconds;
        Vector3.lerp(this._from, to, eased ? x * x * (3 - 2 * x) : x, this._at);
        break;
      }
      left = t - seconds;
      this._time = 0;
      this._from.set(to);
      this._at.set(to);
      this._leg++;
    }
    return Vector3.sub(this._at, last, new Vector3());
  }
}
