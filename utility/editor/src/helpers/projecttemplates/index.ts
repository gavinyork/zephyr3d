/**
 * Project templates: a new project that starts as a small playable game, built from the editor's
 * built-in meshes and materials with the scripts that play it, so it needs no other assets.
 *
 * A template writes its scripts and its HUD, builds its startup scene and saves it, and sets the
 * project's startup scene and title. Everything it makes is the project's own to change from then on.
 */
import { AABB, Quaternion, Vector3, type VFS } from '@zephyr3d/base';
import {
  CapsuleShape,
  CharacterController,
  Collider,
  DirectionalLight,
  getEngine,
  Mesh,
  NodePhysics,
  RigidBody,
  Scene,
  SceneNode,
  ScriptAttachment,
  type MeshMaterial,
  type Primitive
} from '@zephyr3d/scene';
import {
  BUILTIN_BOX,
  createSurfaceMaterial,
  fetchBuiltinPrimitive,
  setupCamera,
  type SurfaceDesc
} from '../examplescenes/common';
import { buildHud, HUD_PATH, HUD_SCRIPT_PATH, type HudDesc } from './hud';
import {
  FIRST_PERSON_PLAYER_SCRIPT,
  ORBIT_VIEWER_SCRIPT,
  PLAYER_HUD_SCRIPT,
  THIRD_PERSON_PLAYER_SCRIPT,
  TURNTABLE_SCRIPT,
  VIEWER_HUD_SCRIPT
} from './scripts';

const BUILTIN_CYLINDER = '/assets/@builtins/primitives/cylinder.zmsh';
const BUILTIN_TORUS = '/assets/@builtins/primitives/torus.zmsh';

/** Startup scene of every template */
export const TEMPLATE_SCENE_PATH = '/assets/scenes/main.zscn';
/** The third person player's body */
const PLAYER_BODY_PATH = '/assets/meshes/player_body.zmsh';

export interface ProjectTemplateContext {
  /** The startup scene being built */
  scene: Scene;
  /** Writes a script of the template into the project */
  writeScript(path: string, source: string): Promise<void>;
  /** Writes any other file of the template into the project */
  writeFile(path: string, content: string): Promise<void>;
}

export interface ProjectTemplate {
  id: string;
  label: string;
  /** One line on what the new project starts as */
  description: string;
  build(ctx: ProjectTemplateContext): Promise<void>;
}

type Vec3 = [number, number, number];

/**
 * Writes a capsule mesh asset `height` tall in all, ends included, with a radius of `radius`. It
 * stays a capsule shape, whose size can be changed in the editor.
 */
async function writeCapsule(ctx: ProjectTemplateContext, path: string, height: number, radius: number) {
  const shape = new CapsuleShape({ radius, height: Math.max(0, height - 2 * radius) });
  try {
    const data = await getEngine().resourceManager.serializeObject(shape);
    await ctx.writeFile(path, JSON.stringify({ type: 'Default', data }, null, 2));
  } finally {
    shape.dispose();
  }
  const primitive = await getEngine().resourceManager.fetchPrimitive(path);
  if (!primitive) {
    throw new Error(`The capsule was written but could not be loaded: ${path}`);
  }
  return primitive;
}

/** Writes the HUD of the game and its script, and lets the scene open it */
async function addHud(ctx: ProjectTemplateContext, script: string, desc: HudDesc) {
  await ctx.writeScript(HUD_SCRIPT_PATH, script);
  await ctx.writeFile(HUD_PATH, await buildHud(desc));
  ctx.scene.uiFiles = [HUD_PATH];
}

/** Places meshes made of the built-in meshes, with colliders for the ones to walk on and push */
class LevelBuilder {
  private box: Primitive = null;
  constructor(
    readonly scene: Scene,
    readonly parent: SceneNode
  ) {}
  async init() {
    this.box = await fetchBuiltinPrimitive(BUILTIN_BOX);
    return this;
  }
  /**
   * A box of the given size, centered at `center`; static and solid unless `mass` makes it a
   * dynamic body
   */
  block(
    name: string,
    size: Vec3,
    center: Vec3,
    material: MeshMaterial,
    options?: { rotation?: Quaternion; mass?: number; collider?: boolean }
  ) {
    const mesh = new Mesh(this.scene, this.box, material);
    mesh.name = name;
    mesh.parent = this.parent;
    mesh.position = new Vector3(center[0], center[1], center[2]);
    mesh.scale = new Vector3(size[0], size[1], size[2]);
    if (options?.rotation) {
      mesh.rotation = options.rotation;
    }
    if (options?.collider !== false) {
      // The unit box collider scales with the node
      const collider = new Collider();
      if (options?.mass) {
        const body = new RigidBody();
        body.mass = options.mass;
        mesh.physics = new NodePhysics({ body, colliders: [collider] });
      } else {
        mesh.physics = new NodePhysics({ colliders: [collider] });
      }
    }
    return mesh;
  }
}

function group(scene: Scene, name: string, parent?: SceneNode) {
  const node = new SceneNode(scene);
  node.name = name;
  if (parent) {
    node.parent = parent;
  }
  return node;
}

/** What the sun's shadow covers: see {@link addSun} */
type ShadowCasters = {
  /** Groups that stay put, the level; their meshes are read once */
  static: SceneNode[];
  /** Groups that move, the player and physics bodies; followed as they move */
  dynamic: SceneNode[];
  /** The play area, so a body falling out of it does not stretch the shadow */
  limit: AABB;
};

/**
 * A sun at the given elevation and azimuth in degrees, whose shadow covers only the casters,
 * clipped to the play area, so its shadow map is spent on the template's small scene rather than
 * the whole scene bounds. The casters are saved with the light.
 */
function addSun(scene: Scene, elevationDeg: number, azimuthDeg: number, casters: ShadowCasters) {
  const sun = new DirectionalLight(scene);
  sun.name = 'Sun';
  sun.sunLight = true;
  const elevation = (elevationDeg * Math.PI) / 180;
  const azimuth = (azimuthDeg * Math.PI) / 180;
  sun.lookAt(
    new Vector3(
      Math.cos(elevation) * Math.cos(azimuth),
      Math.sin(elevation),
      Math.cos(elevation) * Math.sin(azimuth)
    ),
    Vector3.zero(),
    Vector3.axisPY()
  );
  sun.castShadow = true;
  sun.shadow.staticCasterNodeIds = casters.static.map((node) => node.persistentId);
  sun.shadow.dynamicCasterNodeIds = casters.dynamic.map((node) => node.persistentId);
  sun.shadow.shadowRegion.setLimit(casters.limit);
  return sun;
}

/** The yard's walls stand on its edges, 20 m from the middle; a little room above for jumps */
function yardShadowLimit() {
  return new AABB(new Vector3(-20.5, -1, -20.5), new Vector3(20.5, 8, 20.5));
}

async function materials<K extends string>(descs: Record<K, SurfaceDesc>) {
  const result = {} as Record<K, MeshMaterial>;
  for (const key of Object.keys(descs) as K[]) {
    result[key] = await createSurfaceMaterial(descs[key]);
  }
  return result;
}

/**
 * The yard the two player templates play in: a walled floor with steps up to a platform, a ramp
 * down from it, a ledge to jump onto, pillars to steer by and crates to push.
 */
async function buildYard(scene: Scene, wallHeight: number) {
  const m = await materials({
    ground: { albedo: [0.5, 0.52, 0.55], roughness: 0.9 },
    wall: { albedo: [0.62, 0.6, 0.56], roughness: 0.85 },
    stone: { albedo: [0.42, 0.45, 0.5], roughness: 0.8 },
    crate: { albedo: [0.78, 0.5, 0.22], roughness: 0.7 },
    red: { albedo: [0.7, 0.16, 0.12], roughness: 0.6 },
    blue: { albedo: [0.15, 0.32, 0.7], roughness: 0.6 },
    green: { albedo: [0.2, 0.55, 0.25], roughness: 0.6 }
  });
  const level = group(scene, 'Level', scene.rootNode);
  const b = await new LevelBuilder(scene, level).init();
  const half = 20;
  b.block('Ground', [half * 2, 1, half * 2], [0, -0.5, 0], m.ground);
  const t = 0.5;
  b.block('Wall North', [half * 2, wallHeight, t], [0, wallHeight / 2, -half + t / 2], m.wall);
  b.block('Wall South', [half * 2, wallHeight, t], [0, wallHeight / 2, half - t / 2], m.wall);
  b.block('Wall West', [t, wallHeight, half * 2 - 2 * t], [-half + t / 2, wallHeight / 2, 0], m.wall);
  b.block('Wall East', [t, wallHeight, half * 2 - 2 * t], [half - t / 2, wallHeight / 2, 0], m.wall);

  // Steps 0.25 m high, low enough to walk up, to a platform 1.25 m high
  const stepHeight = 0.25;
  const stepDepth = 0.6;
  const steps = group(scene, 'Steps', level);
  const stepBuilder = await new LevelBuilder(scene, steps).init();
  for (let i = 0; i < 5; i++) {
    const h = stepHeight * (i + 1);
    stepBuilder.block(`Step ${i + 1}`, [2.5, h, stepDepth], [6, h / 2, -2 - stepDepth * i], m.stone);
  }
  const platformTop = stepHeight * 5;
  const platformFront = -2 - stepDepth * 4 - stepDepth / 2;
  const platformDepth = 4;
  b.block(
    'Platform',
    [4, platformTop, platformDepth],
    [6, platformTop / 2, platformFront - platformDepth / 2],
    m.stone
  );
  // A 20 degree ramp back down from the far side of the platform
  const slope = (20 * Math.PI) / 180;
  const rampLength = platformTop / Math.sin(slope);
  const rampRun = platformTop / Math.tan(slope);
  const rampThickness = 0.2;
  const rampTop = platformFront - platformDepth;
  // Tilted about X so its far (-Z) end is low; its middle sits on the line from the platform edge to the floor
  const rampRotation = Quaternion.fromAxisAngle(Vector3.axisPX(), -slope);
  const normal = rampRotation.transform(Vector3.axisPY(), new Vector3());
  b.block(
    'Ramp',
    [2.5, rampThickness, rampLength],
    [
      6,
      platformTop / 2 - normal.y * (rampThickness / 2),
      rampTop - rampRun / 2 - normal.z * (rampThickness / 2)
    ],
    m.stone,
    { rotation: rampRotation }
  );
  // Too high to step onto: it has to be jumped
  b.block('Ledge', [2, 0.6, 2], [-5, 0.3, 3], m.blue);
  // Tall pillars to steer by
  b.block('Pillar Red', [1, 3, 1], [-9, 1.5, -9], m.red);
  b.block('Pillar Green', [1, 3, 1], [-12, 1.5, 6], m.green);
  b.block('Pillar Blue', [1, 3, 1], [12, 1.5, 8], m.blue);
  return { level, crate: m.crate };
}

export const thirdPersonTemplate: ProjectTemplate = {
  id: 'third_person',
  label: 'Third Person',
  description:
    'A character you walk, run and jump through a small yard, with a camera that follows it and does not go through walls.',
  async build(ctx) {
    const { scene } = ctx;
    const scriptPath = '/assets/scripts/thirdpersonplayer.ts';
    await ctx.writeScript(scriptPath, THIRD_PERSON_PLAYER_SCRIPT);
    const { level, crate } = await buildYard(scene, 1.2);
    const crates = group(scene, 'Crates', level);
    const crateBuilder = await new LevelBuilder(scene, crates).init();
    for (let i = 0; i < 5; i++) {
      crateBuilder.block(`Crate ${i + 1}`, [0.8, 0.8, 0.8], [-3 + i * 1.1, 0.4, -4], crate, { mass: 15 });
    }

    // The player: a character controller with a simple figure, facing -Z towards the yard
    const m = await materials({
      body: { albedo: [0.25, 0.6, 0.85], roughness: 0.5 },
      visor: { albedo: [0.05, 0.05, 0.06], roughness: 0.2 }
    });
    const player = group(scene, 'Player', scene.rootNode);
    player.position = new Vector3(0, 0, 6);
    player.rotation = Quaternion.fromAxisAngle(Vector3.axisPY(), Math.PI);
    const character = new CharacterController();
    character.height = 1.8;
    character.radius = 0.3;
    player.physics = new NodePhysics({ character });
    player.scripts = [new ScriptAttachment(scriptPath, null)];
    // A capsule of its own the size of the character: the built-in one scaled to that size would
    // have pointed ends
    const bodyShape = await writeCapsule(ctx, PLAYER_BODY_PATH, character.height, character.radius);
    const body = new Mesh(scene, bodyShape, m.body);
    body.name = 'Body';
    body.parent = player;
    body.position = new Vector3(0, character.height / 2, 0);
    // Shows which way it faces: its front is +Z
    const visor = new Mesh(scene, await fetchBuiltinPrimitive(BUILTIN_BOX), m.visor);
    visor.name = 'Visor';
    visor.parent = player;
    visor.position = new Vector3(0, 1.5, 0.24);
    visor.scale = new Vector3(0.36, 0.1, 0.12);

    // Crates are under Level too: a mesh under both a static and a dynamic group is dynamic
    addSun(scene, 45, 60, { static: [level], dynamic: [player, crates], limit: yardShadowLimit() });
    // The script makes this camera follow the player; this is the view of the scene in the editor
    setupCamera(scene, new Vector3(0, 2.6, 10.5), new Vector3(0, 1.3, 6), 0.1, 500);
    await addHud(ctx, PLAYER_HUD_SCRIPT, {
      help: 'Click to play',
      controls: [
        ['WASD', 'Walk'],
        ['Shift', 'Run'],
        ['Space', 'Jump'],
        ['Mouse', 'Turn the camera'],
        ['Wheel', 'Zoom'],
        ['Esc', 'Release the mouse']
      ],
      touch: {
        help: 'Walk with the stick, drag beside it to look around',
        buttons: [
          ['A', 'Jump'],
          ['LB', 'Run']
        ]
      }
    });
  }
};

export const firstPersonTemplate: ProjectTemplate = {
  id: 'first_person',
  label: 'First Person',
  description:
    'Walk, run and jump through a walled yard seen through your own eyes, and push crates over with a click.',
  async build(ctx) {
    const { scene } = ctx;
    const scriptPath = '/assets/scripts/firstpersonplayer.ts';
    await ctx.writeScript(scriptPath, FIRST_PERSON_PLAYER_SCRIPT);
    const { level, crate } = await buildYard(scene, 3);
    // A pyramid of crates to knock over
    const crates = group(scene, 'Crates', level);
    const crateBuilder = await new LevelBuilder(scene, crates).init();
    const size = 0.6;
    let n = 0;
    for (let row = 0; row < 4; row++) {
      for (let i = 0; i < 4 - row; i++) {
        const x = -2 + (i - (3 - row) / 2) * (size + 0.02);
        crateBuilder.block(`Crate ${++n}`, [size, size, size], [x, size / 2 + row * size, -4], crate, {
          mass: 8
        });
      }
    }

    // The player: a character controller without a model, looking down -Z at the yard
    const player = group(scene, 'Player', scene.rootNode);
    player.position = new Vector3(0, 0, 8);
    const character = new CharacterController();
    character.height = 1.8;
    character.radius = 0.3;
    player.physics = new NodePhysics({ character });
    player.scripts = [new ScriptAttachment(scriptPath, null)];

    addSun(scene, 50, 120, { static: [level], dynamic: [crates], limit: yardShadowLimit() });
    // The script puts this camera at the player's eyes; this is the view of the scene in the editor
    setupCamera(scene, new Vector3(0, 1.6, 8), new Vector3(0, 1.6, 0), 0.05, 500);
    await addHud(ctx, PLAYER_HUD_SCRIPT, {
      help: 'Click to play',
      controls: [
        ['WASD', 'Walk'],
        ['Shift', 'Run'],
        ['Space', 'Jump'],
        ['Mouse', 'Look around'],
        ['Click', 'Push what is in front of you'],
        ['Esc', 'Release the mouse']
      ],
      crosshair: true,
      touch: {
        help: 'Walk with the stick, drag beside it to look around',
        buttons: [
          ['A', 'Jump'],
          ['LB', 'Run'],
          ['RT', 'Push']
        ]
      }
    });
  }
};

export const showroomTemplate: ProjectTemplate = {
  id: 'showroom',
  label: 'Showroom',
  description:
    'A model on a turning pedestal that you look around with the mouse, for presenting your own models: replace Display Model with yours, and its name in the HUD.',
  async build(ctx) {
    const { scene } = ctx;
    const viewerPath = '/assets/scripts/orbitviewer.ts';
    const turntablePath = '/assets/scripts/turntable.ts';
    await ctx.writeScript(viewerPath, ORBIT_VIEWER_SCRIPT);
    await ctx.writeScript(turntablePath, TURNTABLE_SCRIPT);
    const m = await materials({
      floor: { albedo: [0.16, 0.16, 0.18], roughness: 0.3 },
      backdrop: { albedo: [0.55, 0.55, 0.58], roughness: 0.9 },
      pedestal: { albedo: [0.85, 0.85, 0.85], roughness: 0.45 },
      gold: { albedo: [1, 0.77, 0.34], metallic: 1, roughness: 0.25 }
    });
    const stage = group(scene, 'Stage', scene.rootNode);
    const b = await new LevelBuilder(scene, stage).init();
    b.block('Floor', [20, 0.2, 20], [0, -0.1, 0], m.floor, { collider: false });
    b.block('Backdrop', [16, 6, 0.3], [0, 3, -5], m.backdrop, { collider: false });
    // The built-in cylinder stands on its base, 1 m tall with a radius of 1
    const pedestalHeight = 0.8;
    const pedestal = new Mesh(scene, await fetchBuiltinPrimitive(BUILTIN_CYLINDER), m.pedestal);
    pedestal.name = 'Pedestal';
    pedestal.parent = stage;
    pedestal.scale = new Vector3(0.9, pedestalHeight, 0.9);

    // The turntable turns whatever is under it; Display Model is the model shown
    const turntable = group(scene, 'Turntable', scene.rootNode);
    turntable.position = new Vector3(0, pedestalHeight, 0);
    turntable.scripts = [new ScriptAttachment(turntablePath, null)];
    // The built-in torus has an outer radius of 1.3: scaled to about 0.6 and stood upright
    const model = new Mesh(scene, await fetchBuiltinPrimitive(BUILTIN_TORUS), m.gold);
    model.name = 'Display Model';
    model.parent = turntable;
    const scale = 0.45;
    model.scale = new Vector3(scale, scale, scale);
    model.rotation = Quaternion.fromAxisAngle(Vector3.axisPX(), Math.PI / 2);
    model.position = new Vector3(0, 1.3 * scale + 0.02, 0);

    // Floor and Backdrop only receive the shadow, so they are left out to keep it to the pedestal
    addSun(scene, 50, 50, {
      static: [pedestal],
      dynamic: [turntable],
      limit: new AABB(new Vector3(-10, -1, -10), new Vector3(10, 8, 10))
    });
    const target: Vec3 = [0, pedestalHeight + 1.3 * scale, 0];
    const camera = setupCamera(
      scene,
      new Vector3(0, target[1] + 0.6, 4.2),
      new Vector3(target[0], target[1], target[2]),
      0.1,
      500
    );
    camera.scripts = [new ScriptAttachment(viewerPath, { target })];
    await addHud(ctx, VIEWER_HUD_SCRIPT, {
      title: 'Display Model',
      help: 'Look around',
      controls: [
        ['Drag', 'Turn'],
        ['Wheel or pinch', 'Zoom']
      ]
    });
  }
};

export const projectTemplates: readonly ProjectTemplate[] = [
  thirdPersonTemplate,
  firstPersonTemplate,
  showroomTemplate
];

export function findProjectTemplate(id: string) {
  return projectTemplates.find((t) => t.id === id) ?? null;
}

/**
 * Writes a template into the open project: its scripts and its startup scene, saved to
 * {@link TEMPLATE_SCENE_PATH}.
 * @returns The startup scene and the files written
 */
export async function applyProjectTemplate(template: ProjectTemplate, vfs: VFS) {
  const files: string[] = [];
  const writeFile = async (path: string, content: string) => {
    const dir = vfs.dirname(path);
    if (!(await vfs.exists(dir))) {
      await vfs.makeDirectory(dir, true);
    }
    await vfs.writeFile(path, content, { encoding: 'utf8', create: true });
    files.push(path);
  };
  const scene = new Scene();
  // The same defaults as a new empty scene
  scene.env.sky.fogType = 'height_fog';
  try {
    await template.build({ scene, writeScript: writeFile, writeFile });
    const dir = vfs.dirname(TEMPLATE_SCENE_PATH);
    if (!(await vfs.exists(dir))) {
      await vfs.makeDirectory(dir, true);
    }
    await getEngine().resourceManager.saveScene(scene, TEMPLATE_SCENE_PATH);
    files.push(TEMPLATE_SCENE_PATH);
  } finally {
    scene.dispose();
  }
  return { scenePath: TEMPLATE_SCENE_PATH, files };
}
