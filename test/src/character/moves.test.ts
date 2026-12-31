import { Vector3 } from '@zephyr3d/base';
import { Scene, SceneNode } from '@zephyr3d/scene';
import type { CharacterMove, MoveContext } from '@zephyr3d/character';
import { CharacterMoves, HangMove, LadderMove, ObstacleMove, PathFollower } from '@zephyr3d/character';
import { expectNear, FORWARD, loadPhysics, Player, run, stage, v3, wall, xyz } from './helpers';

beforeAll(loadPhysics);

/** Dashes ahead for a while when asked to jump */
class DashMove implements CharacterMove<Vector3> {
  readonly name: string = 'dash';
  readonly log: string[] = [];
  private _left = 0;
  private _way = new Vector3();
  constructor(
    readonly from: readonly (string | null)[] | undefined = undefined,
    private readonly _seconds = 0.2
  ) {}
  find(context: MoveContext) {
    return context.isAsked(['jump']) ? FORWARD.clone() : null;
  }
  start(context: MoveContext, found: Vector3) {
    this.log.push(`start from ${context.feet.z.toFixed(1)}`);
    this._left = this._seconds;
    this._way = found;
  }
  step(context: MoveContext, dt: number) {
    context.moveBy(Vector3.scale(this._way, 10 * dt));
    context.facing.set(this._way);
    this._left -= dt;
    if (this._left > 1e-6) {
      return 'running';
    }
    context.velocity.setXYZ(0, 0, 3);
    return 'done';
  }
  stop() {
    this.log.push('stop');
  }
}

describe('a move of a game', () => {
  test('has the character from its start to its end, and leaves it a speed', () => {
    const scene = stage();
    const dash = new DashMove();
    const player = new Player(scene, [0, 0.04, 0], { moves: [dash] });
    const events: string[] = [];
    player.moves.on('start', (move) => void events.push(`start ${move.name}`));
    player.moves.on('end', (move) => void events.push(`end ${move.name}, ${player.moves.active?.name}`));
    run(scene, 0.2);
    player.jump = true;
    run(scene, 0.1);
    expect([player.active, xyz(player.velocity)]).toEqual(['dash', [0, 0, 0]]);
    expect(run(scene, 0.2, () => !player.active)).not.toBeNull();
    expect(xyz(player.velocity)).toEqual([0, 0, 3]);
    expect(player.at.z).toBeCloseTo(2, 1);
    expect(dash.log).toEqual(['start from 0.0', 'stop']);
    expect(events).toEqual(['start dash', 'end dash, undefined']);
  });

  test('only starts from what it says, and only if the game allows it', () => {
    const scene = stage();
    wall(scene, 2.8);
    const fromHang = new DashMove(['hang']);
    const player = new Player(scene, [0, 0.04, 0.1], { moves: [fromHang, new HangMove()] });
    run(scene, 0.2);
    player.direction = FORWARD.clone();
    player.jump = true;
    expect(run(scene, 1, () => player.active === 'hang')).not.toBeNull();
    expect(fromHang.log).toEqual([]);
    run(scene, 0.3);
    const asked: string[] = [];
    player.moves.allow = (move, found) => {
      asked.push(`${move.name} ${xyz(found)}`);
      return false;
    };
    player.jump = true;
    run(scene, 0.05);
    expect(player.active).toBe('hang');
    expect(asked[0]).toBe('dash 0,0,1');
    player.moves.allow = undefined;
    player.jump = true;
    run(scene, 0.05);
    expect(player.active).toBe('dash');
    // Handed over: the first one has ended, and what it held on to is let go
    expect(player.controller.grip).toBeNull();
    expect(player.started).toEqual(['hang', 'dash']);
  });

  test('the first one that can start does', () => {
    const scene = stage();
    const one = new DashMove();
    const two = new DashMove();
    const player = new Player(scene, [0, 0.04, 0], { moves: [one, two] });
    run(scene, 0.2);
    player.jump = true;
    run(scene, 1);
    expect([one.log.length, two.log.length]).toEqual([2, 0]);
    player.moves.moves = [two, one];
    player.jump = true;
    run(scene, 1);
    expect([one.log.length, two.log.length]).toEqual([2, 2]);
  });
});

describe('the character', () => {
  test('can be asked what would happen, and nothing does', () => {
    const scene = stage();
    wall(scene, 1);
    const player = new Player(scene, [0, 0.04, 0.1]);
    run(scene, 0.2);
    const ahead = { direction: FORWARD, jump: true };
    const next = player.moves.preview(ahead, Vector3.zero());
    expect(next?.move.name).toBe('obstacle');
    expect(player.moves.preview({ direction: FORWARD }, Vector3.zero())).toBeNull();
    expect(player.moves.preview({ direction: v3(1, 0, 0), jump: true }, Vector3.zero())).toBeNull();
    player.direction = FORWARD.clone();
    run(scene, 0.3);
    expect([player.active, player.started]).toEqual([null, []]);
  });

  test('takes a jump that comes a bit early, but not one from long ago', () => {
    for (const [seconds, takes] of [
      [0.1, true],
      [0.4, false]
    ] as const) {
      const scene = stage();
      const player = new Player(scene, [0, 0.04, 0.1]);
      player.speed = 0;
      player.direction = FORWARD.clone();
      run(scene, 0.2);
      // Asked for before there is a wall
      player.moves.update(1 / 60, { direction: FORWARD, jump: true }, player.velocity);
      run(scene, seconds);
      wall(scene, 1);
      run(scene, 0.2);
      expect([seconds, player.started.length > 0]).toEqual([seconds, takes]);
    }
  });

  test('says why there is nothing to climb', () => {
    const why = (init: (scene: Scene) => void) => {
      const scene = stage();
      init(scene);
      const player = new Player(scene, [0, 0.04, 0.1], { climbableLayers: ~(1 << 7) });
      player.speed = 0;
      run(scene, 0.2);
      player.direction = FORWARD.clone();
      player.jump = true;
      run(scene, 1 / 60);
      return player.moves.lastScan?.failure;
    };
    expect(why(() => {})).toBe('nothing');
    expect(why((scene) => wall(scene, 5))).toBe('height');
    expect(why((scene) => wall(scene, 1, 1, { layer: 7 }))).toBe('forbidden');
    expect(why((scene) => wall(scene, 1))).toBeNull();
  });

  test('can be stopped, and taken out of the scene and back', () => {
    const scene = stage();
    wall(scene, 2.8);
    const player = new Player(scene, [0, 0.04, 0.1]);
    run(scene, 0.2);
    player.direction = FORWARD.clone();
    player.jump = true;
    expect(run(scene, 1, () => player.active === 'hang')).not.toBeNull();
    const { node } = player;
    const hold = { node };
    hold.node.remove();
    run(scene, 0.1);
    expect(player.active).toBeNull();
    expect(player.moves.preview({ jump: true }, Vector3.zero())).toBeNull();
  });

  test('needs a controller, in a scene', () => {
    const scene = new Scene();
    expect(() => new CharacterMoves(new SceneNode(scene), { moves: [] })).toThrow(/controller/);
  });

  test('keeps to the moves it is given', () => {
    const scene = stage();
    wall(scene, 3.3);
    const player = new Player(scene, [0, 0.04, 0.1], { moves: [new ObstacleMove(), new LadderMove()] });
    run(scene, 0.2);
    player.direction = FORWARD.clone();
    player.jump = true;
    run(scene, 1.5);
    expect(player.started).toEqual([]);
  });
});

test('a way is gone along in the time it is given, however long the steps', () => {
  for (const dt of [1 / 200, 1 / 60, 0.11, 0.7]) {
    const path = new PathFollower(v3(1, 0, 0), [
      { to: v3(1, 1, 0), seconds: 0.4, eased: true },
      { to: v3(1, 1, 1), seconds: 0.2 }
    ]);
    const at = v3(1, 0, 0);
    let t = 0;
    while (!path.done) {
      at.addBy(path.advance(dt));
      t += dt;
      if (Math.abs(t - 0.2) < 1e-6) {
        expect(at.y).toBeCloseTo(0.5);
      }
    }
    expectNear(at, [1, 1, 1], 1e-5);
    expect(t - 0.6).toBeLessThan(dt + 1e-6);
    expect(path.advance(dt).magnitude).toBe(0);
  }
});
