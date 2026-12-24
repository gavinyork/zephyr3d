/**
 * Undoable edits of the detail layers and the grass layers of a clipmap terrain: the commands save
 * every layer before and after the change and put the saved layers back on undo and redo.
 */
import { DRef, Vector4 } from '@zephyr3d/base';
import type { Texture2D } from '@zephyr3d/device';
import type { ClipmapTerrain, GrassLayerKind, TerrainVirtualTextureOptions } from '@zephyr3d/scene';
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
  texture: DRef<Texture2D>;
  bladeWidth: number;
  bladeHeight: number;
  drawDistance: number;
  farDensity: number;
  cellsPerTexel: number;
  /**
   * The density map the layer had. Not a copy: these commands never change density, and a layer
   * they remove and add back gets the map it had last, painting included
   */
  densityWidth: number;
  densityHeight: number;
  density: Uint8Array;
  settings: Record<string, number | boolean | Vector4>;
}

function captureGrassLayers(terrain: ClipmapTerrain): GrassLayerState[] {
  const grass = terrain.grassRenderer;
  const layers: GrassLayerState[] = [];
  for (let i = 0; i < grass.numLayers; i++) {
    const layer = grass.getLayer(i);
    const settings: Record<string, number | boolean | Vector4> = {};
    for (const key of [...GRASS_LAYER_NUMBER_KEYS, ...GRASS_LAYER_BOOLEAN_KEYS]) {
      settings[key] = (layer as any)[key];
    }
    for (const key of GRASS_LAYER_COLOR_KEYS) {
      settings[key] = new Vector4((layer as any)[key] as Vector4);
    }
    layers.push({
      kind: layer.kind,
      texture: new DRef(layer.getAlbedoMap()),
      bladeWidth: layer.bladeWidth,
      bladeHeight: layer.bladeHeight,
      drawDistance: layer.drawDistance,
      farDensity: layer.farDensity,
      cellsPerTexel: layer.cellsPerTexel,
      densityWidth: layer.densityMapWidth,
      densityHeight: layer.densityMapHeight,
      density: layer.densityMap,
      settings
    });
  }
  return layers;
}

function restoreGrassLayers(terrain: ClipmapTerrain, state: GrassLayerState[]) {
  const grass = terrain.grassRenderer;
  while (grass.numLayers > state.length) {
    grass.removeLayer(grass.numLayers - 1);
  }
  for (let i = 0; i < state.length; i++) {
    const saved = state[i];
    if (i >= grass.numLayers) {
      grass.addLayer(saved.bladeWidth, saved.bladeHeight, saved.texture.get(), saved.kind);
      grass
        .getLayer(i)
        .setDensityData(saved.densityWidth, saved.densityHeight, saved.cellsPerTexel, saved.density);
    }
    const layer = grass.getLayer(i);
    layer.setAlbedoMap(saved.texture.get());
    layer.setBladeSize(saved.bladeWidth, saved.bladeHeight);
    layer.drawDistance = saved.drawDistance;
    layer.farDensity = saved.farDensity;
    layer.cellsPerTexel = saved.cellsPerTexel;
    for (const key of Object.keys(saved.settings)) {
      const value = saved.settings[key];
      (layer as any)[key] = value instanceof Vector4 ? new Vector4(value) : value;
    }
  }
  eventBus.dispatchEvent('scene_changed');
  eventBus.dispatchEvent('refresh_properties');
}

function releaseGrassLayers(state: GrassLayerState[]) {
  for (const layer of state) {
    layer.texture.dispose();
  }
}

/** An undoable change of the grass layers of a terrain: textures, parameters, added layers */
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
