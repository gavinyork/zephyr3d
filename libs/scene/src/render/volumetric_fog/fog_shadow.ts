import type { Nullable } from '@zephyr3d/base';
import { Vector3, Vector4 } from '@zephyr3d/base';
import type { BindGroup, PBGlobalScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import type { DirectionalLight } from '../../scene/light';
import type { ShadowMapParams } from '../../shadow/shadowmapper';
import type { DrawContext } from '../drawable';
import { ShaderHelper } from '../../material/shader/helper';

/**
 * Global name of the shadow map, which the shadow helpers read by name; must match the one
 * `ShaderHelper.getShadowMap` reads.
 */
const SHADOW_MAP_UNIFORM = 'Z_UniformShadowMap';

/**
 * Part of the light scattering program's identity the shadow lookup brings: the shadow technique's
 * shader hash, and the map format, which the comparison depends on.
 * @internal
 */
export function getFogShadowKey(params: ShadowMapParams) {
  return `${params.shaderHash}|${params.shadowMap!.format}`;
}

/**
 * Declares what the shadow helpers read by name: the camera and light structs of the material light
 * pass, and the shadow map.
 * @internal
 */
export function declareFogShadow(scope: PBGlobalScope, params: ShadowMapParams) {
  const pb = scope.$builder;
  const cameraStruct = pb.defineStruct([
    pb.vec4('position'),
    pb.vec4('params'),
    pb.float('shadowDebugCascades'),
    pb.int('framestamp')
  ]);
  const lightStruct = pb.defineStruct([
    pb.vec3('sunDir'),
    pb.int('shadowCascades'),
    pb.vec4('positionAndRange'),
    pb.vec4('directionAndCutoff'),
    pb.vec4('diffuseAndIntensity'),
    pb.vec4('extraParams'),
    pb.vec4('cascadeDistances'),
    pb.vec4('depthBiasValues'),
    pb.vec4('shadowCameraParams'),
    pb.vec4('depthBiasScales'),
    pb.vec4('normalBiasScales'),
    pb.vec4('cascadeTransitions'),
    pb.vec4('implParams'),
    pb.vec4[16]('shadowMatrices'),
    pb.float('shadowStrength'),
    pb.float('envLightStrength'),
    pb.float('envLightSpecularStrength')
  ]);
  scope.camera = cameraStruct().uniform(0);
  scope.light = lightStruct().uniform(0);
  const shadowMap = params.shadowMap!;
  const shadowTex = shadowMap.isTexture2D()
    ? shadowMap.isDepth()
      ? pb.tex2DShadow()
      : pb.tex2D()
    : shadowMap.isDepth()
      ? pb.tex2DArrayShadow()
      : pb.tex2DArray();
  if (
    !shadowMap.isDepth() &&
    !pb.getDevice().getDeviceCaps().textureCaps.getTextureFormatInfo(shadowMap.format).filterable
  ) {
    shadowTex.sampleType('unfilterable-float');
  }
  scope[SHADOW_MAP_UNIFORM] = shadowTex.uniform(0);
}

/**
 * How much of the light reaches a point of the fog at view depth `viewDepth`, 1 past the last
 * cascade: one lookup in the cascade the depth falls in, see `ShadowImpl.computeShadowInMedium`.
 * @internal
 */
export function fogShadow(
  scope: PBInsideFunctionScope,
  params: ShadowMapParams,
  worldPos: PBShaderExp,
  viewDepth: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_fogShadow';
  const cascaded = params.numShadowCascades > 1;
  pb.func(funcName, [pb.vec3('worldPos'), pb.float('viewDepth')], function () {
    if (cascaded) {
      this.$l.cascadeFlags = pb.vec4(
        pb.float(pb.greaterThan(this.light.shadowCascades, 0)),
        pb.float(pb.greaterThan(this.light.shadowCascades, 1)),
        pb.float(pb.greaterThan(this.light.shadowCascades, 2)),
        pb.float(pb.greaterThan(this.light.shadowCascades, 3))
      );
      this.$l.split = pb.int(
        pb.dot(
          pb.vec4(pb.greaterThan(pb.vec4(this.viewDepth), this.light.cascadeDistances)),
          this.cascadeFlags
        )
      );
      this.$if(pb.greaterThanEqual(this.split, this.light.shadowCascades), function () {
        this.$return(pb.float(1));
      });
      this.$l.shadowVertex = ShaderHelper.calculateShadowSpaceVertex(
        this,
        pb.vec4(this.worldPos, 1),
        this.split
      );
      this.$l.shadow = params.impl!.computeShadowInMedium(params, this, this.shadowVertex, this.split);
    } else {
      // The shadow distance: the split distance is not kept for a single cascade
      this.$if(pb.greaterThan(this.viewDepth, this.light.shadowCameraParams.w), function () {
        this.$return(pb.float(1));
      });
      this.$l.shadowVertex = ShaderHelper.calculateShadowSpaceVertex(this, pb.vec4(this.worldPos, 1));
      this.$l.shadow = params.impl!.computeShadowInMedium(params, this, this.shadowVertex, null);
    }
    this.$return(pb.mix(1, pb.clamp(this.shadow, 0, 1), this.light.shadowStrength));
  });
  return pb.getGlobalScope()[funcName](worldPos, viewDepth) as PBShaderExp;
}

/**
 * Uploads what {@link declareFogShadow} declared.
 * @internal
 */
export class FogShadowUniforms {
  private readonly _cameraPosition = new Vector4();
  private readonly _cameraParams = new Vector4();
  private readonly _implParams = new Vector4();
  private readonly _sunDir = new Vector3();
  private _shadowMatrices: Nullable<Float32Array<ArrayBuffer>> = null;
  set(bindGroup: BindGroup, ctx: DrawContext, light: DirectionalLight, params: ShadowMapParams) {
    const camera = ctx.camera;
    const eye = camera.getWorldPosition();
    this._cameraPosition.setXYZW(eye.x, eye.y, eye.z, 0);
    this._cameraParams.setXYZW(camera.getNearPlane(), camera.getFarPlane(), 1, 1);
    bindGroup.setValue('camera', {
      position: this._cameraPosition,
      params: this._cameraParams,
      shadowDebugCascades: 0,
      framestamp: ctx.device.frameInfo.frameCounter
    });
    params.impl!.getParams(this._implParams);
    const matrices = params.shadowMatrices;
    if (!this._shadowMatrices || this._shadowMatrices.length !== matrices.length) {
      this._shadowMatrices = new Float32Array(matrices.length);
    }
    this._shadowMatrices.set(matrices);
    const dir = light.directionAndCutoff;
    this._sunDir.setXYZ(-dir.x, -dir.y, -dir.z);
    bindGroup.setValue('light', {
      sunDir: this._sunDir,
      shadowCascades: params.numShadowCascades,
      positionAndRange: light.positionAndRange,
      directionAndCutoff: light.directionAndCutoff,
      diffuseAndIntensity: ShaderHelper.getPreExposedColorIntensity(light, ctx),
      extraParams: light.extraParams,
      cascadeDistances: params.cascadeDistances,
      depthBiasValues: params.depthBiasValues[0],
      shadowCameraParams: params.cameraParams,
      depthBiasScales: params.depthBiasScales,
      normalBiasScales: params.normalBiasScales,
      cascadeTransitions: params.cascadeTransitions,
      implParams: this._implParams,
      shadowMatrices: this._shadowMatrices,
      shadowStrength: light.shadow.shadowStrength,
      envLightStrength: ShaderHelper.getEnvLightLuminance(ctx),
      envLightSpecularStrength: ctx.env?.light.specularStrength ?? 1
    });
    bindGroup.setTexture(SHADOW_MAP_UNIFORM, params.shadowMap!, params.shadowMapSampler!);
  }
}
