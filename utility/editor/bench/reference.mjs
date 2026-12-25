// Reference solutions of the benchmark tasks, built straight through MCP tools: `--reference`
// runs them instead of an agent, to check that a task can be done and that its checks pass when it
// is. They are not shown to agents.

const COIN_GAME_SCRIPT = `import { Vector3 } from '@zephyr3d/base';
import type { SceneNode } from '@zephyr3d/scene';
import { RuntimeScript } from '@zephyr3d/scene';

export default class extends RuntimeScript<SceneNode> {
  private player: SceneNode | null = null;
  private gate: SceneNode | null = null;
  private coins: SceneNode[] = [];
  private gateStart = new Vector3();
  private lift = 0;

  onAttached(host: SceneNode) {
    const scene = host.scene;
    this.player = scene?.findNodeByName<SceneNode>('Player') ?? null;
    this.gate = scene?.findNodeByName<SceneNode>('Gate') ?? null;
    this.coins = [];
    for (const name of ['Coin 1', 'Coin 2', 'Coin 3']) {
      const coin = scene?.findNodeByName<SceneNode>(name);
      if (coin) {
        this.coins.push(coin);
      }
    }
    if (this.gate) {
      this.gateStart = new Vector3(this.gate.position);
    }
  }

  onUpdate(dt: number) {
    if (!this.player) {
      return;
    }
    const p = this.player.getWorldPosition();
    let left = 0;
    for (const coin of this.coins) {
      if (coin.showState === 'hidden') {
        continue;
      }
      const c = coin.getWorldPosition();
      if (Math.hypot(c.x - p.x, c.z - p.z) <= 1) {
        coin.showState = 'hidden';
      } else {
        left++;
      }
    }
    if (left === 0 && this.gate && this.lift < 3) {
      this.lift = Math.min(3, this.lift + 2 * dt);
      this.gate.position = new Vector3(this.gateStart.x, this.gateStart.y + this.lift, this.gateStart.z);
    }
  }
}
`;

const CANNON_SCRIPT = `import { Vector3 } from '@zephyr3d/base';
import type { SceneNode } from '@zephyr3d/scene';
import {
  Collider,
  getInput,
  Mesh,
  NodePhysics,
  PBRMetallicRoughnessMaterial,
  RigidBody,
  RuntimeScript,
  SphereShape
} from '@zephyr3d/scene';

export default class extends RuntimeScript<SceneNode> {
  private host: SceneNode | null = null;
  private shape: SphereShape | null = null;
  private material: PBRMetallicRoughnessMaterial | null = null;

  onAttached(host: SceneNode) {
    this.host = host;
    this.shape = new SphereShape({ radius: 0.2 });
    this.material = new PBRMetallicRoughnessMaterial();
  }

  onUpdate() {
    const scene = this.host?.scene;
    if (!scene || !this.shape || !this.material || !getInput().keyPressed('Space')) {
      return;
    }
    const ball = new Mesh(scene, this.shape, this.material);
    ball.name = 'Cannonball';
    ball.position = this.host!.getWorldPosition();
    const body = new RigidBody();
    body.mass = 5;
    body.ccd = true;
    body.setLinearVelocity(new Vector3(12, 4, 0));
    const collider = new Collider();
    collider.shape = 'sphere';
    collider.radius = 0.2;
    ball.physics = new NodePhysics({ body, colliders: [collider] });
  }
}
`;

const CHASE_SCRIPT = `import { Vector3 } from '@zephyr3d/base';
import type { SceneNode } from '@zephyr3d/scene';
import { getInput, RuntimeScript } from '@zephyr3d/scene';

export default class extends RuntimeScript<SceneNode> {
  private host: SceneNode | null = null;
  private camera: SceneNode | null = null;
  private verticalSpeed = 0;

  onAttached(host: SceneNode) {
    this.host = host;
    this.camera = host.scene?.findNodeByName<SceneNode>('Follow Camera') ?? null;
  }

  onFixedUpdate(dt: number) {
    const character = this.host?.physics?.character;
    if (!character) {
      return;
    }
    const input = getInput();
    let x = 0;
    let z = 0;
    if (input.isKeyDown('KeyW')) z -= 1;
    if (input.isKeyDown('KeyS')) z += 1;
    if (input.isKeyDown('KeyA')) x -= 1;
    if (input.isKeyDown('KeyD')) x += 1;
    const length = Math.hypot(x, z);
    if (length > 0) {
      x /= length;
      z /= length;
    }
    this.verticalSpeed = character.isGrounded ? -1 : this.verticalSpeed - 9.81 * dt;
    character.move(new Vector3(x * 5 * dt, this.verticalSpeed * dt, z * 5 * dt));
  }

  onLateUpdate(dt: number) {
    if (!this.host || !this.camera) {
      return;
    }
    const p = this.host.getWorldPosition();
    const c = this.camera.position;
    const k = 1 - Math.exp(-8 * dt);
    const eye = new Vector3(c.x + (p.x - c.x) * k, c.y + (p.y + 3 - c.y) * k, c.z + (p.z + 6 - c.z) * k);
    this.camera.lookAt(eye, p, Vector3.axisPY());
  }
}
`;

async function batch(ed, calls) {
  const result = await ed.must('batch', { calls });
  return result.results.map((entry) => entry.result);
}

async function box(ed, name, position, scale, extra = {}) {
  const created = await ed.must('mesh_create_shape', { shape: 'box', name, position, scale, ...extra });
  return created.node.id;
}

export const REFERENCES = {
  async 'coin-gate'(ed) {
    for (const [name, z] of [
      ['Coin 1', 3],
      ['Coin 2', 0],
      ['Coin 3', -2]
    ]) {
      await ed.must('mesh_create_shape', {
        shape: 'sphere',
        name,
        position: [0, 1, z],
        scale: [0.2, 0.2, 0.2]
      });
    }
    await box(ed, 'Gate', [-8, 1.25, 0], [0.3, 2.5, 3]);
    const game = await ed.must('node_create', { name: 'Game' });
    await ed.must('script_write_source', { path: '/assets/scripts/coingame.ts', content: COIN_GAME_SCRIPT });
    await ed.must('node_attach_script', {
      node_id: game.node_id,
      script_path: '/assets/scripts/coingame.ts'
    });
    await ed.must('scene_save');
  },

  async cannon(ed) {
    await ed.must('scene_create', { path: '/assets/cannon.zscn' });
    const ground = await box(ed, 'Ground', [0, -0.5, 0], [40, 1, 40]);
    await ed.must('node_set_physics', { node_id: ground, preset: 'static_collider' });
    const cannon = await ed.must('mesh_create_shape', {
      shape: 'cylinder',
      name: 'Cannon',
      position: [0, 1, 0],
      scale: [0.3, 0.6, 0.3]
    });
    const calls = [];
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 4; col++) {
        calls.push({
          tool_name: 'mesh_create_shape',
          arguments: {
            shape: 'box',
            name: 'Brick',
            position: [10, 0.25 + 0.5 * row, -0.75 + 0.5 * col],
            scale: [0.5, 0.5, 0.5]
          }
        });
      }
    }
    const bricks = await batch(ed, calls);
    await batch(
      ed,
      bricks.map((brick) => ({
        tool_name: 'node_set_physics',
        arguments: { node_id: brick.node.id, preset: 'dynamic_body', body: { mass: 2 } }
      }))
    );
    await ed.must('script_write_source', { path: '/assets/scripts/cannon.ts', content: CANNON_SCRIPT });
    await ed.must('node_attach_script', {
      node_id: cannon.node.id,
      script_path: '/assets/scripts/cannon.ts'
    });
    await ed.must('scene_save');
  },

  async 'chase-camera'(ed) {
    await ed.must('scene_create', { path: '/assets/chase.zscn' });
    const ground = await box(ed, 'Ground', [0, -0.5, 0], [50, 1, 50]);
    await ed.must('node_set_physics', { node_id: ground, preset: 'static_collider' });
    const wall = await box(ed, 'Wall', [0, 1.5, -8], [10, 3, 0.5]);
    await ed.must('node_set_physics', { node_id: wall, preset: 'static_collider' });
    // The controller stands on the node origin: the body is a child lifted to the middle
    const player = await ed.must('node_create', { name: 'Player' });
    await box(ed, 'Body', [0, 0.9, 0], [0.6, 1.8, 0.6], { parent_id: player.node_id });
    await ed.must('node_set_physics', { node_id: player.node_id, preset: 'character' });
    const camera = await ed.must('node_create', { class: 'PerspectiveCamera', name: 'Follow Camera' });
    await ed.must('node_set_local_transform', { id: camera.node_id, position: [0, 3, 6] });
    await ed.must('camera_set_active', { camera_id: camera.node_id });
    await ed.must('script_write_source', { path: '/assets/scripts/chase.ts', content: CHASE_SCRIPT });
    await ed.must('node_attach_script', { node_id: player.node_id, script_path: '/assets/scripts/chase.ts' });
    await ed.must('scene_save');
  }
};
