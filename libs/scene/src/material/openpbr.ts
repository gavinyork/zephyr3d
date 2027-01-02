import { MeshMaterial, applyMaterialMixins } from './meshmaterial';
import { mixinVertexColor } from './mixins/vertexcolor';
import type { PBFunctionScope } from '@zephyr3d/device';
import { mixinOpenPBR } from './mixins/lightmodel/openpbr';
import { ShaderHelper } from './shader/helper';
import {
  MaterialVaryingFlags,
  RENDER_PASS_TYPE_CAPTURE,
  RENDER_PASS_TYPE_LIGHT,
  RENDER_PASS_TYPE_VOXELIZE
} from '../values';
import type { Clonable } from '@zephyr3d/base';

/**
 * Material following the OpenPBR Surface specification, whose parameters have the names and the
 * meaning they have in the specification. The base colour is {@link OpenPBRMaterial.albedoColor}.
 *
 * Compared to {@link PBRMetallicRoughnessMaterial}, rough metals keep their brightness and get a
 * richer colour under lights, metals can have a coloured edge, and the diffuse reflection can be
 * as flat as that of clay or plaster. Highlights can be drawn out as on brushed metal, and a thin
 * film can give the surface the colours of soap bubbles, oil or tempered steel. The coat deepens the
 * colour of what it covers like varnish does, can be coloured itself, and reflects the objects around
 * it in screen space reflections. The fuzz on top is that of velvet and other cloth, or a layer of
 * dust.
 *
 * With a {@link OpenPBRMaterial.transmissionWeight} the surface is that of glass or a liquid: the
 * opaque scene behind it shows through, displaced by the refraction, blurred by the roughness the
 * more the further away it is, and coloured by the way through the body. This takes no blending:
 * {@link MeshMaterial.blendMode} stays at 'none'. Other such surfaces behind it do not show. With
 * {@link OpenPBRMaterial.geometryThinWalled} it is a sheet instead, such as a window pane or a soap
 * bubble, which is seen from both sides and displaces nothing. Lights shine through such surfaces,
 * and the shadow they cast is a shade of grey that is as light as the glass. Where most of the light
 * passes, a mesh is not in the way of the global illumination either, see {@link Mesh.sdfMode}.
 *
 * {@link OpenPBRMaterial.transmissionScatter} makes the inside of the body cloudy, from mist and ice to
 * milk and opal glass, which glow when they are lit from behind. It is made for round bodies. With
 * {@link OpenPBRMaterial.transmissionDispersionScale}, sharp edges behind the body get the coloured
 * fringes that are seen through a prism.
 *
 * @public
 */
export class OpenPBRMaterial
  extends applyMaterialMixins(MeshMaterial, mixinOpenPBR, mixinVertexColor)
  implements Clonable<OpenPBRMaterial>
{
  /** @internal */
  private static readonly FEATURE_VERTEX_NORMAL = this.defineFeature();
  /** @internal */
  private static readonly FEATURE_VERTEX_TANGENT = this.defineFeature();
  /**
   * Creates an instance of OpenPBRMaterial class
   */
  constructor() {
    super();
    this.useFeature(OpenPBRMaterial.FEATURE_VERTEX_NORMAL, true);
  }
  clone() {
    const other = new OpenPBRMaterial();
    other.copyFrom(this);
    return other;
  }
  supportsSurfaceCapture() {
    return true;
  }
  supportsVoxelization() {
    return true;
  }
  copyFrom(other: this) {
    super.copyFrom(other);
    this.vertexNormal = other.vertexNormal;
    this.vertexTangent = other.vertexTangent;
  }
  /** true if vertex normal attribute presents */
  get vertexNormal() {
    return this.featureUsed<boolean>(OpenPBRMaterial.FEATURE_VERTEX_NORMAL);
  }
  set vertexNormal(val) {
    this.useFeature(OpenPBRMaterial.FEATURE_VERTEX_NORMAL, !!val);
  }
  /** true if vertex tangent attribute presents */
  get vertexTangent() {
    return this.featureUsed<boolean>(OpenPBRMaterial.FEATURE_VERTEX_TANGENT);
  }
  set vertexTangent(val) {
    this.useFeature(OpenPBRMaterial.FEATURE_VERTEX_TANGENT, !!val);
  }
  vertexShader(scope: PBFunctionScope) {
    super.vertexShader(scope);
    const pb = scope.$builder;
    scope.$l.oPos = ShaderHelper.resolveVertexPosition(scope);
    scope.$outputs.worldPos = pb.mul(ShaderHelper.getWorldMatrix(scope), pb.vec4(scope.oPos, 1)).xyz;
    ShaderHelper.setClipSpacePosition(
      scope,
      pb.mul(ShaderHelper.getViewProjectionMatrix(scope), pb.vec4(scope.$outputs.worldPos, 1))
    );
    if (this.vertexNormal) {
      scope.$l.oNorm = ShaderHelper.resolveVertexNormal(scope);
      scope.$outputs.wNorm = pb.mul(ShaderHelper.getNormalMatrix(scope), pb.vec4(scope.oNorm, 0)).xyz;
      if (this.vertexTangent) {
        scope.$l.oTangent = ShaderHelper.resolveVertexTangent(scope);
        scope.$outputs.wTangent = pb.mul(
          ShaderHelper.getNormalMatrix(scope),
          pb.vec4(scope.oTangent.xyz, 0)
        ).xyz;
        scope.$outputs.wBinormal = pb.mul(
          pb.cross(scope.$outputs.wNorm, scope.$outputs.wTangent),
          scope.oTangent.w
        );
      }
    }
  }
  fragmentShader(scope: PBFunctionScope) {
    super.fragmentShader(scope);
    const pb = scope.$builder;
    if (!this.needFragmentColorInput()) {
      this.outputFragmentColor(scope, scope.$inputs.worldPos, null);
      return;
    }
    scope.$l.albedo = this.calculateAlbedoColor(scope);
    if (this.vertexColor) {
      scope.albedo = pb.mul(scope.albedo, this.getVertexColor(scope));
    }
    const passType = this.drawContext.renderPass!.type;
    if (passType !== RENDER_PASS_TYPE_LIGHT && passType !== RENDER_PASS_TYPE_CAPTURE) {
      if (passType === RENDER_PASS_TYPE_VOXELIZE) {
        scope.albedo = this.calculateCaptureColor(scope, scope.albedo);
      }
      this.outputFragmentColor(scope, scope.$inputs.worldPos, scope.albedo);
      return;
    }
    scope.$l.normalInfo = this.calculateNormalAndTBN(
      scope,
      scope.$inputs.worldPos,
      scope.$inputs.wNorm,
      scope.$inputs.wTangent,
      scope.$inputs.wBinormal
    );
    if (passType === RENDER_PASS_TYPE_CAPTURE) {
      this.captureSurface(
        scope,
        scope.$inputs.worldPos,
        scope.normalInfo.normal,
        scope.albedo,
        scope.normalInfo.TBN
      );
      return;
    }
    scope.$l.viewVec = this.calculateViewVector(scope, scope.$inputs.worldPos);
    const storesSurface = !!(
      this.drawContext.materialFlags &
      (MaterialVaryingFlags.SCENE_STORE_ROUGHNESS | MaterialVaryingFlags.SCENE_STORE_NORMAL)
    );
    if (storesSurface) {
      scope.$l.outRoughness = pb.vec4();
      // Of the reflection, which comes from the coat where there is one
      scope.$l.outNormal = pb.vec3();
    }
    scope.$l.litColor = this.PBRLight(
      scope,
      scope.$inputs.worldPos,
      scope.normalInfo.normal,
      scope.viewVec,
      scope.albedo,
      scope.normalInfo.TBN,
      storesSurface ? scope.outRoughness : undefined,
      storesSurface ? scope.outNormal : undefined
    );
    this.outputFragmentColor(
      scope,
      scope.$inputs.worldPos,
      pb.vec4(scope.litColor, scope.albedo.a),
      storesSurface ? scope.outRoughness : undefined,
      storesSurface ? pb.vec4(pb.add(pb.mul(scope.outNormal, 0.5), pb.vec3(0.5)), 1) : undefined
    );
  }
}
