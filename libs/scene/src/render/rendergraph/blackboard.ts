import type { Nullable } from '@zephyr3d/base';
import type { RGHandle, RGTextureHandle, RGTokenHandle } from './types';

/** Typed key used to publish a frame resource. @public */
export type FrameResourceKey<THandle extends RGHandle = RGHandle> = string & {
  readonly __frameResourceHandle: THandle;
};

type FrameResourceMap = {
  readonly SceneColor: FrameResourceKey<RGTextureHandle>;
  readonly SceneColorCopy: FrameResourceKey<RGTextureHandle>;
  readonly SceneColorNoFog: FrameResourceKey<RGTextureHandle>;
  readonly LinearDepth: FrameResourceKey<RGTextureHandle>;
  readonly SceneDepthAttachment: FrameResourceKey<RGTextureHandle>;
  readonly MotionVector: FrameResourceKey<RGTextureHandle>;
  readonly HiZ: FrameResourceKey<RGTextureHandle>;
  readonly SceneRoughness: FrameResourceKey<RGTextureHandle>;
  readonly SceneNormal: FrameResourceKey<RGTextureHandle>;
  readonly SSSProfile: FrameResourceKey<RGTextureHandle>;
  readonly SSSParam: FrameResourceKey<RGTextureHandle>;
  readonly SSSDiffuse: FrameResourceKey<RGTextureHandle>;
  readonly SSSTransmission: FrameResourceKey<RGTextureHandle>;
  readonly PostSSS: FrameResourceKey<RGTextureHandle>;
  readonly SSSProfileId: FrameResourceKey<RGTextureHandle>;
  readonly ShadowMask: FrameResourceKey<RGTextureHandle>;
  readonly ScreenAO: FrameResourceKey<RGTextureHandle>;
  readonly ScreenGI: FrameResourceKey<RGTokenHandle>;
  readonly VolumetricFog: FrameResourceKey<RGTokenHandle>;
  readonly LocalFogVolumes: FrameResourceKey<RGTokenHandle>;
  readonly TransmissionThickness: FrameResourceKey<RGTextureHandle>;
  readonly WaterCaustics: FrameResourceKey<RGTextureHandle>;
  readonly VirtualTexture: FrameResourceKey<RGTokenHandle>;
  readonly PresentedColor: FrameResourceKey<RGTextureHandle>;
};

/** Well-known frame resource names shared through {@link RGBlackboard}. @public */
export const FrameResources = {
  SceneColor: 'sceneColor',
  SceneColorCopy: 'sceneColorCopy',
  /**
   * Opaque scene color with sky but before height fog is composited.
   *
   * Screen-space passes read this as the outgoing radiance of a traced hit. Fog
   * along the camera-to-hit ray is unrelated to the shading-point-to-hit path
   * those passes integrate, and sampling it would both tint hits with the fog
   * color and feed back into the next frame. Only published when fog is present
   * and a consumer needs it.
   */
  SceneColorNoFog: 'sceneColorNoFog',
  LinearDepth: 'linearDepth',
  SceneDepthAttachment: 'sceneDepthAttachment',
  MotionVector: 'motionVector',
  HiZ: 'hiZ',
  SceneRoughness: 'sceneRoughness',
  SceneNormal: 'sceneNormal',
  SSSProfile: 'sssProfile',
  SSSParam: 'sssParam',
  SSSDiffuse: 'sssDiffuse',
  SSSTransmission: 'sssTransmission',
  PostSSS: 'postSSS',
  /**
   * Per-pixel skin profile id from the depth prepass.
   *
   * @remarks
   * Produced early on purpose: the transmission thickness pass consumes it and
   * runs before the light pass, so an id written during shading would be out of
   * reach.
   */
  SSSProfileId: 'sssProfileId',
  ShadowMask: 'shadowMask',
  /**
   * Screen-space ambient occlusion of the opaque scene (GTAO), computed ahead of the light pass
   * which darkens the indirect light with it.
   */
  ScreenAO: 'screenAO',
  /**
   * Ordering token: the probe volume has been resolved per pixel of the opaque scene (see
   * SceneGI.screenResolve) into DrawContext.screenGI. Passes shading the opaque queue read it.
   */
  ScreenGI: 'screenGI',
  /**
   * Ordering token: the volumetric fog of the view has been rendered into DrawContext.volumetricFog.
   * Passes compositing the fog read it.
   */
  VolumetricFog: 'volumetricFog',
  /**
   * Ordering token: the local fog volumes of the view have been culled for each tile of the screen
   * into DrawContext.localFogVolumes. Passes compositing the fog read it.
   */
  LocalFogVolumes: 'localFogVolumes',
  /** Screen-space light-space thickness for subsurface transmission. */
  TransmissionThickness: 'transmissionThickness',
  /** Light-space caustic map projected onto whatever sits under the water. */
  WaterCaustics: 'waterCaustics',
  /**
   * Ordering token: the scene's virtual textures have been updated and filled for this camera.
   * Passes that sample them read this token.
   */
  VirtualTexture: 'virtualTexture',
  /** Final presented color. The last registration becomes the graph sink. */
  PresentedColor: 'presentedColor'
} as unknown as FrameResourceMap;

/** Per-frame registry of named render graph resources. @public */
export class RGBlackboard {
  /** @internal */
  private _handles: Map<string, RGHandle> = new Map();
  /** Register or replace a resource handle. */
  set<THandle extends RGHandle>(name: FrameResourceKey<THandle>, handle: THandle): void {
    this._handles.set(name, handle);
  }
  /** Return a resource handle, or null when absent. */
  get<THandle extends RGHandle = RGHandle>(name: FrameResourceKey<THandle>): Nullable<THandle> {
    return (this._handles.get(name) as THandle | undefined) ?? null;
  }
  /** Check whether a resource is registered. */
  has(name: FrameResourceKey): boolean {
    return this._handles.has(name);
  }
  /** Return a required resource handle. */
  expect<THandle extends RGHandle = RGHandle>(name: FrameResourceKey<THandle>): THandle {
    const handle = this._handles.get(name);
    if (!handle) {
      throw new Error(`RGBlackboard: required frame resource "${name}" was not registered`);
    }
    return handle as THandle;
  }
  /** Remove all registered handles. */
  clear(): void {
    this._handles.clear();
  }
}
