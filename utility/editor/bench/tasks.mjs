// Benchmark tasks. A prompt states the goal the way a user would, without
// naming editor tools or engine APIs. `scenePath` is reopened from disk
// before verify(), so checks see only what the agent saved.
import {
  fmt,
  nodeProperties,
  quatRotate,
  scriptAttachments,
  scriptErrors,
  unionBounds,
  walkScene,
  worldBounds,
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

export const TASKS = [tableLamp, valley, spinner, walker, smoke];
export const DEFAULT_TASKS = ['table-lamp', 'valley', 'spinner', 'walker'];
