import type { PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';

/** Cosine at which the metal Fresnel takes its edge colour, 82 degrees */
const F82_COS = 1 / 7;
/** Largest value of cos * (1 - cos)^6, which it has at 82 degrees */
const F82_PEAK = F82_COS * Math.pow(1 - F82_COS, 6);
/** Constants of the rough diffuse lobe, from Fujii's improved Oren-Nayar model */
const FON_C1 = 0.5 - 2 / (3 * Math.PI);
const FON_C2 = 2 / 3 - 28 / (15 * Math.PI);

/**
 * Reflectance at normal incidence and index of refraction of a dielectric whose reflectivity is
 * scaled by a weight, from the specification of OpenPBR Surface, "Dielectric base". A weight of
 * zero takes the index to 1, where nothing is reflected at any angle.
 *
 * @param ior - Index of refraction relative to the medium above
 * @param weight - Scale of the reflectance at normal incidence
 * @returns vec2: the reflectance and the index
 *
 * @internal
 */
export function openPBRModulateIor(scope: PBInsideFunctionScope, ior: PBShaderExp, weight: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRModulateIor';
  pb.func(funcName, [pb.float('ior'), pb.float('weight')], function () {
    this.$l.r = pb.div(pb.sub(this.ior, 1), pb.add(this.ior, 1));
    this.$l.f0 = pb.clamp(pb.mul(this.weight, this.r, this.r), 0, 0.99999);
    this.$l.e = pb.sqrt(this.f0);
    this.$if(pb.lessThan(this.ior, 1), function () {
      this.e = pb.neg(this.e);
    });
    this.$return(pb.vec2(this.f0, pb.div(pb.add(1, this.e), pb.sub(1, this.e))));
  });
  return scope.$g[funcName](ior, weight) as PBShaderExp;
}

/**
 * Fresnel reflectance of a dielectric for unpolarized light
 *
 * @param cosTheta - Cosine between the light and the microfacet normal
 * @param ior - Index of refraction relative to the medium above
 *
 * @internal
 */
export function openPBRFresnelDielectric(
  scope: PBInsideFunctionScope,
  cosTheta: PBShaderExp,
  ior: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRFresnelDielectric';
  pb.func(funcName, [pb.float('c'), pb.float('ior')], function () {
    this.$l.g2 = pb.add(pb.mul(this.ior, this.ior), pb.sub(pb.mul(this.c, this.c), 1));
    this.$if(pb.lessThanEqual(this.g2, 0), function () {
      this.$return(pb.float(1));
    });
    this.$l.g = pb.sqrt(this.g2);
    this.$l.gmc = pb.sub(this.g, this.c);
    this.$l.gpc = pb.add(this.g, this.c);
    this.$l.a = pb.div(this.gmc, this.gpc);
    this.$l.b = pb.div(pb.sub(pb.mul(this.gpc, this.c), 1), pb.add(pb.mul(this.gmc, this.c), 1));
    this.$return(pb.mul(0.5, this.a, this.a, pb.add(1, pb.mul(this.b, this.b))));
  });
  return scope.$g[funcName](cosTheta, ior) as PBShaderExp;
}

/**
 * Reflectance at grazing angles that makes the split-sum albedo of a dielectric, F0 * r + F90 * g,
 * match the integral of the exact Fresnel term.
 *
 * It is 1 for everything from plastic up. Below, where the surface all but stops reflecting, the
 * exact term rises too late to be seen on a rough surface: without this a surface with no highlight
 * at all would be left with a glossy rim. The slope is fitted to the integral, for reflectances at
 * normal incidence between 0 and 0.25.
 *
 * @internal
 */
export function openPBRDielectricF90(scope: PBInsideFunctionScope, f0: PBShaderExp) {
  const pb = scope.$builder;
  return pb.min(pb.mul(pb.sqrt(f0), 17), 1) as PBShaderExp;
}

/**
 * What a metal reflects less at 82 degrees than Schlick's Fresnel term would, from Kutz et al.,
 * "Novel aspects of the Adobe Standard Material" (2021).
 *
 * @param f0 - Reflectance at normal incidence
 * @param tint - Colour of the edge, white for Schlick's term
 * @returns vec3: the third argument of openPBRFresnelMetal. The blue channel of the GGX table
 * times this is what it takes off the albedo of a GGX lobe.
 *
 * @internal
 */
export function openPBRMetalEdge(scope: PBInsideFunctionScope, f0: PBShaderExp, tint: PBShaderExp) {
  const pb = scope.$builder;
  return pb.mul(pb.mix(f0, pb.vec3(1), Math.pow(1 - F82_COS, 5)), pb.sub(pb.vec3(1), tint)) as PBShaderExp;
}

/**
 * Fresnel reflectance of a metal with a coloured edge
 *
 * @param cosTheta - Cosine between the light and the microfacet normal
 * @param f0 - Reflectance at normal incidence
 * @param edge - What openPBRMetalEdge returns
 *
 * @internal
 */
export function openPBRFresnelMetal(
  scope: PBInsideFunctionScope,
  cosTheta: PBShaderExp,
  f0: PBShaderExp,
  edge: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRFresnelMetal';
  pb.func(funcName, [pb.float('c'), pb.vec3('f0'), pb.vec3('edge')], function () {
    this.$l.x = pb.clamp(pb.sub(1, this.c), 0, 1);
    this.$l.x2 = pb.mul(this.x, this.x);
    this.$l.x5 = pb.mul(this.x2, this.x2, this.x);
    this.$l.schlick = pb.mix(this.f0, pb.vec3(1), this.x5);
    this.$return(
      pb.max(
        pb.sub(this.schlick, pb.mul(this.edge, pb.mul(this.c, this.x5, this.x, 1 / F82_PEAK))),
        pb.vec3(0)
      )
    );
  });
  return scope.$g[funcName](cosTheta, f0, edge) as PBShaderExp;
}

/**
 * Scale that gives back the light a GGX lobe loses by following it through one bounce only, from
 * Turquin, "Practical multiple scattering compensation for microfacet models" (2019).
 *
 * @param albedo - Albedo of a lobe that reflects everything, r + g of the GGX table
 * @param fresnel - Fresnel term at the cosine of the view
 *
 * @internal
 */
export function openPBREnergyCompensation(
  scope: PBInsideFunctionScope,
  albedo: PBShaderExp,
  fresnel: PBShaderExp
) {
  const pb = scope.$builder;
  return pb.add(1, pb.mul(fresnel, pb.div(pb.sub(1, albedo), albedo))) as PBShaderExp;
}

/**
 * Albedo of the single bounce part of the rough diffuse lobe for white, by the cosine to the
 * normal. Like the two functions below it is from Portsmouth et al., "EON: A practical
 * energy-preserving rough diffuse BRDF" (JCGT 2025).
 *
 * @internal
 */
export function openPBRRoughDiffuseAlbedo(
  scope: PBInsideFunctionScope,
  cosTheta: PBShaderExp,
  roughness: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRRoughDiffuseAlbedo';
  pb.func(funcName, [pb.float('c'), pb.float('roughness')], function () {
    this.$l.a = pb.div(1, pb.add(1, pb.mul(this.roughness, FON_C1)));
    this.$l.si = pb.sqrt(pb.max(pb.sub(1, pb.mul(this.c, this.c)), 0));
    this.$l.g = pb.add(
      pb.mul(this.si, pb.sub(pb.acos(pb.clamp(this.c, -1, 1)), pb.mul(this.si, this.c))),
      pb.mul(
        pb.sub(pb.mul(pb.div(this.si, this.c), pb.sub(1, pb.mul(this.si, this.si, this.si))), this.si),
        2 / 3
      )
    );
    this.$return(pb.mul(this.a, pb.add(1, pb.mul(this.roughness, this.g, 1 / Math.PI))));
  });
  return scope.$g[funcName](cosTheta, roughness) as PBShaderExp;
}

/**
 * The parts of the rough diffuse lobe that do not depend on the light
 *
 * @param NoV - Cosine between the normal and the view, above zero
 * @param color - Colour of the surface
 * @param roughness - Diffuse roughness
 * @param single - Receives the colour of the light scattered once
 * @param multiple - Receives the colour of the light scattered more than once, which
 * openPBRRoughDiffuse takes times what the light side has lost
 * @returns vec3: the albedo of the whole lobe seen from the view
 *
 * @internal
 */
export function openPBRRoughDiffuseSetup(
  scope: PBInsideFunctionScope,
  NoV: PBShaderExp,
  color: PBShaderExp,
  roughness: PBShaderExp,
  single: PBShaderExp,
  multiple: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRRoughDiffuseSetup';
  pb.func(
    funcName,
    [
      pb.float('NoV'),
      pb.vec3('color'),
      pb.float('roughness'),
      pb.vec3('single').out(),
      pb.vec3('multiple').out()
    ],
    function () {
      this.$l.a = pb.div(1, pb.add(1, pb.mul(this.roughness, FON_C1)));
      this.$l.albedoV = openPBRRoughDiffuseAlbedo(this, this.NoV, this.roughness);
      this.$l.albedoAvg = pb.mul(this.a, pb.add(1, pb.mul(this.roughness, FON_C2)));
      this.$l.lost = pb.max(pb.sub(1, this.albedoAvg), 0);
      this.$l.multipleColor = pb.div(
        pb.mul(this.color, this.color, this.albedoAvg),
        pb.sub(pb.vec3(1), pb.mul(this.color, this.lost))
      );
      this.single = pb.mul(this.color, this.a);
      this.multiple = pb.mul(
        this.multipleColor,
        pb.div(pb.max(pb.sub(1, this.albedoV), 1e-6), pb.max(this.lost, 1e-6))
      );
      this.$return(pb.mix(this.multipleColor, this.color, this.albedoV));
    }
  );
  return scope.$g[funcName](NoV, color, roughness, single, multiple) as PBShaderExp;
}

/**
 * The rough diffuse lobe for one light, times pi
 *
 * @param NoV - Cosine between the normal and the view, above zero
 * @param NoL - Cosine between the normal and the light, above zero
 * @param LoV - Cosine between the light and the view
 * @param roughness - Diffuse roughness
 * @param single - From openPBRRoughDiffuseSetup
 * @param multiple - From openPBRRoughDiffuseSetup
 *
 * @internal
 */
export function openPBRRoughDiffuse(
  scope: PBInsideFunctionScope,
  NoV: PBShaderExp,
  NoL: PBShaderExp,
  LoV: PBShaderExp,
  roughness: PBShaderExp,
  single: PBShaderExp,
  multiple: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRRoughDiffuse';
  pb.func(
    funcName,
    [
      pb.float('NoV'),
      pb.float('NoL'),
      pb.float('LoV'),
      pb.float('roughness'),
      pb.vec3('single'),
      pb.vec3('multiple')
    ],
    function () {
      this.$l.s = pb.sub(this.LoV, pb.mul(this.NoL, this.NoV));
      this.$if(pb.greaterThan(this.s, 0), function () {
        this.s = pb.div(this.s, pb.max(this.NoL, this.NoV));
      });
      this.$l.lostL = pb.max(pb.sub(1, openPBRRoughDiffuseAlbedo(this, this.NoL, this.roughness)), 1e-6);
      this.$return(
        pb.add(
          pb.mul(this.single, pb.add(1, pb.mul(this.roughness, this.s))),
          pb.mul(this.multiple, this.lostL)
        )
      );
    }
  );
  return scope.$g[funcName](NoV, NoL, LoV, roughness, single, multiple) as PBShaderExp;
}

/**
 * What the shading of a coat needs of its index of refraction, the same for every pixel
 *
 * @param ior - Index of refraction of the coat, from 1 to 3
 * @returns The reflectance at normal incidence; the share of the light leaving a rough base that the
 * coat reflects back onto it; one over the index squared; and the mean length of the paths of light
 * coming in evenly from all around, in thicknesses of the coat. The second one takes the average
 * Fresnel reflectance from d'Eon, "A Hitchhiker's Guide to Multiple Scattering" (2021); the last one
 * is the integral of 2 * cos / cosInside over the cosine.
 *
 * @internal
 */
export function openPBRCoatConstants(ior: number): [number, number, number, number] {
  const n2 = ior * ior;
  const r = (ior - 1) / (ior + 1);
  const average = Math.min(
    Math.max(Math.log((10893 * ior - 1438.2) / (-774.4 * n2 + 10212 * ior + 1)), r * r),
    0.999
  );
  return [r * r, 1 - (1 - average) / n2, 1 / n2, 2 * n2 * (1 - Math.sqrt(1 - 1 / n2))];
}

/**
 * How much a coat darkens what lies below it, by reflecting a part of the light that leaves the base
 * back onto it, from the specification of OpenPBR Surface, "Darkening"
 *
 * @param albedo - Albedo of the base at normal incidence
 * @param internalReflection - Share of the light leaving the base that returns to it
 * @returns vec3: 1 for a white base, which takes nothing of the light however often it returns
 *
 * @internal
 */
export function openPBRCoatDarkening(
  scope: PBInsideFunctionScope,
  albedo: PBShaderExp,
  internalReflection: PBShaderExp
) {
  const pb = scope.$builder;
  return pb.div(
    pb.vec3(pb.sub(1, internalReflection)),
    pb.sub(pb.vec3(1), pb.mul(albedo, internalReflection))
  ) as PBShaderExp;
}

/**
 * Light left after one way through the coat, along a ray that is bent towards the normal inside
 *
 * @param logTransmittance - Binary logarithm of the transmittance at normal incidence
 * @param cosTheta - Cosine of the ray to the normal of the coat, outside of it
 * @param invIorSquared - One over the square of the index of refraction of the coat
 *
 * @internal
 */
export function openPBRCoatTransmittance(
  scope: PBInsideFunctionScope,
  logTransmittance: PBShaderExp,
  cosTheta: PBShaderExp,
  invIorSquared: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRCoatTransmittance';
  pb.func(funcName, [pb.vec3('logT'), pb.float('c'), pb.float('invIorSquared')], function () {
    this.$l.cosInside2 = pb.sub(1, pb.mul(pb.sub(1, pb.mul(this.c, this.c)), this.invIorSquared));
    this.$return(pb.exp2(pb.mul(this.logT, pb.inverseSqrt(pb.max(this.cosInside2, 1e-4)))));
  });
  return scope.$g[funcName](logTransmittance, cosTheta, invIorSquared) as PBShaderExp;
}

/**
 * Shape and albedo of a layer of fibres standing on a surface, seen at an angle, from Zeltner et al.,
 * "Practical Multiple-Scattering Sheen Using Linearly Transformed Cosines" (2022). The rational
 * functions are fitted to the tables of the paper (https://github.com/tizian/ltc-sheen, Apache
 * License 2.0), which they are within 0.015 of but for the outline of very smooth fuzz.
 *
 * @param NoV - Cosine between the normal and the view, above zero
 * @param roughness - Roughness of the fuzz, from 0.01 to 1
 * @returns vec3: A and the slope of B for openPBRFuzzLobe and openPBRFuzzMatrix, and the share of
 * the light from all around that white fuzz sends to the view. What is left of 1 passes through.
 *
 * @internal
 */
export function openPBRFuzzShape(scope: PBInsideFunctionScope, NoV: PBShaderExp, roughness: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRFuzzShape';
  pb.func(funcName, [pb.float('x'), pb.float('y')], function () {
    this.$l.y2 = pb.mul(this.y, this.y);
    this.$l.xy = pb.mul(this.x, this.y);
    this.$l.A = pb.div(
      pb.mul(pb.add(pb.mul(this.x, 2.58126), pb.mul(this.y, 0.813703)), this.y),
      pb.add(1, pb.mul(this.x, this.x, 0.310327), pb.mul(this.xy, 2.60994))
    );
    // B over the sine of the view. It comes with the square root of 1 - x, which cancels out.
    this.$l.slope = pb.div(
      pb.mul(pb.sub(this.y, 1), this.y2, this.y),
      pb.mul(
        pb.add(0.0000254053, pb.mul(this.x, 1.71228), pb.mul(this.xy, -1.71506), pb.mul(this.y2, 1.34174)),
        pb.sqrt(pb.add(1, this.x))
      )
    );
    this.$l.width = pb.div(
      pb.mul(this.y, pb.add(0.0206607, pb.mul(this.y, 1.58491))),
      pb.add(0.0379424, pb.mul(this.y, pb.add(1.32227, this.y)))
    );
    this.$l.mean = pb.div(
      pb.mul(
        this.y,
        pb.add(
          -0.193854,
          pb.mul(this.y, pb.add(-1.14885, pb.mul(this.y, pb.sub(1.7932, pb.mul(this.y2, 0.95943)))))
        )
      ),
      pb.add(0.046391, this.y)
    );
    this.$l.offset = pb.div(
      pb.mul(this.y, pb.add(0.000654023, pb.mul(this.y, pb.add(-0.0207818, pb.mul(this.y, 0.119681))))),
      pb.add(1.26264, pb.mul(this.y, pb.add(-1.92021, this.y)))
    );
    this.$l.t = pb.div(pb.sub(this.x, this.mean), this.width);
    this.$l.albedo = pb.add(
      pb.div(pb.exp(pb.mul(this.t, this.t, -0.5)), pb.mul(this.width, Math.sqrt(2 * Math.PI))),
      this.offset
    );
    this.$return(pb.vec3(this.A, this.slope, pb.clamp(this.albedo, 0, 1)));
  });
  return scope.$g[funcName](NoV, roughness) as PBShaderExp;
}

/**
 * How the light leaving fuzz is spread over the directions it comes from, for one light: a linearly
 * transformed cosine, of which the integral over all directions is 1. Includes the cosine to the
 * light.
 *
 * @param NoV - Cosine between the normal and the view, above zero
 * @param NoL - Cosine between the normal and the light, above zero
 * @param LoV - Cosine between the light and the view
 * @param shape - From openPBRFuzzShape
 *
 * @internal
 */
export function openPBRFuzzLobe(
  scope: PBInsideFunctionScope,
  NoV: PBShaderExp,
  NoL: PBShaderExp,
  LoV: PBShaderExp,
  shape: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRFuzzLobe';
  pb.func(funcName, [pb.float('NoV'), pb.float('NoL'), pb.float('LoV'), pb.vec2('shape')], function () {
    // Squared length of (A * x + B * z, A * y, z), with the light in the frame that has the view in
    // its xz plane
    this.$l.A2 = pb.mul(this.shape.x, this.shape.x);
    this.$l.B2 = pb.mul(this.shape.y, this.shape.y, pb.sub(1, pb.mul(this.NoV, this.NoV)));
    this.$l.NoL2 = pb.mul(this.NoL, this.NoL);
    this.$l.along = pb.sub(this.LoV, pb.mul(this.NoV, this.NoL));
    this.$l.length2 = pb.add(
      pb.mul(this.A2, pb.sub(1, this.NoL2)),
      pb.mul(this.shape.x, this.shape.y, this.along, this.NoL, 2),
      pb.mul(pb.add(1, this.B2), this.NoL2)
    );
    this.$return(
      pb.div(pb.mul(this.NoL, this.A2, 1 / Math.PI), pb.max(pb.mul(this.length2, this.length2), 1e-20))
    );
  });
  return scope.$g[funcName](NoV, NoL, LoV, shape) as PBShaderExp;
}

/**
 * The matrix that takes directions to where the lobe of fuzz is a plain cosine, for the integration
 * over the area of a light
 *
 * @param NoV - Cosine between the normal and the view, above zero
 * @param shape - From openPBRFuzzShape
 * @returns mat3
 *
 * @internal
 */
export function openPBRFuzzMatrix(scope: PBInsideFunctionScope, NoV: PBShaderExp, shape: PBShaderExp) {
  const pb = scope.$builder;
  const B = pb.mul(shape.y, pb.sqrt(pb.max(pb.sub(1, pb.mul(NoV, NoV)), 0)));
  return pb.mat3(pb.vec3(shape.x, 0, 0), pb.vec3(0, shape.x, 0), pb.vec3(B, 0, 1)) as PBShaderExp;
}

/**
 * Albedo of white fuzz averaged over all views, fitted to the integral of that of openPBRFuzzShape
 *
 * @internal
 */
export function openPBRFuzzMeanAlbedo(scope: PBInsideFunctionScope, roughness: PBShaderExp) {
  const pb = scope.$builder;
  return pb.mul(
    roughness,
    roughness,
    pb.add(0.1927, pb.mul(roughness, pb.sub(0.85, pb.mul(roughness, 0.5978))))
  ) as PBShaderExp;
}
