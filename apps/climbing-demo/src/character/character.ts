import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { DirectionalLight, Scene, SceneNode } from '@zephyr3d/scene';
import { getEngine, HumanoidBodyRig } from '@zephyr3d/scene';
import { FBXImporter, GLTFImporter } from '@zephyr3d/loaders';
import type { ClimbClipSlot, ClimbClips } from '../climb/climb_clips';
import { loadClimbClips } from '../climb/climb_clips';
import type { ClipFacts } from '../climb/clip_tools';
import { ankleHeight, humanoidBody, measureClip, sampleJoints, squareClip } from '../climb/clip_tools';

/** The character model, a Mixamo X Bot */
const MODEL_URL = 'https://cdn.zephyr3d.org/misc/xbot.glb';
/** An idle that stays in place */
const IDLE_URL = 'https://cdn.zephyr3d.org/misc/idle.glb';

/**
 * Clips on foot, by the name the demo plays them by: walking from Mixamo, jumping from Kevin
 * Iglesias' Human Basic Motions FREE (in place, masculine)
 */
export const FOOT_CLIP_FILES = {
  walk: 'walking.fbx',
  jump: 'jump_begin.fbx',
  fall: 'fall.fbx',
  land: 'jump_land.fbx'
} as const;

/** Climbing clips, from Mixamo */
export const CLIMB_CLIP_FILES: Record<ClimbClipSlot, string> = {
  hang: 'hanging_idle.fbx',
  shimmy: 'braced_hang_shimmy.fbx',
  ladder: 'climbing_ladder.fbx',
  climb: 'braced_hang_to_crouch.fbx'
};

export type FootClip = keyof typeof FOOT_CLIP_FILES | 'idle';

/** Times a clip is looked at for where its feet leave or reach the ground */
const SOLE_STEPS = 30;
/** Feet this far above where they stand have left the ground */
const LIFT = 0.04;

/** The clips on foot, and what was measured of them */
export interface FootClips {
  clips: Record<FootClip, ClipFacts>;
  /** Height of the ankles above the soles, standing */
  ankleHeight: number;
  /** Time in the jump clip the feet leave the ground at */
  takeoff: number;
  /** Time in the landing clip the feet reach the ground at */
  touchdown: number;
  /**
   * Height of the middle of the ankles where the jump and the fall start, the hips held where each
   * clip starts them, as they play in the air
   */
  airFeet: { jump: number; fall: number };
}

export interface LoadedCharacter {
  /** The model, a child of the character node */
  model: SceneNode;
  /** Its turn about the vertical, from facing +z to facing -z as the character node does */
  baseRotation: Quaternion;
  foot: FootClips;
  climb: ClimbClips;
}

/**
 * Loads the character model and its clips, puts the model under `node`, and measures the clips.
 *
 * @param baseUrl - Where the clip files are, ending with a slash.
 */
export async function loadCharacter(
  scene: Scene,
  node: SceneNode,
  sun: DirectionalLight,
  baseUrl: string,
  progress: (text: string) => void
): Promise<LoadedCharacter> {
  const resources = getEngine().resourceManager;
  resources.setModelLoader('model/gltf-binary', new GLTFImporter());
  resources.setModelLoader('model/fbx', new FBXImporter());
  const url = (file: string) => new URL(file, new URL(baseUrl, location.href)).href;
  /** Loads a model holding a clip, hidden */
  const fetchSource = async (src: string) => {
    const source = await resources.fetchModel(src, scene);
    source.showState = 'hidden';
    return source;
  };
  const release = (source: SceneNode) => {
    source.remove();
    source.dispose();
  };

  progress('loading the character…');
  const model = await resources.fetchModel(MODEL_URL, scene);
  model.parent = node;
  // Mixamo characters face +z; the character node faces -z
  const baseRotation = Quaternion.fromAxisAngle(Vector3.axisPY(), Math.PI);
  model.rotation = baseRotation;
  model.iterate((child) => {
    if (child.isMesh()) {
      child.castShadow = true;
      sun.shadow.shadowRegion.addDynamicCaster(child);
    }
  });
  const animations = model.animationSet;
  const sources: [FootClip, string][] = [
    ['idle', IDLE_URL],
    ...Object.entries(FOOT_CLIP_FILES).map(
      ([name, file]) => [name as FootClip, url(file)] as [FootClip, string]
    )
  ];
  for (const [name, src] of sources) {
    progress(`loading ${name}…`);
    const source = await fetchSource(src);
    try {
      const sourceName = source.animationSet.getAnimationNames()[0];
      if (!sourceName) {
        throw new Error(`${src} has no animation`);
      }
      if (
        !animations.copyHumanoidAnimationFrom(source.animationSet, sourceName, name, { rootMotion: 'scaled' })
      ) {
        throw new Error(`${src} could not be retargeted to the character`);
      }
    } finally {
      release(source);
    }
  }

  const body = humanoidBody(model);
  const clips = {} as Record<FootClip, ClipFacts>;
  for (const [name] of sources) {
    clips[name] = measureClip(animations, node, body, name, squareClip(animations, node, body, name));
  }
  const standing = ankleHeight(animations, node, body, 'idle', 0, 'none');
  // The jump plays from where the feet leave the ground, as the capsule leaves it when the jump
  // is taken; the landing from where the feet reach it
  const feet = [body[HumanoidBodyRig.LeftFoot], body[HumanoidBodyRig.RightFoot]];
  const soles = (name: FootClip) =>
    Array.from({ length: SOLE_STEPS + 1 }, (_, i) => {
      const time = (clips[name].duration * i) / SOLE_STEPS;
      const [lf, rf] = sampleJoints(animations, node, name, time, 'none', feet);
      return { time, sole: Math.min(lf.y, rf.y) };
    });
  const jumpSoles = soles('jump');
  const takeoff = jumpSoles.find((s) => s.sole > jumpSoles[0].sole + LIFT)?.time ?? 0;
  const landSoles = soles('land');
  const ground = Math.min(...landSoles.map((s) => s.sole));
  const touchdown = landSoles.find((s) => s.sole <= ground + LIFT)?.time ?? 0;
  const airFeet = {
    jump: ankleHeight(animations, node, body, 'jump', takeoff, 'xyz'),
    fall: ankleHeight(animations, node, body, 'fall', 0, 'xyz')
  };

  const climb = await loadClimbClips({
    node,
    model,
    standClip: 'idle',
    load: async (slot) => ({ model: await fetchSource(url(CLIMB_CLIP_FILES[slot])) }),
    release: (source) => release(source.model),
    progress
  });
  animations.consumeRootMotion();
  return {
    model,
    baseRotation,
    foot: { clips, ankleHeight: standing, takeoff, touchdown, airFeet },
    climb
  };
}
