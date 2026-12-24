/**
 * Undoable edits of the detail layers and the grass layers of a clipmap terrain: the commands save
 * every layer before and after the change and put the saved layers back on undo and redo.
 */
import { DRef } from '@zephyr3d/base';
import type { Texture2D } from '@zephyr3d/device';
import type {
  ClipmapTerrain,
  GrassLayerKind,
  GrassLayerSettings,
  TerrainVirtualTextureOptions
} from '@zephyr3d/scene';
import { nodeResolver, SnapshotCommand } from '../commands/scenecommands';
import { eventBus } from '../core/eventbus';

export const GRASS_LAYER_NUMBER_KEYS = [
  'heightRandomness',
  'widthRandomness',
  'tilt',
  'tiltRandomness',
  'bend',
  'bendRandomness',
  'taper',
  'tipDetail',
  'clumpSize',
  'clumpHeightVariation',
  'clumpPull',
  'clumpSameDirection',
  'clumpFaceAway',
  'clumpColorVariation',
  'rootOcclusion',
  'roundness',
  'viewThickening',
  'farNormalStart',
  'farNormalEnd',
  'farRoughness',
  'minScreenWidth',
  'windFacing',
  'windLean',
  'swayAmplitude',
  'swaySpeed',
  'lodDistance',
  'selfShadow',
  'groundOcclusion'
];
export const GRASS_LAYER_BOOLEAN_KEYS = ['castShadow'];
export const GRASS_LAYER_COLOR_KEYS = ['rootColor', 'tipColor', 'transmissionColor'];

interface DetailLayerState {
  albedo: DRef<Texture2D>;
  normal: DRef<Texture2D>;
  uvScale: number;
  roughness: number;
  hexTiling: boolean;
  hexParams: [number, number, number];
}

interface DetailLayersState {
  layers: DetailLayerState[];
  /** Options of the runtime virtual texture, null when it is off */
  rvt: Required<TerrainVirtualTextureOptions> | null;
}

function captureDetailLayers(terrain: ClipmapTerrain): DetailLayersState {
  const material = terrain.material!;
  const layers: DetailLayerState[] = [];
  for (let i = 0; i < material.numDetailMaps; i++) {
    layers.push({
      albedo: new DRef(material.getDetailMap(i)),
      normal: new DRef(material.getDetailNormalMap(i)),
      uvScale: material.getDetailMapUVScale(i),
      roughness: material.getDetailMapRoughness(i),
      hexTiling: material.getDetailMapHexTiling(i),
      hexParams: material.getDetailMapHexParams(i)
    });
  }
  const rvt = terrain.runtimeVirtualTextureOptions;
  return { layers, rvt: rvt ? { ...rvt } : null };
}

function restoreDetailLayers(terrain: ClipmapTerrain, state: DetailLayersState) {
  const material = terrain.material!;
  material.numDetailMaps = state.layers.length;
  for (let i = 0; i < state.layers.length; i++) {
    const layer = state.layers[i];
    material.setDetailMap(i, layer.albedo.get());
    material.setDetailNormalMap(i, layer.normal.get());
    material.setDetailMapUVScale(i, layer.uvScale);
    material.setDetailMapRoughness(i, layer.roughness);
    material.setDetailMapHexParams(i, ...layer.hexParams);
    material.setDetailMapHexTiling(i, layer.hexTiling);
  }
  // After the layers: the runtime virtual texture has nothing to show without them
  const rvt = terrain.runtimeVirtualTextureOptions;
  if (!state.rvt) {
    if (rvt) {
      terrain.setRuntimeVirtualTexture(null);
    }
  } else if (
    !rvt ||
    (Object.keys(state.rvt) as (keyof TerrainVirtualTextureOptions)[]).some((k) => rvt[k] !== state.rvt![k])
  ) {
    terrain.setRuntimeVirtualTexture({ ...state.rvt });
  }
  terrain.invalidateRuntimeVirtualTexture();
  eventBus.dispatchEvent('scene_changed');
  eventBus.dispatchEvent('refresh_properties');
}

function releaseDetailLayers(state: DetailLayersState) {
  for (const layer of state.layers) {
    layer.albedo.dispose();
    layer.normal.dispose();
  }
}

/**
 * An undoable change of the detail layers of a terrain (textures, parameters, count) and of its
 * runtime virtual texture
 */
export function detailLayersCommand(
  terrain: ClipmapTerrain,
  desc: string,
  change: (terrain: ClipmapTerrain) => void | Promise<void>
) {
  return new SnapshotCommand<ClipmapTerrain, DetailLayersState>({
    desc,
    resolve: nodeResolver(terrain),
    capture: captureDetailLayers,
    restore: restoreDetailLayers,
    change,
    release: releaseDetailLayers
  });
}

interface GrassLayerState {
  kind: GrassLayerKind;
  /** Tells the layer apart: layers keep their seed when others are added or removed */
  seed: number;
  texture: DRef<Texture2D>;
  settings: GrassLayerSettings;
  cellsPerTexel: number;
  /**
   * The density map the layer had. Not a copy: these commands never change the density of a layer
   * they keep, and nothing changes the map of a removed layer, so a layer put back gets the map it
   * had last, painting included
   */
  densityWidth: number;
  densityHeight: number;
  density: Uint8Array;
}

function captureGrassLayers(terrain: ClipmapTerrain): GrassLayerState[] {
  const grass = terrain.grassRenderer;
  const layers: GrassLayerState[] = [];
  for (let i = 0; i < grass.numLayers; i++) {
    const layer = grass.getLayer(i);
    layers.push({
      kind: layer.kind,
      seed: layer.seed,
      texture: new DRef(layer.getAlbedoMap()),
      settings: layer.getSettings(),
      cellsPerTexel: layer.cellsPerTexel,
      densityWidth: layer.densityMapWidth,
      densityHeight: layer.densityMapHeight,
      density: layer.densityMap
    });
  }
  return layers;
}

function restoreGrassLayers(terrain: ClipmapTerrain, state: GrassLayerState[]) {
  const grass = terrain.grassRenderer;
  // Layers are matched by seed: remove the ones the state does not have, put back the ones it has
  // that are missing, at their places
  const seeds = new Set(state.map((layer) => layer.seed));
  for (let i = grass.numLayers - 1; i >= 0; i--) {
    if (!seeds.has(grass.getLayer(i).seed)) {
      grass.removeLayer(i);
    }
  }
  for (let i = 0; i < state.length; i++) {
    const saved = state[i];
    if (grass.getLayer(i)?.seed !== saved.seed) {
      grass.addLayer(
        saved.settings.bladeWidth!,
        saved.settings.bladeHeight!,
        saved.texture.get(),
        saved.kind,
        {
          index: i,
          seed: saved.seed
        }
      );
      grass
        .getLayer(i)
        .setDensityData(saved.densityWidth, saved.densityHeight, saved.cellsPerTexel, saved.density);
    }
    const layer = grass.getLayer(i);
    layer.setAlbedoMap(saved.texture.get());
    layer.cellsPerTexel = saved.cellsPerTexel;
    layer.applySettings(saved.settings);
  }
  while (grass.numLayers > state.length) {
    grass.removeLayer(grass.numLayers - 1);
  }
  eventBus.dispatchEvent('scene_changed');
  eventBus.dispatchEvent('refresh_properties');
}

function releaseGrassLayers(state: GrassLayerState[]) {
  for (const layer of state) {
    layer.texture.dispose();
  }
}

/** An undoable change of the grass layers of a terrain: textures, settings, added and removed layers */
export function grassLayersCommand(
  terrain: ClipmapTerrain,
  desc: string,
  change: (terrain: ClipmapTerrain) => void | Promise<void>
) {
  return new SnapshotCommand<ClipmapTerrain, GrassLayerState[]>({
    desc,
    resolve: nodeResolver(terrain),
    capture: captureGrassLayers,
    restore: restoreGrassLayers,
    change,
    release: releaseGrassLayers
  });
}
