import type { VisualScene } from './types';
import { uiAtlas, uiControls, uiShapes, uiText, uiTheme } from './scenes/ui';
import { uiNodes } from './scenes/ui-nodes';
import { uiTouch } from './scenes/ui-touch';
import { text3d } from './scenes/text';
import { sanityOrientation } from './scenes/sanity-orientation';
import {
  hair,
  skinDiffusionJade,
  hairMarschner,
  pbrMetalRoughGrid,
  skinShadow,
  sss,
  unlitTextured,
  pbrClearcoat,
  pbrAnisotropy,
  pbrBlueprintNormal,
  pbrSheen,
  pbrIridescence,
  pbrTransmission,
  pbrTransmissionAmbient
} from './scenes/materials';
import { pbrEnvRoughMetal, pbrIbl, skyAtmosphere } from './scenes/env';
import {
  openPBRAnisotropy,
  openPBRAnisotropyEnv,
  openPBRAnisotropyTexture,
  openPBRCoat,
  openPBRCoatColor,
  openPBRCoatFurnace,
  openPBRCoatNormal,
  openPBRCoatRectLight,
  openPBRCoatRoughness,
  openPBRCoatSSR,
  openPBRDielectric,
  openPBRDiffuse,
  openPBREnv,
  openPBRFurnace,
  openPBRFuzz,
  openPBRFuzzFurnace,
  openPBRFuzzLayers,
  openPBRFuzzNormal,
  openPBRFuzzRectLight,
  openPBRMetal,
  openPBRMetalEdge,
  openPBRRectLight,
  openPBRThinFilm,
  openPBRThinFilmFurnace,
  openPBRThinFilmLayers,
  openPBRThinFilmLight
} from './scenes/openpbr';
import {
  openPBRDispersion,
  openPBRScatter,
  openPBRScatterShadow,
  openPBRScatterFurnace,
  openPBRScatterLights,
  openPBRBubble,
  openPBRTransmissionLights,
  openPBRTransmissionShadow,
  openPBRTransmissionShadowModes,
  openPBRTransmissionShadowSunPCSS,
  openPBRTransmissionSpecularAA,
  openPBRTransmissionSSR,
  pbrTransmissionSpecularAA,
  openPBRTransmissionTAA,
  openPBRThinWalled,
  openPBRTransmission,
  openPBRTransmissionColor,
  openPBRTransmissionDistance,
  openPBRTransmissionFog,
  openPBRTransmissionFurnace,
  openPBRTransmissionLayers
} from './scenes/openpbr-transmission';
import {
  shadowCsm,
  shadowCsmTransition,
  shadowDefaults,
  shadowEsm,
  shadowEsmGround,
  shadowEsmGroundPoint,
  shadowEsmCorner,
  shadowVsmCorner,
  shadowHard,
  shadowNormalOffset,
  shadowPcf,
  shadowPcss,
  shadowVsm
} from './scenes/shadows';
import {
  clusterManyLights,
  clusterManyLightsOrtho,
  rectLightAutoRange,
  rectLightBlueprint,
  rectLightDiffuse,
  rectLightGlossy,
  rectLightMaterials,
  rectLightPcssLarge,
  rectLightPcssSmall,
  rectLightPcssWall,
  rectLightPhysical,
  rectLightShadow,
  rectLightShadowDom,
  pointLightShadowDom,
  spotShadow
} from './scenes/lighting';
import {
  waterCausticsCrest,
  waterCausticsDeepBed,
  waterCausticsMoving,
  waterCausticsOff,
  waterCausticsOn,
  waterCausticsRangeBorder,
  waterCausticsTwoPools,
  waterFoamStorm,
  waterFoamGerstner,
  waterInfiniteHorizon,
  waterInfiniteHorizonRaised,
  waterHorizonReflect,
  waterInfiniteHorizonControl,
  waterSubsurfaceBacklit,
  waterRefractionCheap,
  waterSurfaceGrazing
} from './scenes/water';
import { oitABuffer, oitDualDepth, oitWeighted } from './scenes/oit';
import {
  postFxaa,
  postMotionBlurCamera,
  postMotionBlurLong,
  postMotionBlurObject,
  postMotionBlurRotation,
  postMotionBlurTrailing,
  postToneMapBloom,
  taaMultiframe
} from './scenes/post';
import { eyeAngled, eyeFrontal, eyePupilDilated, eyeSocketOcclusion } from './scenes/eye';
import {
  transmissionThicknessLadder,
  transmissionThicknessScale,
  transmissionThicknessSlant,
  transmissionThicknessSphere,
  transmissionThicknessSphereFine,
  transmissionThicknessLadderPoint,
  transmissionThicknessLadderRect,
  transmissionRectBacklit
} from './scenes/transmission-thickness';
import {
  hairScatterOff,
  hairScatterOn,
  hairShadowDom,
  hairShadowPcf,
  hairFileHelix,
  hairMarschnerStrands,
  hairStrandsFan,
  hairStrandsGpuHelix,
  hairNodeTransform,
  hairSimulation,
  hairSimulationMotion,
  hairSimulationJitter,
  hairSimulationMotionVectors,
  hairSimulationMotionRest,
  hairSimulationMotionBlended,
  hairShadowReceive,
  hairShadowDomDeep,
  hairStrandsHelix,
  hairStrandsWidth
} from './scenes/hair-strands';
import { ktx2Basis } from './scenes/ktx2';
import { gltfCompression } from './scenes/gltf-compression';
import { quantizedVertices } from './scenes/quantized-vertices';
import { zmshBinary } from './scenes/zmsh-binary';
import {
  skinAnimationBank,
  skinBatchInstanceCulling,
  skinBatchInstanceCullingOff,
  skinGpuAnimation,
  skinInstancedCpu
} from './scenes/skinning';
import {
  batchInstanceCulling,
  batchInstanceCullingGrowing,
  batchInstanceCullingGrowingOff,
  batchInstanceCullingOff
} from './scenes/instance-culling';
import { physicsDrop, physicsJoints, physicsMeshGround, physicsVehicle } from './scenes/physics';
import { CLOUD_SHAPING_SCENES } from './scenes/volumetric-clouds';
import {
  LOCAL_FOG_CHECKS,
  localFogClearAnalytic,
  localFogClearInside,
  localFogClearPartial,
  localFogClearVolumetric
} from './scenes/local-fog';

/**
 * Every scene, in a fixed order.
 *
 * Order matters only for reading test output: each scene gets a fresh Scene and
 * camera (see SceneCapturer.capture), so scenes must never depend on having run
 * after another. tests/visual.spec.ts asserts this list against its own copy, so
 * adding a scene here without registering it there fails loudly rather than
 * silently going untested.
 */
export const SCENES: VisualScene[] = [
  // Harness integrity first - if this fails, read nothing else.
  sanityOrientation,
  // Core surface shading.
  unlitTextured,
  ktx2Basis,
  gltfCompression,
  quantizedVertices,
  zmshBinary,
  pbrMetalRoughGrid,
  pbrIbl,
  pbrEnvRoughMetal,
  openPBRMetal,
  openPBRMetalEdge,
  openPBRDielectric,
  openPBRDiffuse,
  openPBREnv,
  openPBRRectLight,
  openPBRFurnace,
  openPBRCoat,
  openPBRCoatColor,
  openPBRCoatRoughness,
  openPBRCoatNormal,
  openPBRCoatRectLight,
  openPBRCoatFurnace,
  openPBRCoatSSR,
  openPBRFuzz,
  openPBRFuzzLayers,
  openPBRFuzzNormal,
  openPBRFuzzRectLight,
  openPBRFuzzFurnace,
  openPBRAnisotropy,
  openPBRAnisotropyEnv,
  openPBRAnisotropyTexture,
  openPBRThinFilm,
  openPBRThinFilmLight,
  openPBRThinFilmLayers,
  openPBRThinFilmFurnace,
  openPBRTransmission,
  openPBRTransmissionDistance,
  openPBRTransmissionColor,
  openPBRTransmissionLayers,
  openPBRTransmissionFog,
  openPBRTransmissionFurnace,
  openPBRDispersion,
  openPBRScatter,
  openPBRScatterLights,
  openPBRScatterShadow,
  openPBRScatterFurnace,
  openPBRThinWalled,
  openPBRBubble,
  openPBRTransmissionLights,
  openPBRTransmissionShadow,
  openPBRTransmissionShadowModes,
  openPBRTransmissionShadowSunPCSS,
  openPBRTransmissionSpecularAA,
  openPBRTransmissionSSR,
  openPBRTransmissionTAA,
  pbrClearcoat,
  pbrAnisotropy,
  pbrBlueprintNormal,
  pbrSheen,
  pbrIridescence,
  pbrTransmission,
  pbrTransmissionAmbient,
  pbrTransmissionSpecularAA,
  skyAtmosphere,
  // Shadows: one scene per filter.
  shadowHard,
  shadowPcf,
  shadowPcss,
  shadowVsm,
  shadowEsm,
  shadowEsmGround,
  shadowEsmGroundPoint,
  shadowEsmCorner,
  shadowVsmCorner,
  shadowCsm,
  shadowCsmTransition,
  shadowDefaults,
  shadowNormalOffset,
  // Lighting paths.
  clusterManyLights,
  clusterManyLightsOrtho,
  spotShadow,
  rectLightDiffuse,
  rectLightGlossy,
  rectLightPhysical,
  rectLightShadow,
  rectLightMaterials,
  rectLightBlueprint,
  rectLightPcssSmall,
  rectLightPcssLarge,
  rectLightPcssWall,
  rectLightAutoRange,
  rectLightShadowDom,
  pointLightShadowDom,
  // Water: the medium, and the caustics it focuses onto what is under it.
  waterCausticsOff,
  waterCausticsOn,
  waterCausticsDeepBed,
  waterCausticsMoving,
  waterCausticsTwoPools,
  waterCausticsCrest,
  waterCausticsRangeBorder,
  waterSurfaceGrazing,
  waterInfiniteHorizon,
  waterInfiniteHorizonRaised,
  waterHorizonReflect,
  waterInfiniteHorizonControl,
  waterRefractionCheap,
  waterSubsurfaceBacklit,
  waterFoamStorm,
  waterFoamGerstner,
  // Transparency: one scene per OIT implementation.
  oitWeighted,
  oitABuffer,
  oitDualDepth,
  // Post-processing.
  postToneMapBloom,
  postFxaa,
  postMotionBlurObject,
  postMotionBlurRotation,
  postMotionBlurCamera,
  postMotionBlurTrailing,
  postMotionBlurLong,
  taaMultiframe,
  // Digital-human materials.
  sss,
  skinDiffusionJade,
  skinShadow,
  // Light-space thickness. Computed rather than compared - see the scene file.
  transmissionThicknessLadder,
  transmissionThicknessScale,
  transmissionThicknessSlant,
  transmissionThicknessSphere,
  transmissionThicknessSphereFine,
  transmissionThicknessLadderPoint,
  transmissionThicknessLadderRect,
  transmissionRectBacklit,
  hair,
  // Strand hair: the curve import paths, from container bytes to ribbons.
  hairStrandsHelix,
  // Same helix, same framing, read out of a HAIR file instead - compare the two.
  hairFileHelix,
  hairStrandsFan,
  hairStrandsWidth,
  hairStrandsGpuHelix,
  hairNodeTransform,
  hairSimulation,
  hairSimulationMotion,
  hairSimulationJitter,
  hairSimulationMotionVectors,
  hairSimulationMotionRest,
  hairSimulationMotionBlended,
  hairShadowReceive,
  hairShadowDomDeep,
  // Hair self-shadowing: the deep opacity map and its depth-based control.
  hairShadowPcf,
  hairShadowDom,
  // Multiple scattering: the same groom with the term off and on.
  hairScatterOff,
  hairScatterOn,
  // The Marschner fibre model, on a card and on strands. Both are back-lit,
  // which is the configuration the double lobe cannot render.
  hairMarschner,
  hairMarschnerStrands,
  eyeFrontal,
  eyeAngled,
  eyePupilDilated,
  eyeSocketOcclusion,
  skinInstancedCpu,
  skinAnimationBank,
  skinGpuAnimation,
  batchInstanceCulling,
  batchInstanceCullingOff,
  skinBatchInstanceCulling,
  skinBatchInstanceCullingOff,
  batchInstanceCullingGrowing,
  batchInstanceCullingGrowingOff,
  // Physics.
  physicsDrop,
  physicsMeshGround,
  physicsJoints,
  physicsVehicle,
  // Local fog volumes.
  localFogClearAnalytic,
  localFogClearVolumetric,
  localFogClearInside,
  localFogClearPartial,
  // Text in the scene.
  text3d,
  // User interface.
  uiShapes,
  uiText,
  uiControls,
  uiAtlas,
  uiTheme,
  uiNodes,
  uiTouch
];

export function findScene(name: string): VisualScene | undefined {
  return [SCENES, LOCAL_FOG_CHECKS, CLOUD_SHAPING_SCENES].flat().find((s) => s.name === name);
}

/** Candidate cloud scenes remain opt-in until their image baselines are reviewed. */
export function diagnosticScenes(group: string | null): VisualScene[] {
  return group === 'clouds' ? CLOUD_SHAPING_SCENES : SCENES;
}
