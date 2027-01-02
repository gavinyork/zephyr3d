/** Render graph history resource names. @public */
export const RGHistoryResources = {
  TAA_COLOR: 'taaColor',
  TAA_MOTION_VECTOR: 'taaMotionVector',
  /** Scene behind glass, temporally anti-aliased on its own: the scene color copy of the last frame. */
  SCENE_COLOR_COPY: 'sceneColorCopy',
  SSR_REFLECT: 'ssrReflect',
  SSR_MOTION_VECTOR: 'ssrMotionVector',
  /**
   * Fog-free scene color with the frame's reflections composited, mip-mapped: the
   * radiance SSR rays read where they land on the next frame.
   */
  SSR_SCENE_COLOR: 'ssrSceneColor',
  /** Luminance moments and history length of the SSR temporal accumulation. */
  SSR_MOMENTS: 'ssrMoments',
  /** Opaque linear-HDR scene color sampled by SSGI rays on the next frame. */
  SSGI_SCENE_COLOR: 'ssgiSceneColor',
  /** Denoised diffuse irradiance reprojected into the next frame's lighting pass. */
  SSGI_IRRADIANCE: 'ssgiIrradiance',
  /** Depth/normal surface data used to validate SSGI reprojection. */
  SSGI_SURFACE: 'ssgiSurface',
  /** First and second luminance moments used by the SSGI temporal filter. */
  SSGI_MOMENTS: 'ssgiMoments',
  /** Temporally accumulated screen space ambient occlusion traced alongside SSGI. */
  SSGI_AO: 'ssgiAO',
  /** Temporally accumulated GTAO visibility and the linear depth it belongs to. */
  GTAO: 'gtao',
  /**
   * Previous frame's resolved water caustic map.
   *
   * Reprojected in light space rather than screen space: the map is an
   * orthographic slice perpendicular to the sun, so it needs no motion vectors
   * and survives the camera turning on the spot.
   */
  WATER_CAUSTICS: 'waterCaustics'
} as const;
