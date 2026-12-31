import type { Immutable } from '@zephyr3d/base';
import { DRef, Matrix4x4 } from '@zephyr3d/base';
import type { NavMeshSource, Scene } from '@zephyr3d/scene';
import type { GroundBox } from './geometry';
import { EVERYWHERE, NavGeometry, touches } from './geometry';
import type { GroundSource, Standing } from './sources';
import {
  addSource,
  describeFailure,
  getShapeKey,
  getSourceBox,
  getSourceNode,
  getSources,
  getStanding
} from './sources';

/** Seconds something that has moved has to stand still for until it counts again */
const REST_TIME = 0.5;
/** Things looked at in one frame; with more of them, the others have their turn in the next */
const LOOKS_PER_FRAME = 1000;

/** A thing where it counts. */
export interface Placement {
  readonly source: GroundSource;
  readonly standing: Standing;
  readonly revision: number;
  readonly shape: unknown;
  readonly box: GroundBox;
  /** Its geometry once somebody has asked for it */
  geometry: NavGeometry | Promise<NavGeometry> | null;
}

/** What is known of a thing from look to look. */
interface Thing {
  /** Where it counts, null while it is on the move */
  placed: Placement | null;
  /** The world matrix with which it counts, or when it began to stand still */
  readonly matrix: Matrix4x4;
  /** Which one it had when last looked at, see {@link SceneNode.transformTag} */
  tag: number | null;
  /** Since when it stands still, if it does not count */
  since: number;
  /** How far it reaches from the origin of its node */
  reach: number;
  /** In which round it was seen last */
  round: number;
}

/** How far a thing that reaches some way from its origin is moved at most between two matrices. */
function getShift(a: Immutable<Matrix4x4>, b: Immutable<Matrix4x4>, reach: number) {
  let turn = 0;
  for (const column of [0, 4, 8]) {
    const size = Math.hypot(a[column], a[column + 1], a[column + 2]);
    const change = Math.hypot(
      a[column] - b[column],
      a[column + 1] - b[column + 1],
      a[column + 2] - b[column + 2]
    );
    turn += size > 0 ? change / size : change > 0 ? 1 : 0;
  }
  return Math.hypot(a[12] - b[12], a[13] - b[13], a[14] - b[14]) + turn * reach;
}

/**
 * What nav meshes are made from in a scene that runs, and where that has changed.
 *
 * What moves does not count from when it sets off until it has stood still for a moment: nobody would
 * get ahead on a nav mesh that changes with every frame.
 */
export class SceneGround {
  /** Where something has changed since this was last emptied */
  readonly changes: GroundBox[];
  /** How far something may be off where it counts before it counts as moved, in world units */
  tolerance: number;
  private readonly _scene: Scene;
  private readonly _kind: NavMeshSource;
  private readonly _things: Map<GroundSource, Thing>;
  /** Goes through the scene, over several frames if there is much in it */
  private _round: Generator<GroundSource> | null;
  private _roundNumber: number;
  private _time: number;
  constructor(scene: Scene, kind: NavMeshSource) {
    this.changes = [];
    this.tolerance = 0.1;
    this._scene = scene;
    this._kind = kind;
    this._things = new Map();
    this._round = null;
    this._roundNumber = 0;
    this._time = 0;
  }
  /** Everything that counts. */
  *placements(): Generator<Placement> {
    for (const { placed } of this._things.values()) {
      if (placed) {
        yield placed;
      }
    }
  }
  /**
   * Looks what has changed after some seconds.
   *
   * @param all - At everything, whatever time it takes.
   */
  look(dt: number, all: boolean) {
    this._time += dt;
    if (all || !this._round) {
      this._round = getSources(this._scene, this._kind);
      this._roundNumber++;
    }
    for (let left = all ? Infinity : LOOKS_PER_FRAME; left > 0; left--) {
      const { done, value } = this._round.next();
      if (done) {
        this._round = null;
        this.forgetGone();
        break;
      }
      this.lookAt(value);
    }
  }
  private lookAt(source: GroundSource) {
    const standing = getStanding(source);
    let thing = this._things.get(source);
    if (!standing) {
      if (thing) {
        // Shown again it counts at once
        this.lift(thing);
        this._things.delete(source);
      }
      return;
    }
    if (!thing) {
      thing = {
        placed: null,
        matrix: new Matrix4x4(),
        tag: null,
        since: 0,
        reach: 0,
        round: this._roundNumber
      };
      this._things.set(source, thing);
      this.place(thing, source, standing);
      return;
    }
    thing.round = this._roundNumber;
    const { placed } = thing;
    if (!placed) {
      if (this.hasMoved(thing, source)) {
        thing.matrix.set(getSourceNode(source)!.worldMatrix);
        thing.since = this._time;
      } else if (this._time - thing.since >= REST_TIME) {
        this.place(thing, source, standing);
      }
      return;
    }
    if (
      placed.standing !== standing ||
      placed.revision !== getRevision(source) ||
      placed.shape !== getShapeKey(source)
    ) {
      this.lift(thing);
      this.place(thing, source, standing);
    } else if (this.hasMoved(thing, source)) {
      this.lift(thing);
      thing.matrix.set(getSourceNode(source)!.worldMatrix);
      thing.since = this._time;
    }
  }
  /** Whether a thing is somewhere else than its matrix says. */
  private hasMoved(thing: Thing, source: GroundSource) {
    const node = getSourceNode(source)!;
    if (node.transformTag === thing.tag) {
      return false;
    }
    thing.tag = node.transformTag;
    return getShift(thing.matrix, node.worldMatrix, thing.reach) > this.tolerance;
  }
  private place(thing: Thing, source: GroundSource, standing: Standing) {
    const node = getSourceNode(source)!;
    const matrix = node.worldMatrix;
    const box = getSourceBox(source) ?? EVERYWHERE;
    thing.matrix.set(matrix);
    thing.tag = node.transformTag;
    thing.reach = Math.hypot(
      ...([0, 1, 2] as const).map((axis) =>
        Math.max(Math.abs(box.min[axis] - matrix[12 + axis]), Math.abs(box.max[axis] - matrix[12 + axis]))
      )
    );
    thing.placed = {
      source,
      standing,
      revision: getRevision(source),
      shape: getShapeKey(source),
      box,
      geometry: null
    };
    this.changes.push(box);
  }
  private lift(thing: Thing) {
    if (thing.placed) {
      this.changes.push(thing.placed.box);
      thing.placed = null;
    }
  }
  /** Drops what was not come across in the last round. */
  private forgetGone() {
    for (const [source, thing] of this._things) {
      if (thing.round !== this._roundNumber) {
        this.lift(thing);
        this._things.delete(source);
      }
    }
  }

  /** What there is in a box, right away unless some geometry has to be read back first. */
  around(box: GroundBox): NavGeometry | Promise<NavGeometry> {
    const all = new NavGeometry();
    const loads: Promise<unknown>[] = [];
    for (const placement of this.placements()) {
      if (touches(placement.box, box)) {
        const geometry = (placement.geometry ??= this.load(placement));
        if (geometry instanceof Promise) {
          loads.push(geometry.then((loaded) => all.add(loaded)));
        } else {
          all.add(geometry);
        }
      }
    }
    return loads.length > 0 ? Promise.all(loads).then(() => all) : all;
  }
  private load(placement: Placement): NavGeometry | Promise<NavGeometry> {
    const { source, standing } = placement;
    const geometry = new NavGeometry();
    const node = getSourceNode(source);
    if (!node) {
      // Gone since it was last looked at, which will be noticed with the next look
      return geometry;
    }
    const fail = (err: unknown) => {
      console.warn(describeFailure(source, err));
      return geometry;
    };
    try {
      const load = addSource(geometry, source, standing);
      if (!load) {
        return geometry;
      }
      // Its geometry may take some frames to read back
      const held = new DRef(node);
      return load.then(() => (placement.geometry = geometry), fail).finally(() => held.dispose());
    } catch (err) {
      return fail(err);
    }
  }
}

/** Counts the changes of a source besides those of its place. */
function getRevision(source: GroundSource) {
  return '_revision' in source ? source._revision : 0;
}
