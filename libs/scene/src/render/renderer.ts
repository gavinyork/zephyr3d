import { CopyBlitter } from '../blitter';
import type { DrawContext } from './drawable';
import type { Scene } from '../scene';
import type { Camera } from '../camera';
import { GlobalBindGroupAllocator } from './globalbindgroup_allocator';
import { fetchSampler } from '../utility/misc';
import { getDevice } from '../app/api';
import { executeForwardPlusGraph } from './rendergraph/forward_plus_builder';

/**
 * Forward render scheme
 * @internal
 */
export class SceneRenderer {
  /**
   * Renders a scene by given camera
   * @param scene - The scene to render
   * @param camera - The camera that will be used to render the scene
   */
  static renderScene(scene: Scene, camera: Camera): void {
    const device = getDevice();
    const halfFloatColorBuffer = device.getDeviceCaps().textureCaps.supportHalfFloatColorBuffer;
    const colorFormat = camera.HDR && halfFloatColorBuffer ? 'rgba16f' : 'rgba8unorm';
    const depthFormat = device.getDeviceCaps().framebufferCaps.supportDepth32floatStencil8
      ? 'd32fs8'
      : 'd24s8';
    const globalBindGroupAllocator = GlobalBindGroupAllocator.get();
    scene.frameUpdate();
    scene.frameUpdatePerCamera(camera);
    if (camera && !device.isContextLost()) {
      const renderX = camera.viewport ? device.screenXToDevice(camera.viewport[0]) : 0;
      const renderY = camera.viewport ? device.screenYToDevice(camera.viewport[1]) : 0;
      const outputWidth = camera.viewport
        ? device.screenXToDevice(camera.viewport[2])
        : device.getDrawingBufferWidth();
      const outputHeight = camera.viewport
        ? device.screenYToDevice(camera.viewport[3])
        : device.getDrawingBufferHeight();
      // The scene renders at a fraction of the output; TAA, or the final blit without it, scales
      // the result up
      const scale = camera.resolutionScale;
      const renderWidth = scale < 1 ? Math.max(1, Math.round(outputWidth * scale)) : outputWidth;
      const renderHeight = scale < 1 ? Math.max(1, Math.round(outputHeight * scale)) : outputHeight;
      const scaled = renderWidth !== outputWidth || renderHeight !== outputHeight;
      const defaultViewport = !camera.TAA && !camera.viewport && !camera.scissor && !scaled;
      if (outputWidth > 0 && outputHeight > 0) {
        const tmpFramebuffer = defaultViewport
          ? null
          : device.pool.fetchTemporalFramebuffer(false, outputWidth, outputHeight, colorFormat, depthFormat);
        const originFramebuffer = device.getFramebuffer();
        if (tmpFramebuffer) {
          device.pushDeviceStates();
          device.setFramebuffer(tmpFramebuffer);
        }
        device.clearFrameBuffer(camera.clearColor, camera.clearDepth, camera.clearStencil);
        const SSR = camera.SSR && scene.env.light.envLight && scene.env.light.envLight.hasRadiance();
        const SSGI =
          camera.SSGI &&
          camera.HDR &&
          camera.ssgiIntensity > 0 &&
          scene.env.light.type === 'ibl' &&
          !!scene.env.light.envLight?.hasRadiance() &&
          !!scene.env.light.envLight?.hasIrradiance();
        const SSS = camera.SSS;
        const ctx: DrawContext = {
          device,
          scene,
          renderWidth,
          renderHeight,
          outputWidth,
          outputHeight,
          oit: null,
          motionVectors: camera.TAA || camera.motionBlur || (SSR && camera.ssrTemporal),
          // Resolved by deriveForwardPlusOptions, which knows whether the queue
          // actually holds skin materials.
          sssProfileId: false,
          SSSProfileIdTexture: null,
          HiZ: camera.HiZ,
          HiZTexture: null,
          screenSpaceShadowMask: camera.screenSpaceShadowMask,
          // Set by the WaterCaustics module once it has produced a map.
          waterCaustics: false,
          // Resolved by executeForwardPlusGraph before the graph is built.
          underwater: null,
          globalBindGroupAllocator,
          camera,
          compositor: camera.compositor,
          queue: 0,
          lightBlending: false,
          renderPass: null,
          renderPassHash: null,
          shaderVariantHash: null,
          flip: false,
          depthFormat,
          colorFormat,
          drawEnvLight: false,
          env: null,
          sunLight: null,
          primaryDirectionalLight: null,
          primaryTransmissionLight: null,
          materialFlags: 0,
          SSR,
          SSGI,
          SSGIIrradianceHistoryTexture: null,
          SSGISurfaceHistoryTexture: null,
          SSS,
          // Surface roughness/normal MRT textures are render graph resources
          // created by the LightPass; resolved into these fields at execution.
          SceneRoughnessTexture: null,
          SceneNormalTexture: null,
          SSSProfileTexture: null,
          SSSParamTexture: null,
          SSSDiffuseTexture: null,
          SSSTransmissionTexture: null,
          SSSMaskTexture: null,
          postSSS: false,
          ssrSDFBoxBuffer: null,
          ssrSDFBoxCount: 0,
          finalFramebuffer: device.getFramebuffer(),
          intermediateFramebuffer: null
        };
        this._renderScene(ctx);
        if (tmpFramebuffer) {
          device.popDeviceStates();
          const oversizedViewport =
            renderX < 0 ||
            renderY < 0 ||
            renderX + outputWidth > device.getDrawingBufferWidth() ||
            renderY + outputHeight > device.getDrawingBufferHeight();
          const blitter = new CopyBlitter();
          if (oversizedViewport) {
            blitter.destRect = [renderX, renderY, outputWidth, outputHeight];
          } else {
            blitter.viewport = camera.viewport ? camera.viewport.slice() : null;
          }
          blitter.scissor = camera.scissor ? camera.scissor.slice() : null;
          blitter.srgbOut = !originFramebuffer;
          blitter.blit(
            tmpFramebuffer.getColorAttachments()[0],
            originFramebuffer ?? null,
            fetchSampler('clamp_nearest_nomip')
          );
          device.pool.releaseFrameBuffer(tmpFramebuffer);
        }
      } else {
        camera.getPickResultResolveFunc()?.(null);
        camera.getVisibilityResolveFunc()?.(null);
        return;
      }
    }
    GlobalBindGroupAllocator.release(globalBindGroupAllocator);
  }

  /** @internal */
  protected static _renderScene(ctx: DrawContext): void {
    executeForwardPlusGraph(ctx);
  }
}
