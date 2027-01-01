import type { Texture2D } from '@zephyr3d/device';
import { getDevice } from '../../app/api';

const ggxLut: Map<number, Texture2D> = new Map();

/** Cosine at which the F82-tint Fresnel takes its tint, 82 degrees (Kutz et al. 2021) */
const F82_COS = 1 / 7;

/**
 * Directional albedo of the GGX lobe, by the cosine of the view (u) and the perceptual roughness (v).
 *
 * The albedo of a lobe with a given Fresnel is linear in these:
 *
 * - r: scale of F0
 * - g: scale of F90, so r + g is the albedo of a lobe that reflects everything
 * - b: scale of what F82-tint takes off at grazing angles. The factor is
 *   (1 - tint) times Schlick's Fresnel at 82 degrees.
 *
 * @internal
 */
export function getGGXLUT(size: number): Texture2D {
  let lut = ggxLut.get(size);
  if (!lut) {
    lut = createGGXLUT(size);
    ggxLut.set(size, lut);
  }
  return lut;
}
function createGGXLUT(size: number) {
  const device = getDevice();
  const program = device.buildRenderProgram({
    vertex(pb) {
      this.$inputs.pos = pb.vec2().attrib('position');
      this.$outputs.uv = pb.vec2();
      pb.main(function () {
        this.$builtins.position = pb.vec4(this.$inputs.pos, 0, 1);
        this.$outputs.uv = pb.add(pb.mul(this.$inputs.pos.xy, 0.5), pb.vec2(0.5));
        if (device.type === 'webgpu') {
          this.$builtins.position.y = pb.neg(this.$builtins.position.y);
        }
      });
    },
    fragment(pb) {
      this.$outputs.color = pb.vec4();
      const SAMPLE_COUNT = 1024;
      pb.func('radicalInverse_VdC', [pb.uint('bits')], function () {
        this.$l.n = this.bits;
        this.n = pb.compOr(pb.sal(this.n, 16), pb.sar(this.n, 16));
        this.n = pb.compOr(
          pb.sal(pb.compAnd(this.n, 0x55555555), 1),
          pb.sar(pb.compAnd(this.n, 0xaaaaaaaa), 1)
        );
        this.n = pb.compOr(
          pb.sal(pb.compAnd(this.n, 0x33333333), 2),
          pb.sar(pb.compAnd(this.n, 0xcccccccc), 2)
        );
        this.n = pb.compOr(
          pb.sal(pb.compAnd(this.n, 0x0f0f0f0f), 4),
          pb.sar(pb.compAnd(this.n, 0xf0f0f0f0), 4)
        );
        this.n = pb.compOr(
          pb.sal(pb.compAnd(this.n, 0x00ff00ff), 8),
          pb.sar(pb.compAnd(this.n, 0xff00ff00), 8)
        );
        this.$return(pb.mul(pb.float(this.n), 2.3283064365386963e-10));
      });
      pb.func('hammersley2d', [pb.int('i'), pb.int('N')], function () {
        this.$return(
          pb.vec2(pb.div(pb.float(this.i), pb.float(this.N)), this.radicalInverse_VdC(pb.uint(this.i)))
        );
      });
      pb.func('generateTBN', [pb.vec3('normal')], function () {
        this.$l.bitangent = pb.vec3(0, 1, 0);
        this.$l.NoU = this.normal.y;
        this.$l.epsl = 0.0000001;
        this.$if(pb.lessThanEqual(pb.sub(1, pb.abs(this.normal.y)), this.epsl), function () {
          this.bitangent = this.$choice(
            pb.greaterThan(this.normal.y, 0),
            pb.vec3(0, 0, 1),
            pb.vec3(0, 0, -1)
          );
        });
        this.$l.tangent = pb.normalize(pb.cross(this.bitangent, this.normal));
        this.bitangent = pb.cross(this.normal, this.tangent);
        this.$return(pb.mat3(this.tangent, this.bitangent, this.normal));
      });
      pb.func('smithGGXCorrelated', [pb.float('NoV'), pb.float('NoL'), pb.float('roughness')], function () {
        this.$l.a2 = pb.mul(this.roughness, this.roughness, this.roughness, this.roughness);
        this.$l.GGXV = pb.mul(
          this.NoL,
          pb.sqrt(pb.add(pb.mul(this.NoV, this.NoV, pb.sub(1, this.a2)), this.a2))
        );
        this.$l.GGXL = pb.mul(
          this.NoV,
          pb.sqrt(pb.add(pb.mul(this.NoL, this.NoL, pb.sub(1, this.a2)), this.a2))
        );
        this.$return(pb.div(0.5, pb.add(this.GGXV, this.GGXL)));
      });
      pb.func('importanceSample', [pb.vec2('xi'), pb.vec3('normal'), pb.float('roughness')], function () {
        this.$l.alphaRoughness = pb.mul(this.roughness, this.roughness);
        this.$l.cosTheta = pb.clamp(
          pb.sqrt(
            pb.div(
              pb.sub(1, this.xi.y),
              pb.add(1, pb.mul(pb.sub(pb.mul(this.alphaRoughness, this.alphaRoughness), 1), this.xi.y))
            )
          ),
          0,
          1
        );
        this.$l.sinTheta = pb.sqrt(pb.sub(1, pb.mul(this.cosTheta, this.cosTheta)));
        this.$l.phi = pb.mul(this.xi.x, Math.PI * 2);
        this.$l.localSpaceDir = pb.normalize(
          pb.vec3(
            pb.mul(this.sinTheta, pb.cos(this.phi)),
            pb.mul(this.sinTheta, pb.sin(this.phi)),
            this.cosTheta
          )
        );
        this.$return(pb.mul(this.generateTBN(this.normal), this.localSpaceDir));
      });
      pb.func('integrateBRDF', [pb.float('NoV'), pb.float('roughness')], function () {
        this.$l.V = pb.vec3(pb.sqrt(pb.sub(1, pb.mul(this.NoV, this.NoV))), 0, this.NoV);
        this.$l.a = pb.float(0);
        this.$l.b = pb.float(0);
        this.$l.c = pb.float(0);
        this.$l.n = pb.vec3(0, 0, 1);
        this.$for(pb.int('i'), 0, SAMPLE_COUNT, function () {
          this.$l.xi = this.hammersley2d(this.i, SAMPLE_COUNT);
          this.$l.H = this.importanceSample(this.xi, this.n, this.roughness);
          this.$l.L = pb.normalize(pb.reflect(pb.neg(this.V), this.H));
          this.$l.NoL = pb.clamp(this.L.z, 0, 1);
          this.$l.NoH = pb.clamp(this.H.z, 0, 1);
          this.$l.VoH = pb.clamp(pb.dot(this.V, this.H), 0, 1);
          this.$if(pb.greaterThan(this.NoL, 0), function () {
            this.$l.pdf = pb.div(
              pb.mul(this.smithGGXCorrelated(this.NoV, this.NoL, this.roughness), this.VoH, this.NoL),
              this.NoH
            );
            this.$l.Fc = pb.pow(pb.sub(1, this.VoH), 5);
            this.a = pb.add(this.a, pb.mul(pb.sub(1, this.Fc), this.pdf));
            this.b = pb.add(this.b, pb.mul(this.Fc, this.pdf));
            this.c = pb.add(this.c, pb.mul(this.Fc, pb.sub(1, this.VoH), this.VoH, this.pdf));
          });
        });
        this.$return(
          pb.div(
            pb.mul(pb.vec3(this.a, this.b, pb.div(this.c, F82_COS * Math.pow(1 - F82_COS, 6))), 4),
            SAMPLE_COUNT
          )
        );
      });
      pb.main(function () {
        this.$outputs.color = pb.vec4(this.integrateBRDF(this.$inputs.uv.x, this.$inputs.uv.y), 1);
      });
    }
  })!;
  program.name = '@GGXLUT_Generation';
  const vertexLayout = device.createVertexLayout({
    vertexBuffers: [
      { buffer: device.createVertexBuffer('position_f32x2', new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]))! }
    ]
  });
  const rs = device.createRenderStateSet();
  rs.useRasterizerState().setCullMode('none');
  rs.useDepthState().enableTest(false).enableWrite(false);
  const tex = device.createTexture2D('rgba8unorm', size, size, { mipmapping: false })!;
  tex.name = 'GGXLUT';
  const fb = device.createFrameBuffer([tex], null);
  device.pushDeviceStates();
  device.setProgram(program);
  device.setVertexLayout(vertexLayout);
  device.setRenderStates(rs);
  device.setFramebuffer(fb);
  device.draw('triangle-strip', 0, 4);
  device.popDeviceStates();
  fb.dispose();
  vertexLayout.dispose();
  program.dispose();
  return tex;
}
