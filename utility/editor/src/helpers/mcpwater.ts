/**
 * Water tools of the editor MCP bridge: the interaction field of a Water node.
 */
import type { Water } from '@zephyr3d/scene';
import { WaterInteraction } from '@zephyr3d/scene';
import type { SceneController } from '../controllers/scenecontroller';
import { SnapshotCommand, nodeResolver } from '../commands/scenecommands';
import { findMcpNode } from './mcpnodeid';

/** Fields of a WaterInteraction the tool may set, by name. */
const SETTABLE = [
  'resolution',
  'windowSize',
  'waveSpeed',
  'damping',
  'maxAmplitude',
  'foamAmount',
  'foamDecay',
  'foamMinSpeed',
  'foamMaxSpeed',
  'breakingAcceleration',
  'foamDiffusion',
  'spongeWidth',
  'shallowDepth',
  'shoreAbsorbDepth'
] as const;

function describe(interaction: WaterInteraction | null) {
  if (!interaction) {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const key of SETTABLE) {
    out[key] = interaction[key];
  }
  out.followMode = interaction.followMode;
  out.origin = [interaction.originX, interaction.originZ];
  return out;
}

type InteractionSettings = {
  fields: Record<string, number>;
  followMode: WaterInteraction['followMode'];
} | null;

/** The settings of a water's interaction field (null when it has none), for undo */
function captureSettings(water: Water): InteractionSettings {
  const interaction = water.interaction;
  if (!interaction) {
    return null;
  }
  const fields: Record<string, number> = {};
  for (const key of SETTABLE) {
    fields[key] = interaction[key];
  }
  return { fields, followMode: interaction.followMode };
}

function restoreSettings(water: Water, settings: InteractionSettings) {
  if (!settings) {
    water.interaction = null;
    return;
  }
  let interaction = water.interaction;
  if (!interaction) {
    interaction = new WaterInteraction();
    water.interaction = interaction;
  }
  for (const key of SETTABLE) {
    (interaction as any)[key] = settings.fields[key];
  }
  interaction.followMode = settings.followMode;
}

/**
 * Attaches, configures or detaches the interaction field of a Water node, and
 * fires impulses into it: `enabled` true creates one when missing, false
 * removes it; `properties` sets fields by name; `impulses` are [x, z, radius,
 * strength] in world units, strength a height in metres.
 */
export async function editWaterInteraction(controller: SceneController | null, params: any) {
  const scene = controller?.model?.scene ?? null;
  if (!scene) {
    return { interaction: null, err: 'No scene is currently opened' };
  }
  const node = findMcpNode(scene, String(params.node_id ?? ''));
  if (!node || !node.isWater()) {
    return { interaction: null, err: `Not a Water node: ${params.node_id}` };
  }
  const water = node as Water;
  const props: Record<string, unknown> =
    params.properties && typeof params.properties === 'object' ? params.properties : {};
  for (const key of Object.keys(props)) {
    if (!(SETTABLE as readonly string[]).includes(key)) {
      return { interaction: describe(water.interaction), err: `Unknown or read-only field: ${key}` };
    }
  }
  if (!water.interaction && params.enabled !== true && params.enabled !== false) {
    return { interaction: null, err: 'The water has no interaction field; pass enabled: true to add one' };
  }
  // Adding, removing and configuring the field are one undoable step; impulses are not undone
  if (
    (params.enabled === true && !water.interaction) ||
    (params.enabled === false && water.interaction) ||
    (params.enabled !== false && Object.keys(props).length > 0)
  ) {
    await controller!.view.cmdManager.execute(
      new SnapshotCommand({
        desc: 'Edit water interaction',
        resolve: nodeResolver(water),
        capture: captureSettings,
        restore: restoreSettings,
        change: (target: Water) => {
          if (params.enabled === false) {
            target.interaction = null;
            return;
          }
          if (!target.interaction) {
            target.interaction = new WaterInteraction();
          }
          for (const [key, value] of Object.entries(props)) {
            (target.interaction as any)[key] = Number(value);
          }
        }
      })
    );
  }
  const interaction = water.interaction;
  if (!interaction) {
    return { interaction: null, err: null };
  }
  const impulses: unknown[] = Array.isArray(params.impulses) ? params.impulses : [];
  for (const imp of impulses) {
    const [x, z, radius, strength] = (imp as number[]).map(Number);
    interaction.addImpulse(x, z, radius, strength);
  }
  // A row of the field along x at a world z, decimated to `count` samples
  let row = null;
  if (params.read_row && typeof params.read_row === 'object') {
    const r = await interaction.readRow(Number(params.read_row.z ?? 0));
    if (r) {
      const count = Math.max(2, Math.min(r.heights.length, Math.floor(Number(params.read_row.count ?? 64))));
      const stride = r.heights.length / count;
      const xs: number[] = [];
      const hs: number[] = [];
      for (let i = 0; i < count; i++) {
        // Peak magnitude within each stride, so a thin crest is not skipped
        let best = 0;
        let bi = Math.floor(i * stride);
        for (let j = Math.floor(i * stride); j < Math.floor((i + 1) * stride); j++) {
          if (Math.abs(r.heights[j]) > Math.abs(best)) {
            best = r.heights[j];
            bi = j;
          }
        }
        xs.push(Math.round((r.x0 + bi * r.texel) * 100) / 100);
        hs.push(Math.round(best * 10000) / 10000);
      }
      row = { z: r.z, x: xs, h: hs };
    }
  }
  return { interaction: describe(interaction), row, err: null };
}
