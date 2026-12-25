// Benchmark tasks. A prompt states the goal the way a user would, without
// naming editor tools or engine APIs. `scenePath` is reopened from disk
// before verify(), so checks see only what the agent saved.
import {
  fmt,
  localTransform,
  nodeProperties,
  quatRotate,
  scriptAttachments,
  scriptErrors,
  unionBounds,
  walkScene,
  worldBounds,
  worldPosition,
  worldRotation
} from './lib/scene.mjs';
import { PlayUnavailable, sub, withPlay, yawDelta } from './lib/play.mjs';

const UNITS = '(+Y is up, the floor or sea level is y = 0, 1 unit = 1 m.)';

export function check(id, ok, detail = '', { required = true } = {}) {
  return { id, ok: ok === null ? null : !!ok, detail, required };
}

function pending(id, detail) {
  return { id, ok: null, detail, required: true };
}

// Runs fn(play) in a play session of the saved scene. Without play tools the
// checks stay pending; a failed session fails all of them.
async function runtimeChecks(ed, scenePath, ids, fn) {
  try {
    return await withPlay(ed, scenePath, fn);
  } catch (err) {
    if (err instanceof PlayUnavailable) {
      return ids.map((id) => pending(id, 'needs the play tools to run the scene'));
    }
    return ids.map((id) => check(id, false, String(err?.message ?? err).slice(0, 300)));
  }
}

async function noErrorsCheck(play) {
  const errors = await play.errors();
  return check('runtime:no-errors', errors.count === 0, errors.count ? `${errors.count} errors, first: ${errors.first}` : 'none');
}

function within(value, lo, hi) {
  return typeof value === 'number' && value >= lo && value <= hi;
}

async function singleNamed(ed, scene, name, className, checks) {
  const matches = scene.named(name);
  const node = matches.find((n) => !className || n.className === className) ?? matches[0] ?? null;
  checks.push(
    check(
      `node:${name}`,
      node && (!className || node.className === className),
      node ? `class ${node.className}${matches.length > 1 ? `, ${matches.length} nodes share the name` : ''}` : 'missing'
    )
  );
  return node && (!className || node.className === className) ? node : null;
}

async function scriptChecks(ed, node, checks) {
  if (!node) {
    checks.push(check('script:attached', false, 'host node missing'));
    checks.push(check('script:compiles', false, 'host node missing'));
    return [];
  }
  const attachments = await scriptAttachments(ed, node.id);
  checks.push(
    check(
      'script:attached',
      attachments.length > 0,
      attachments.map((a) => a.script_path).join(', ') || 'no script attached'
    )
  );
  if (!attachments.length) {
    checks.push(check('script:compiles', false, 'no script attached'));
    return attachments;
  }
  let total = 0;
  const details = [];
  for (const attachment of attachments) {
    const result = await scriptErrors(ed, attachment.script_path);
    total += result.count ?? 1;
    if (result.count !== 0) {
      details.push(`${attachment.script_path}: ${result.count ?? '?'} errors ${result.detail}`);
    }
  }
  checks.push(check('script:compiles', total === 0, details.join(' | ') || '0 errors'));
  return attachments;
}

const tableLamp = {
  id: 'table-lamp',
  kind: 'scene',
  scenePath: '/assets/dining.zscn',
  prompt: `Create a new scene and save it as /assets/dining.zscn. Build a simple dining table from primitive shapes: a rectangular tabletop about 1.6 m long, 0.9 m wide and 4 cm thick, with its top surface 0.75 m above the floor, standing on four legs that reach the floor. Put every table part under one group node named "Table" and give the table a brown, wood-like material. Hang a point light named "Lamp" about 1 m above the center of the tabletop. Save the scene. ${UNITS}`,
  async verify(ed) {
    const checks = [];
    const scene = await walkScene(ed);
    const table = await singleNamed(ed, scene, 'Table', null, checks);
    const meshes = table ? scene.descendants(table.id).filter((n) => n.className === 'Mesh') : [];
    checks.push(check('table:parts', meshes.length >= 5, `${meshes.length} meshes under Table`));
    const parts = [];
    for (const mesh of meshes) {
      parts.push({ node: mesh, bounds: await worldBounds(ed, mesh.id) });
    }
    const all = unionBounds(parts.map((p) => p.bounds));
    checks.push(check('table:top-height', all && within(all.max[1], 0.72, 0.78), all ? `top y ${fmt(all.max[1])}` : 'no bounds'));
    checks.push(check('table:on-floor', all && within(all.min[1], -0.03, 0.03), all ? `bottom y ${fmt(all.min[1])}` : 'no bounds'));
    const footprint = all ? [Math.max(all.size[0], all.size[2]), Math.min(all.size[0], all.size[2])] : null;
    checks.push(
      check(
        'table:top-size',
        footprint && within(footprint[0], 1.5, 1.7) && within(footprint[1], 0.8, 1.0),
        footprint ? `${fmt(footprint[0])} x ${fmt(footprint[1])} m` : 'no bounds'
      )
    );
    const legs = parts.filter(
      (p) => p.bounds && p.bounds.min[1] <= 0.03 && p.bounds.max[1] >= 0.6 && p.bounds.size[0] <= 0.3 && p.bounds.size[2] <= 0.3
    );
    checks.push(check('table:legs', legs.length >= 4, `${legs.length} legs reach the floor`));
    // The tabletop is the part with the largest horizontal area.
    const top = parts
      .filter((p) => p.bounds)
      .sort((a, b) => b.bounds.size[0] * b.bounds.size[2] - a.bounds.size[0] * a.bounds.size[2])[0];
    let brown = false;
    let colorDetail = 'no tabletop';
    if (top) {
      const material = await ed.call('mesh_get_material', { mesh_id: top.node.id });
      const materialPath = material.data?.material_path;
      const props = materialPath
        ? await ed.call('material_get_properties', { path: materialPath, properties: ['AlbedoColor'] })
        : null;
      const color = props?.data?.values?.[0];
      if (Array.isArray(color)) {
        const [r, g, b] = color;
        brown = r > g && g > b && r >= 0.15 && r - b >= 0.08 && !materialPath.includes('@builtins');
        colorDetail = `${materialPath} albedo ${fmt(color)}`;
      } else {
        colorDetail = `${materialPath ?? 'no material'}: ${props?.data?.err ?? props?.text ?? 'no AlbedoColor'}`;
      }
    }
    checks.push(check('table:brown-material', brown, colorDetail));
    const lamp = await singleNamed(ed, scene, 'Lamp', 'PointLight', checks);
    const lampBounds = lamp ? await worldBounds(ed, lamp.id) : null;
    const topCenter = top?.bounds?.center;
    const lampPos = lampBounds?.center;
    const above = lampPos && all ? lampPos[1] - all.max[1] : null;
    const offset = lampPos && topCenter ? Math.hypot(lampPos[0] - topCenter[0], lampPos[2] - topCenter[2]) : null;
    checks.push(
      check(
        'lamp:placement',
        within(above, 0.8, 1.2) && within(offset, 0, 0.25),
        lampPos ? `${fmt(above)} m above the top, ${fmt(offset)} m off center` : 'no lamp position'
      )
    );
    return checks;
  }
};

const valley = {
  id: 'valley',
  kind: 'scene',
  scenePath: '/assets/valley.zscn',
  prompt: `Create a new scene and save it as /assets/valley.zscn. Make an outdoor landscape: a terrain covering at least 200 m x 200 m with rolling hills, where the ground height differs by at least 10 m between the lowest and the highest point. Light it with exactly one directional sun light that casts shadows, set for a late-afternoon look with the sun 10 to 25 degrees above the horizon. Save the scene. ${UNITS}`,
  async verify(ed) {
    const checks = [];
    const scene = await walkScene(ed);
    const terrains = scene.nodes.filter((n) => n.className === 'ClipmapTerrain');
    checks.push(check('terrain:exists', terrains.length >= 1, `${terrains.length} terrains`));
    const terrain = terrains[0];
    if (terrain) {
      const info = (await ed.call('terrain_get_info', { node_id: terrain.id })).data?.info;
      const region = info?.world_region;
      const extent = region ? [region.max[0] - region.min[0], region.max[1] - region.min[1]] : null;
      checks.push(
        check('terrain:size', extent && extent[0] >= 199 && extent[1] >= 199, extent ? `${fmt(extent, 0)} m` : 'no region')
      );
      let relief = null;
      if (region) {
        const points = [];
        const steps = 32;
        for (let i = 0; i <= steps; i++) {
          for (let j = 0; j <= steps; j++) {
            points.push([
              region.min[0] + ((region.max[0] - region.min[0]) * i) / steps,
              region.min[1] + ((region.max[1] - region.min[1]) * j) / steps
            ]);
          }
        }
        const sampled = await ed.call('terrain_sample_height', { node_id: terrain.id, points });
        const heights = (sampled.data?.samples ?? []).filter((s) => s.inside !== false).map((s) => s.height);
        if (heights.length) {
          relief = Math.max(...heights) - Math.min(...heights);
        }
      }
      checks.push(check('terrain:relief', relief !== null && relief >= 10, relief !== null ? `${fmt(relief, 1)} m` : 'not sampled'));
    } else {
      checks.push(check('terrain:size', false, 'no terrain'));
      checks.push(check('terrain:relief', false, 'no terrain'));
    }
    const suns = scene.nodes.filter((n) => n.className === 'DirectionalLight');
    checks.push(check('sun:single', suns.length === 1, `${suns.length} directional lights`));
    const sun = suns[0];
    if (sun) {
      const props = await nodeProperties(ed, sun.id, ['CastShadow']);
      checks.push(check('sun:shadows', props?.CastShadow === true, `CastShadow ${props?.CastShadow}`));
      // Lights emit along their local -Z axis.
      const direction = quatRotate(await worldRotation(ed, scene, sun.id), [0, 0, -1]);
      const elevation = (Math.asin(Math.max(-1, Math.min(1, -direction[1]))) * 180) / Math.PI;
      checks.push(check('sun:elevation', within(elevation, 9.5, 25.5), `${fmt(elevation, 1)} degrees`));
    } else {
      checks.push(check('sun:shadows', false, 'no sun'));
      checks.push(check('sun:elevation', false, 'no sun'));
    }
    return checks;
  }
};

const spinner = {
  id: 'spinner',
  kind: 'logic',
  scenePath: '/assets/spinner.zscn',
  prompt: `Create a new scene and save it as /assets/spinner.zscn with a cube named "Spinner" at the origin. Write a TypeScript runtime script and attach it to Spinner so that, while the scene is running, the cube turns continuously around the vertical (Y) axis at 90 degrees per second, counter-clockwise when viewed from above, independent of the frame rate. Save the scene. ${UNITS}`,
  async verify(ed) {
    const checks = [];
    const scene = await walkScene(ed);
    const node = await singleNamed(ed, scene, 'Spinner', 'Mesh', checks);
    const bounds = node ? await worldBounds(ed, node.id) : null;
    const offset = bounds ? Math.hypot(...bounds.center) : null;
    checks.push(check('spinner:at-origin', within(offset, 0, 0.1), bounds ? `center ${fmt(bounds.center)}` : 'no bounds'));
    await scriptChecks(ed, node, checks);
    const ids = ['runtime:rotation', 'runtime:frame-rate-independent', 'runtime:no-errors'];
    checks.push(
      ...(await runtimeChecks(ed, this.scenePath, ids, async (play) => {
        const a = await play.node('Spinner');
        await play.step({ seconds: 1 });
        const b = await play.node('Spinner');
        await play.step({ seconds: 1, dt_ms: 1000 / 30 });
        const c = await play.node('Spinner');
        const fast = yawDelta(a.world_rotation, b.world_rotation);
        const slow = yawDelta(b.world_rotation, c.world_rotation);
        return [
          check(
            'runtime:rotation',
            within(fast.angle, 81, 99) && fast.axisAlignment > 0.98,
            `${fmt(fast.angle, 1)} degrees about +Y in 1 s at 60 fps (axis alignment ${fmt(fast.axisAlignment, 3)})`
          ),
          check('runtime:frame-rate-independent', within(slow.angle, 81, 99), `${fmt(slow.angle, 1)} degrees in 1 s at 30 fps`),
          await noErrorsCheck(play)
        ];
      }))
    );
    return checks;
  }
};

const walker = {
  id: 'walker',
  kind: 'logic',
  scenePath: '/assets/walker.zscn',
  prompt: `Create a new scene and save it as /assets/walker.zscn with a flat ground plane and a box named "Player" resting on it. Write a TypeScript runtime script and attach it to Player so that, while the scene is running, holding W moves the player toward -Z, S toward +Z, A toward -X and D toward +X at 4 m/s, independent of the frame rate, and diagonal movement is no faster than 4 m/s. The player stays on the ground. Save the scene. ${UNITS}`,
  async verify(ed) {
    const checks = [];
    const scene = await walkScene(ed);
    const player = await singleNamed(ed, scene, 'Player', 'Mesh', checks);
    const playerBounds = player ? await worldBounds(ed, player.id) : null;
    let ground = null;
    if (playerBounds) {
      for (const node of scene.nodes) {
        if (node.id === player.id || (node.className !== 'Mesh' && node.className !== 'ClipmapTerrain')) {
          continue;
        }
        const bounds = await worldBounds(ed, node.id);
        if (
          bounds &&
          bounds.size[0] >= 4 &&
          bounds.size[2] >= 4 &&
          Math.abs(bounds.max[1] - playerBounds.min[1]) <= 0.05
        ) {
          ground = { node, bounds };
          break;
        }
      }
    }
    checks.push(
      check(
        'player:on-ground',
        !!ground,
        ground ? `on "${ground.node.name}" at y ${fmt(ground.bounds.max[1])}` : playerBounds ? `player bottom y ${fmt(playerBounds.min[1])}, no ground under it` : 'no player'
      )
    );
    await scriptChecks(ed, player, checks);
    const ids = ['runtime:forward', 'runtime:strafe-30fps', 'runtime:diagonal', 'runtime:idle', 'runtime:height', 'runtime:no-errors'];
    checks.push(
      ...(await runtimeChecks(ed, this.scenePath, ids, async (play) => {
        const heights = [];
        const position = async () => {
          const p = (await play.node('Player')).world_position;
          heights.push(p[1]);
          return p;
        };
        const hold = async (codes, args) => {
          await play.input(codes.map((code) => ({ type: 'key_down', code })));
          await play.step(args);
          await play.input(codes.map((code) => ({ type: 'key_up', code })));
        };
        const p0 = await position();
        await hold(['KeyW'], { seconds: 1 });
        const p1 = await position();
        await hold(['KeyD'], { seconds: 0.5, dt_ms: 1000 / 30 });
        const p2 = await position();
        await hold(['KeyS', 'KeyA'], { seconds: 1 });
        const p3 = await position();
        await play.step({ seconds: 0.5 });
        const p4 = await position();
        const w = sub(p1, p0);
        const d = sub(p2, p1);
        const sa = sub(p3, p2);
        const idle = sub(p4, p3);
        const diagonal = Math.hypot(sa[0], sa[2]);
        const drift = Math.max(...heights) - Math.min(...heights);
        return [
          check('runtime:forward', within(w[2], -4.4, -3.6) && Math.abs(w[0]) < 0.2, `W for 1 s moved ${fmt(w)}`),
          check('runtime:strafe-30fps', within(d[0], 1.8, 2.2) && Math.abs(d[2]) < 0.2, `D for 0.5 s at 30 fps moved ${fmt(d)}`),
          check(
            'runtime:diagonal',
            within(diagonal, 3.6, 4.4) && sa[0] < -1 && sa[2] > 1,
            `S+A for 1 s moved ${fmt(sa)} (${fmt(diagonal)} m)`
          ),
          check('runtime:idle', Math.hypot(...idle) < 0.05, `no key for 0.5 s moved ${fmt(idle)}`),
          check('runtime:height', drift < 0.05, `height varied by ${fmt(drift, 3)} m`),
          await noErrorsCheck(play)
        ];
      }))
    );
    return checks;
  }
};

// Every script attached to a node of the scene or to the scene itself type-checks.
async function allScriptsCompile(ed, scene, checks) {
  const paths = new Set();
  const sceneAttachments = await ed.call('script_list_attachments', { target: 'scene' });
  for (const attachment of sceneAttachments.data?.attachments ?? []) {
    paths.add(attachment.script_path);
  }
  for (const node of scene.nodes) {
    for (const attachment of await scriptAttachments(ed, node.id)) {
      paths.add(attachment.script_path);
    }
  }
  const details = [];
  let total = 0;
  for (const scriptPath of paths) {
    const result = await scriptErrors(ed, scriptPath);
    total += result.count ?? 1;
    if (result.count !== 0) {
      details.push(`${scriptPath}: ${result.count ?? '?'} errors ${result.detail}`);
    }
  }
  checks.push(check('scripts:compile', paths.size > 0 && total === 0, details.join(' | ') || `${paths.size} scripts, 0 errors`));
}

// Sorted extents of a box, smallest first, to compare sizes whichever way it is turned
function sortedSize(bounds) {
  return bounds ? [...bounds.size].sort((a, b) => a - b) : null;
}

function near(a, b, tolerance) {
  return Array.isArray(a) && a.every((v, i) => Math.abs(v - b[i]) <= tolerance);
}

function gone(result, name) {
  const nodes = (result.nodes ?? []).filter((node) => node.name === name);
  return nodes.length === 0 || nodes.every((node) => node.hidden);
}

const COINS = [
  ['Coin 1', [0, 1, 3]],
  ['Coin 2', [0, 1, 0]],
  ['Coin 3', [0, 1, -2]]
];
const GATE_CENTER = [-8, 1.25, 0];

// Gameplay on top of a project made from the third-person template: the agent has to read the
// scene and scripts it was given and add to them without breaking the player.
const coinGate = {
  id: 'coin-gate',
  kind: 'logic',
  template: 'third_person',
  scenePath: '/assets/scenes/main.zscn',
  prompt: `The open project was made from the third-person template: its scene /assets/scenes/main.zscn has a player character named "Player", standing at (0, 0, 6) and moved with WASD by a script, in a walled yard. Turn it into a small game without changing the player, its script or the yard. Add three collectible coins named "Coin 1", "Coin 2" and "Coin 3", small gold-looking objects about 0.3-0.6 m across centered at (0, 1, 3), (0, 1, 0) and (0, 1, -2); the player walks through them. When the player comes within 1 m of a coin (measured horizontally), the coin disappears for good. Add a gate named "Gate": a box 0.3 m thick (along X), 2.5 m tall and 3 m wide (along Z), standing on the ground centered at (-8, 1.25, 0). Once all three coins are collected, the gate rises 3 m within 2 seconds and stays up; before that it does not move. Save the scene. ${UNITS}`,
  async verify(ed) {
    const checks = [];
    const scene = await walkScene(ed);
    const player = await singleNamed(ed, scene, 'Player', null, checks);
    const playerTransform = player ? await localTransform(ed, player.id) : null;
    checks.push(
      check(
        'player:unchanged',
        near(playerTransform?.position, [0, 0, 6], 0.05),
        playerTransform ? `at ${fmt(playerTransform.position)}` : 'no player'
      )
    );
    for (const [name, center] of COINS) {
      const coin = await singleNamed(ed, scene, name, null, checks);
      const bounds = coin ? await worldBounds(ed, coin.id) : null;
      const size = sortedSize(bounds);
      checks.push(
        check(
          `${name}:placed`,
          bounds && near(bounds.center, center, 0.15) && within(size[2], 0.2, 0.7),
          bounds ? `center ${fmt(bounds.center)}, largest side ${fmt(size[2])}` : 'no bounds'
        )
      );
    }
    const gate = await singleNamed(ed, scene, 'Gate', null, checks);
    const gateBounds = gate ? await worldBounds(ed, gate.id) : null;
    checks.push(
      check(
        'gate:placed',
        gateBounds &&
          near(gateBounds.center, GATE_CENTER, 0.1) &&
          near(gateBounds.size, [0.3, 2.5, 3], 0.1),
        gateBounds ? `center ${fmt(gateBounds.center)}, size ${fmt(gateBounds.size)}` : 'no bounds'
      )
    );
    await allScriptsCompile(ed, scene, checks);
    const ids = [
      'runtime:first-coin',
      'runtime:gate-waits',
      'runtime:all-coins',
      'runtime:gate-opens',
      'runtime:gate-stays',
      'runtime:no-errors'
    ];
    checks.push(
      ...(await runtimeChecks(ed, this.scenePath, ids, async (play) => {
        const names = ['Player', 'Gate', ...COINS.map(([name]) => name)];
        const walk = async (seconds) => {
          await play.input([{ type: 'key_down', code: 'KeyW' }]);
          await play.step({ seconds });
          await play.input([{ type: 'key_up', code: 'KeyW' }]);
          return play.query(names);
        };
        const gateY = (result) => result.nodes?.find((node) => node.name === 'Gate')?.world_position?.[1];
        const playerZ = (result) => result.nodes?.find((node) => node.name === 'Player')?.world_position?.[2];
        const start = await play.query(names);
        // Walking toward -Z at 3 m/s: the first coin is passed, the second not reached
        const first = await walk(1);
        const rest = await walk(2);
        await play.step({ seconds: 2.5 });
        const opened = await play.query(names);
        await play.step({ seconds: 1 });
        const later = await play.query(names);
        const y0 = gateY(start);
        return [
          check(
            'runtime:first-coin',
            gone(first, 'Coin 1') && !gone(first, 'Coin 2') && !gone(first, 'Coin 3'),
            `player z ${fmt(playerZ(first))}: Coin 1 ${gone(first, 'Coin 1') ? 'gone' : 'still there'}, Coin 2 ${gone(first, 'Coin 2') ? 'gone' : 'still there'}`
          ),
          check(
            'runtime:gate-waits',
            within(gateY(first) - y0, -0.02, 0.02) && within(y0, 1.2, 1.3),
            `gate y ${fmt(y0)} at the start, ${fmt(gateY(first))} with one coin collected`
          ),
          check(
            'runtime:all-coins',
            COINS.every(([name]) => gone(rest, name)),
            `player z ${fmt(playerZ(rest))}: ${COINS.filter(([name]) => !gone(rest, name)).map(([name]) => name).join(', ') || 'all gone'}`
          ),
          check('runtime:gate-opens', within(gateY(opened) - y0, 2.9, 3.1), `gate rose ${fmt(gateY(opened) - y0)} m`),
          check('runtime:gate-stays', within(gateY(later) - gateY(opened), -0.02, 0.02), `gate y ${fmt(gateY(later))} a second later`),
          await noErrorsCheck(play)
        ];
      }))
    );
    return checks;
  }
};

const BRICK_COUNT = 12;

const cannon = {
  id: 'cannon',
  kind: 'logic',
  scenePath: '/assets/cannon.zscn',
  prompt: `Create a new scene and save it as /assets/cannon.zscn. It needs a ground at y = 0, at least 30 m x 30 m, that physics objects rest on, and a cannon: a node named "Cannon" positioned at (0, 1, 0), shaped any way you like. Build a wall of 12 boxes, each named "Brick" and 0.5 m on every side: 4 boxes side by side along Z (centers at z = -0.75, -0.25, 0.25 and 0.75) and 3 rows high (centers at y = 0.25, 0.75 and 1.25), all centered at x = 10. The bricks are physics bodies of 2 kg each that stand still until hit and fall over when struck. Write a TypeScript runtime script and attach it to Cannon: each press of the Space key fires a new ball named "Cannonball", a sphere of radius 0.2 m and mass 5 kg that starts at the cannon's position with a velocity of (12, 4, 0) m/s and then flies under gravity and collides with the bricks and the ground. Earlier balls stay in the scene. Save the scene. ${UNITS}`,
  async verify(ed) {
    const checks = [];
    const scene = await walkScene(ed);
    const cannonNode = await singleNamed(ed, scene, 'Cannon', null, checks);
    const cannonTransform = cannonNode ? await worldPosition(ed, scene, cannonNode.id) : null;
    checks.push(
      check('cannon:placed', near(cannonTransform, [0, 1, 0], 0.05), cannonTransform ? `at ${fmt(cannonTransform)}` : 'no cannon')
    );
    const bricks = scene.named('Brick');
    const brickBounds = [];
    for (const brick of bricks) {
      brickBounds.push(await worldBounds(ed, brick.id));
    }
    const wellPlaced = brickBounds.filter(
      (bounds) => bounds && within(bounds.center[0], 9.9, 10.1) && near(sortedSize(bounds), [0.5, 0.5, 0.5], 0.05)
    );
    checks.push(
      check(
        'bricks:wall',
        bricks.length === BRICK_COUNT && wellPlaced.length === BRICK_COUNT,
        `${bricks.length} bricks, ${wellPlaced.length} of them 0.5 m boxes at x = 10`
      )
    );
    await scriptChecks(ed, cannonNode, checks);
    const ids = [
      'runtime:bricks-rest',
      'runtime:ball-fired',
      'runtime:ball-speed',
      'runtime:ball-gravity',
      'runtime:wall-hit',
      'runtime:second-ball',
      'runtime:no-errors'
    ];
    checks.push(
      ...(await runtimeChecks(ed, this.scenePath, ids, async (play) => {
        const brickPositions = async () => (await play.query(['Brick'])).nodes?.map((node) => node.world_position) ?? [];
        const balls = async () => (await play.query(['Cannonball'])).nodes ?? [];
        await play.step({ seconds: 0.5 });
        const before = await brickPositions();
        await play.step({ seconds: 1.5 });
        const settled = await brickPositions();
        const drift = Math.max(0, ...before.map((p, i) => (settled[i] ? Math.hypot(...sub(settled[i], p)) : Infinity)));
        await play.press('Space');
        await play.step({ seconds: 0.1 });
        const b1 = (await balls())[0]?.world_position;
        await play.step({ seconds: 0.2 });
        const b2 = (await balls())[0]?.world_position;
        await play.step({ seconds: 0.2 });
        const b3 = (await balls())[0]?.world_position;
        const fired = !!(b1 && b2 && b3);
        const vx = fired ? (b3[0] - b1[0]) / 0.4 : null;
        const vy12 = fired ? (b2[1] - b1[1]) / 0.2 : null;
        const vy23 = fired ? (b3[1] - b2[1]) / 0.2 : null;
        const gravity = fired ? (vy23 - vy12) / 0.2 : null;
        await play.step({ seconds: 2 });
        const after = await brickPositions();
        const knocked = settled.filter((p, i) => after[i] && Math.hypot(...sub(after[i], p)) > 0.25).length;
        await play.press('Space');
        await play.step({ seconds: 0.2 });
        const count = (await balls()).length;
        return [
          check(
            'runtime:bricks-rest',
            before.length === BRICK_COUNT && drift < 0.05,
            `${before.length} bricks running, moved at most ${fmt(drift, 3)} m in 1.5 s before any shot`
          ),
          check(
            'runtime:ball-fired',
            fired && Math.abs(b1[2]) < 0.2 && b1[1] > 1.05 && b1[0] > 0.3 && b1[0] < 2.5,
            fired ? `ball at ${fmt(b1)} 0.1 s after Space` : 'no Cannonball after Space'
          ),
          check('runtime:ball-speed', within(vx, 10.5, 13.5), fired ? `${fmt(vx)} m/s along X` : 'no ball'),
          check('runtime:ball-gravity', within(gravity, -12, -7.5), fired ? `vertical acceleration ${fmt(gravity)} m/s²` : 'no ball'),
          check('runtime:wall-hit', knocked >= 3, `${knocked} bricks moved more than 0.25 m`),
          check('runtime:second-ball', count === 2, `${count} Cannonball nodes after the second press`),
          await noErrorsCheck(play)
        ];
      }))
    );
    return checks;
  }
};

const chaseCamera = {
  id: 'chase-camera',
  kind: 'logic',
  scenePath: '/assets/chase.zscn',
  prompt: `Create a new scene and save it as /assets/chase.zscn with a flat ground at y = 0, at least 40 m x 40 m, a player named "Player" about 1.8 m tall standing on the ground at the origin, and a wall named "Wall", a box 10 m wide (along X), 3 m tall and 0.5 m thick, standing on the ground centered at (0, 1.5, -8). While the scene runs, holding W moves the player toward -Z, S toward +Z, A toward -X and D toward +X at 5 m/s, independent of the frame rate and no faster diagonally; the player stays on the ground and cannot pass through the wall. Add a camera named "Follow Camera" that is the camera the scene is viewed through when it runs. It follows the player smoothly, keeping 6 m to the +Z side of the player's position and 3 m above it while always looking at the player, and catches up within about 1 second after the player stops. Write the behavior as TypeScript runtime scripts. Save the scene. ${UNITS}`,
  async verify(ed) {
    const checks = [];
    const scene = await walkScene(ed);
    const player = await singleNamed(ed, scene, 'Player', null, checks);
    const wall = await singleNamed(ed, scene, 'Wall', null, checks);
    const wallBounds = wall ? await worldBounds(ed, wall.id) : null;
    checks.push(
      check(
        'wall:placed',
        wallBounds && near(wallBounds.center, [0, 1.5, -8], 0.1) && near(wallBounds.size, [10, 3, 0.5], 0.15),
        wallBounds ? `center ${fmt(wallBounds.center)}, size ${fmt(wallBounds.size)}` : 'no bounds'
      )
    );
    // How far below the Player node its meshes reach, so its feet can be followed at runtime
    const playerBounds = player ? await worldBounds(ed, player.id) : null;
    const playerOrigin = player ? await worldPosition(ed, scene, player.id) : null;
    const footOffset = playerBounds && playerOrigin ? playerBounds.min[1] - playerOrigin[1] : null;
    const camera = await singleNamed(ed, scene, 'Follow Camera', null, checks);
    const active = (await ed.call('camera_get_active')).data?.camera;
    checks.push(
      check(
        'camera:active',
        !!camera && active?.id === camera.id,
        `active camera ${active?.name ?? 'none'}${camera && active?.id !== camera.id ? ', not Follow Camera' : ''}`
      )
    );
    await allScriptsCompile(ed, scene, checks);
    const ids = [
      'runtime:camera-offset',
      'runtime:camera-looks',
      'runtime:move-speed',
      'runtime:camera-follows',
      'runtime:wall-blocks',
      'runtime:on-ground',
      'runtime:no-errors'
    ];
    checks.push(
      ...(await runtimeChecks(ed, this.scenePath, ids, async (play) => {
        const heights = [];
        const sample = async () => {
          const result = await play.query(['Player', 'Follow Camera']);
          const p = result.nodes?.find((node) => node.name === 'Player');
          const c = result.nodes?.find((node) => node.name === 'Follow Camera');
          if (!p || !c) {
            throw new Error(`${!p ? 'Player' : 'Follow Camera'} is not in the running scene`);
          }
          heights.push(p.world_position[1]);
          const offset = sub(c.world_position, p.world_position);
          const toPlayer = sub(p.world_position, c.world_position);
          const length = Math.hypot(...toPlayer);
          const look = length > 1e-6 ? c.world_forward.reduce((sum, v, i) => sum + (v * toPlayer[i]) / length, 0) : 0;
          return { p: p.world_position, offset, look };
        };
        const hold = async (code, seconds) => {
          await play.input([{ type: 'key_down', code }]);
          await play.step({ seconds });
          await play.input([{ type: 'key_up', code }]);
        };
        const goodOffset = (s) => near(s.offset, [0, 3, 6], 0.5);
        await play.step({ seconds: 1.5 });
        const s0 = await sample();
        // Not so far that the player gets past the end of the wall
        await hold('KeyD', 0.6);
        const s1 = await sample();
        await play.step({ seconds: 1.5 });
        const s2 = await sample();
        await hold('KeyW', 3);
        await play.step({ seconds: 1.5 });
        const s3 = await sample();
        const moved = sub(s1.p, s0.p);
        const drift = Math.max(...heights) - Math.min(...heights);
        // The ground's top is at y = 0: the player's feet stay on it, neither sunk in nor floating
        const feet = footOffset === null ? null : [Math.min(...heights) + footOffset, Math.max(...heights) + footOffset];
        const onGround = !!feet && drift < 0.1 && feet[0] > -0.1 && feet[1] < 0.2;
        return [
          check('runtime:camera-offset', goodOffset(s0), `camera offset from the player ${fmt(s0.offset)} at rest`),
          check(
            'runtime:camera-looks',
            s0.look > 0.96 && s2.look > 0.96 && s3.look > 0.96,
            `facing the player: ${fmt([s0.look, s2.look, s3.look], 3)} (1 = straight at it)`
          ),
          check('runtime:move-speed', within(moved[0], 2.7, 3.3) && Math.abs(moved[2]) < 0.2, `D for 0.6 s moved ${fmt(moved)}`),
          check('runtime:camera-follows', goodOffset(s2) && goodOffset(s3), `offset ${fmt(s2.offset)} after moving right, ${fmt(s3.offset)} at the wall`),
          check('runtime:wall-blocks', within(s3.p[2], -7.8, -6.5), `player z ${fmt(s3.p[2])} after W for 3 s (wall face at z = -7.75)`),
          check(
            'runtime:on-ground',
            onGround,
            feet ? `feet between y ${fmt(feet[0], 3)} and ${fmt(feet[1], 3)} (ground top at 0)` : 'no bounds for the player'
          ),
          await noErrorsCheck(play)
        ];
      }))
    );
    return checks;
  }
};

// Plumbing check for the harness itself: one cheap read-only call.
const smoke = {
  id: 'smoke',
  kind: 'smoke',
  scenePath: null,
  prompt: 'Report the size of the editor viewport canvas in pixels, as read from the editor. Do not change anything.',
  async verify(ed, ctx) {
    const status = (await ed.call('editor_status')).data;
    const size = status?.canvas ? `${status.canvas.width}` : null;
    return [check('answer:canvas-width', size && ctx.finalMessage?.includes(size), `expected ${size} in the reply`)];
  }
};

export const TASKS = [tableLamp, valley, spinner, walker, coinGate, cannon, chaseCamera, smoke];
export const DEFAULT_TASKS = ['table-lamp', 'valley', 'spinner', 'walker'];
// Physics, collision, gameplay over several steps and a following camera, all checked at runtime
export const HARD_TASKS = ['coin-gate', 'cannon', 'chase-camera'];
