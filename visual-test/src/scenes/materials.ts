import { Vector2, Vector3, Vector4 } from '@zephyr3d/base';
import {
  ConstantVec3Node,
  DirectionalLight,
  HairMaterial,
  MaterialBlueprintIR,
  Mesh,
  PBRBlockNode,
  PBRBluePrintMaterial,
  PlaneShape,
  SSSMaterial,
  SphereShape,
  UnlitMaterial
} from '@zephyr3d/scene';
import type { PBRMetallicRoughnessMaterial } from '@zephyr3d/scene';
import type { SceneContext, VisualScene } from '../types';
import {
  bareScene,
  constantTexture,
  directionBandsTexture,
  HAIR_KEY_LIGHT_INTENSITY,
  KEY_LIGHT_INTENSITY,
  keyLight,
  pbr,
  placeCamera,
  proceduralTexture,
  rippleNormalTexture
} from './common';

/**
 * Texture sampling in isolation: unlit, so nothing about the lighting model can
 * mask a UV, filtering, wrap-mode or channel-order regression. The plane is
 * tilted so the same texture is sampled across a wide range of minification.
 */
export const unlitTextured: VisualScene = {
  name: 'unlit-textured',
  description: 'Unlit textured plane at a grazing angle. Pins UV mapping, filtering and channel order.',
  setup({ scene, camera }) {
    bareScene(scene);
    const material = new UnlitMaterial();
    material.albedoTexture = proceduralTexture();
    // PlaneShape is an XZ ground plane already centred on the origin.
    new Mesh(scene, new PlaneShape({ size: 12 }), material);
    placeCamera(camera, new Vector3(0, 1.4, 5.5), new Vector3(0, 0, -3));
  }
};

/**
 * The canonical PBR sweep: metallic on one axis, roughness on the other.
 *
 * A single sphere would pin only one point of the BRDF. The grid means a change
 * to the distribution, geometry or Fresnel term shows up as a gradient across
 * the frame rather than as one ambiguous shade.
 */
export const pbrMetalRoughGrid: VisualScene = {
  name: 'pbr-metalrough-grid',
  description: 'A 5x5 metallic-by-roughness sphere sweep under one directional light.',
  setup({ scene, camera }) {
    bareScene(scene);
    keyLight(scene);
    const N = 5;
    for (let m = 0; m < N; m++) {
      for (let r = 0; r < N; r++) {
        const sphere = new Mesh(
          scene,
          new SphereShape({ radius: 0.42 }),
          pbr(new Vector4(0.85, 0.72, 0.55, 1), m / (N - 1), Math.max(0.04, r / (N - 1)))
        );
        sphere.position.setXYZ((r - (N - 1) / 2) * 1.05, (m - (N - 1) / 2) * 1.05, 0);
      }
    }
    placeCamera(camera, new Vector3(0, 0, 8.4));
  }
};

/**
 * The clearcoat highlight of direct lights.
 *
 * The two lights differ in colour and by a factor of six in strength, so a coat that ignores
 * the light arriving on it shows two equal white highlights instead of a warm one and a dim blue
 * one. The bottom row has a bumpy base under a smooth coat: the highlight of the base breaks up
 * while the one of the coat stays round.
 */
export const pbrClearcoat: VisualScene = {
  name: 'pbr-clearcoat',
  description:
    'Coat strength by coat roughness under a warm and a dim blue light, and a bumpy base under a smooth coat. Pins the direct highlight of the clearcoat and how much light it leaves to the base.',
  setup({ scene, camera }) {
    bareScene(scene);
    const warm = keyLight(scene, false, KEY_LIGHT_INTENSITY * 0.75);
    warm.color = new Vector4(1, 0.6, 0.25, 1);
    const blue = keyLight(scene, false, KEY_LIGHT_INTENSITY * 0.125);
    blue.lookAt(new Vector3(-5, 2, 5), Vector3.zero(), Vector3.axisPY());
    blue.color = new Vector4(0.2, 0.45, 1, 1);
    const normalMap = rippleNormalTexture();
    const strengths = [0, 0.5, 1];
    const rows = [
      { roughness: 0.2, bumpy: false },
      { roughness: 0.45, bumpy: false },
      { roughness: 0.2, bumpy: true }
    ];
    rows.forEach((row, y) => {
      strengths.forEach((strength, x) => {
        const material = pbr(new Vector4(0.35, 0.08, 0.1, 1), 0, 0.6);
        material.clearcoat = true;
        material.clearcoatIntensity = strength;
        material.clearcoatRoughnessFactor = row.roughness;
        if (row.bumpy) {
          material.normalTexture = normalMap;
        }
        const sphere = new Mesh(scene, new SphereShape({ radius: 0.72 }), material);
        sphere.position.setXYZ((x - 1) * 1.7, (1 - y) * 1.7, 0);
      });
    });
    placeCamera(camera, new Vector3(0, 0, 5.6));
  }
};

/**
 * Brushed metal: highlights stretched along a direction on the surface.
 *
 * The rows differ in where that direction comes from, which is what has to hold: a fixed
 * direction in the world for a mesh that gives none, the tangents of a mesh turned with it, and
 * texture coordinates with a direction map. The level tile is the one place the fixed direction
 * can not be taken from the world up axis.
 */
export const pbrAnisotropy: VisualScene = {
  name: 'pbr-anisotropy',
  description:
    'Anisotropic highlights turned by 0, 45 and 90 degrees on spheres without tangents and on rolled spheres with tangents, then a direction map, a negative anisotropy and a level tile. Pins the shape of the highlight and the frame it follows.',
  setup({ scene, camera }) {
    bareScene(scene);
    // Dim enough that the highlights keep their shape rather than clipping
    const key = keyLight(scene, false, KEY_LIGHT_INTENSITY * 0.06);
    key.lookAt(new Vector3(1.5, 5, -2), Vector3.zero(), Vector3.axisPY());
    const brushed = (direction: number, anisotropy = 0.8) => {
      const material = pbr(new Vector4(0.95, 0.8, 0.6, 1), 1, 0.5);
      material.reflectionMode = 'anisotropic';
      material.anisotropy = anisotropy;
      material.anisotropyDirection = direction;
      return material;
    };
    // The camera looks down at 45 degrees, the grid faces it
    const place = (mesh: Mesh, x: number, y: number) => {
      const up = (1 - y) * 1.7 * Math.SQRT1_2;
      mesh.position.setXYZ((x - 1) * 1.7, up, -up);
    };
    const sphere = (material: PBRMetallicRoughnessMaterial) =>
      new Mesh(scene, new SphereShape({ radius: 0.72 }), material);
    [0, 45, 90].forEach((direction, x) => {
      place(sphere(brushed(direction)), x, 0);
      const material = brushed(direction);
      material.vertexTangent = true;
      const rolled = sphere(material);
      rolled.rotation.fromEulerAngle(0, 0, Math.PI / 4);
      place(rolled, x, 1);
    });
    const mapped = brushed(0);
    mapped.anisotropyDirectionTexture = directionBandsTexture();
    mapped.anisotropyDirectionScaleBias = new Vector2(180, 0);
    place(sphere(mapped), 0, 2);
    place(sphere(brushed(0, -0.8)), 1, 2);
    place(new Mesh(scene, new PlaneShape({ size: 1.3 }), brushed(0)), 2, 2);
    placeCamera(camera, new Vector3(0, 5.6 * Math.SQRT1_2, 5.6 * Math.SQRT1_2));
  }
};

/** A blueprint whose only connected output is a constant tangent space normal. */
function constantNormalBlueprint(normal: Vector3) {
  const value = new ConstantVec3Node();
  value.isUniform = false;
  value.x = normal.x;
  value.y = normal.y;
  value.z = normal.z;
  const block = new PBRBlockNode();
  const slot = block.inputs.find((input) => input.name === 'Normal')!.id;
  block.setInput(slot, value, 1);
  const link = { startSlotId: 1, endSlotId: slot };
  return new MaterialBlueprintIR(
    {
      nodeMap: { 1: block, 2: value },
      roots: [1],
      order: [2, 1],
      graph: {
        incoming: { 1: [{ targetNodeId: 2, ...link }] },
        outgoing: { 2: [{ targetNodeId: 1, ...link }] }
      }
    },
    'constant-normal',
    { nodes: [], links: [] }
  );
}

/**
 * Tangent space normals of a blueprint on meshes with and without tangents.
 *
 * The columns bend the normal by the same amount, so they must look alike: what differs is only
 * where the tangent frame comes from.
 */
export const pbrBlueprintNormal: VisualScene = {
  name: 'pbr-blueprint-normal',
  description:
    'The same bent normal on a sphere and a level tile from a blueprint without tangents, a blueprint with tangents and a normal map. All three columns must match. Pins the tangent frame of blueprint normals.',
  setup({ scene, camera }) {
    bareScene(scene);
    const warm = keyLight(scene, false, KEY_LIGHT_INTENSITY * 0.75);
    warm.lookAt(new Vector3(4, 4, 1), Vector3.zero(), Vector3.axisPY());
    warm.color = new Vector4(1, 0.6, 0.25, 1);
    const blue = keyLight(scene, false, KEY_LIGHT_INTENSITY * 0.75);
    blue.lookAt(new Vector3(-4, 2, 3), Vector3.zero(), Vector3.axisPY());
    blue.color = new Vector4(0.2, 0.45, 1, 1);
    const normal = new Vector3(0.6, 0.3, 0.74).inplaceNormalize();
    const ir = constantNormalBlueprint(normal);
    const withTangents = new PBRBluePrintMaterial(ir);
    withTangents.vertexTangent = true;
    const normalMapped = pbr(new Vector4(1, 1, 1, 1), 1, 1);
    normalMapped.normalTexture = constantTexture(
      normal.x * 0.5 + 0.5,
      normal.y * 0.5 + 0.5,
      normal.z * 0.5 + 0.5
    );
    [new PBRBluePrintMaterial(ir), withTangents, normalMapped].forEach((material, x) => {
      const sphere = new Mesh(scene, new SphereShape({ radius: 0.72 }), material);
      sphere.position.setXYZ((x - 1) * 1.7, 0.7, -0.7);
      const tile = new Mesh(scene, new PlaneShape({ size: 1.3 }), material);
      tile.position.setXYZ((x - 1) * 1.7, -0.7, 0.7);
    });
    placeCamera(camera, new Vector3(0, 5.6 * Math.SQRT1_2, 5.6 * Math.SQRT1_2));
  }
};

/** Cloth sheen: its own lobe at grazing angles, and the light it takes from the base below it. */
export const pbrSheen: VisualScene = {
  name: 'pbr-sheen',
  description:
    'Sheen roughness by sheen colour on a dark cloth under one directional light. Pins the sheen lobe and the energy it takes from the base.',
  setup({ scene, camera }) {
    bareScene(scene);
    const key = keyLight(scene);
    // From the side, where the sheen of a cloth shows
    key.lookAt(new Vector3(-5, 2, 1.5), Vector3.zero(), Vector3.axisPY());
    const colors = [new Vector3(0, 0, 0), new Vector3(1, 1, 1), new Vector3(0.9, 0.25, 0.1)];
    const roughnesses = [0.25, 0.5, 0.9];
    colors.forEach((color, y) => {
      roughnesses.forEach((roughness, x) => {
        const material = pbr(new Vector4(0.12, 0.16, 0.35, 1), 0, 0.9);
        material.sheen = true;
        material.sheenColorFactor = color;
        material.sheenRoughnessFactor = roughness;
        const sphere = new Mesh(scene, new SphereShape({ radius: 0.72 }), material);
        sphere.position.setXYZ((x - 1) * 1.7, (1 - y) * 1.7, 0);
      });
    });
    placeCamera(camera, new Vector3(0, 0, 5.6));
  }
};

/**
 * Thin-film interference, which colours the reflection by the thickness of the film and the angle
 * it is seen at. Lit by the environment: a directional light would show it in the highlight only.
 */
export const pbrIridescence: VisualScene = {
  name: 'pbr-iridescence',
  description:
    'Film thickness sweep on a dielectric and on a metal, lit by the sky. Pins the interference colours.',
  setup({ scene, camera }) {
    bareScene(scene);
    scene.env.sky.skyType = 'scatter';
    scene.env.light.type = 'ibl';
    const thicknesses = [150, 300, 450, 600];
    [0, 1].forEach((metallic, y) => {
      thicknesses.forEach((thickness, x) => {
        const material = pbr(
          metallic ? new Vector4(0.6, 0.6, 0.62, 1) : new Vector4(0.03, 0.03, 0.03, 1),
          metallic,
          0.15
        );
        material.iridescence = true;
        material.iridescenceFactor = 1;
        material.iridescenceIor = 1.8;
        material.iridescenceThicknessMin = thickness;
        material.iridescenceThicknessMax = thickness;
        const sphere = new Mesh(scene, new SphereShape({ radius: 0.66 }), material);
        sphere.position.setXYZ((x - 1.5) * 1.45, (0.5 - y) * 1.6, 0);
      });
    });
    placeCamera(camera, new Vector3(0, 0, 5.6));
  }
};

/** Transmissive spheres before a textured wall: the roughness on top, the body below. */
function transmissionStage({ scene, camera }: SceneContext) {
  bareScene(scene);
  const wallMaterial = new UnlitMaterial();
  wallMaterial.albedoTexture = proceduralTexture();
  const wall = new Mesh(scene, new PlaneShape({ size: 9 }), wallMaterial);
  wall.rotation.fromEulerAngle(Math.PI / 2, 0, 0);
  wall.position.setXYZ(0, 0, -2);

  const glass = (roughness: number, thickness: number, color = new Vector4(1, 1, 1, 1)) => {
    const material = pbr(color, 0, roughness);
    material.transmission = true;
    material.transmissionFactor = 1;
    material.thicknessFactor = thickness;
    material.attenuationColor = Vector3.one();
    material.attenuationDistance = 1000;
    return material;
  };
  const absorbing = glass(0, 1.2);
  absorbing.attenuationColor = new Vector3(0.9, 0.35, 0.15);
  absorbing.attenuationDistance = 1;
  const half = glass(0, 1.2, new Vector4(0.3, 0.8, 0.4, 1));
  half.transmissionFactor = 0.5;
  // Clear, frosted, more frosted; a tinted sheet, an absorbing body, one half opaque
  const materials = [
    glass(0, 1.2),
    glass(0.3, 1.2),
    glass(0.6, 1.2),
    glass(0, 0, new Vector4(0.35, 0.6, 1, 1)),
    absorbing,
    half
  ];
  materials.forEach((material, i) => {
    const sphere = new Mesh(scene, new SphereShape({ radius: 0.8 }), material);
    sphere.position.setXYZ(((i % 3) - 1) * 1.8, i < 3 ? 0.95 : -0.95, 0);
  });
  placeCamera(camera, new Vector3(0, 0, 5.2));
}

/**
 * Refraction of the scene behind, with no light of any kind: nothing but what is behind the
 * spheres can show in them. They used to be black here, as the refraction was part of the
 * environment diffuse and went away with it.
 */
export const pbrTransmission: VisualScene = {
  name: 'pbr-transmission',
  description:
    'Transmissive spheres before a textured wall without any light. Pins the refraction, its roughness blur, tint and absorption, and that they need no environment light.',
  setup(ctx) {
    transmissionStage(ctx);
  }
};

/** The same with constant ambient light, which only the half opaque sphere scatters back. */
export const pbrTransmissionAmbient: VisualScene = {
  name: 'pbr-transmission-ambient',
  description:
    'pbr-transmission under constant ambient light. Pins that the refraction takes the place of the diffuse by the transmission factor.',
  setup(ctx) {
    transmissionStage(ctx);
    ctx.scene.env.light.type = 'constant';
    ctx.scene.env.light.ambientColor = new Vector4(0.6, 0.6, 0.6, 1);
  }
};

/**
 * Subsurface skin, the material the digital-human work leans on hardest.
 *
 * Back-lit transmission is *not* covered here, and the scene should not claim to
 * be: the term needs a light with `transmission` on that casts shadows, since its
 * thickness comes from the light's shadow map, and this scene's key light has
 * neither. `transmissionStrength` is left at a nonzero value only so a regression
 * that ungates the term shows up as a diff rather than silently doing nothing.
 */
export const sss: VisualScene = {
  name: 'sss',
  description:
    'SSSMaterial sphere under a grazing key with PostSSS enabled. Pins the diffuse wrap and the channel-dependent diffusion across a wide terminator.',
  setup({ scene, camera }) {
    bareScene(scene);
    // Grazing key from the left, so the terminator runs down the middle of the
    // sphere and is wide enough to read. The original pair of near-frontal
    // lights left almost no terminator at all - the diffusion had nothing to
    // act on and the scene could not see it working.
    const key = keyLight(scene);
    key.lookAt(new Vector3(-5, 0.8, 1.6), Vector3.zero(), Vector3.axisPY());
    // Dim warm rim from behind, to keep the unlit side from crushing to black
    // so that light diffusing into it stays measurable.
    const rim = keyLight(scene);
    rim.lookAt(new Vector3(1.5, 1, -5), Vector3.zero(), Vector3.axisPY());
    rim.color = new Vector4(0.35, 0.22, 0.2, 1);

    const material = new SSSMaterial();
    material.albedoColor = new Vector4(0.85, 0.66, 0.58, 1);
    material.transmissionStrength = 0.6;
    const head = new Mesh(scene, new SphereShape({ radius: 1.5 }), material);
    head.position.setXYZ(0, 0, 0);
    placeCamera(camera, new Vector3(0, 0, 5.5));

    // The sphere is 1.5 units across, so the diffusion is scaled up from human
    // skin to read at this size. The extent lives entirely on the profile.
    //
    // 1.4 rather than the 0.35 this used to carry. The diffusion converts a
    // world radius to UV by dividing through the view depth, and that divide was
    // inverted until recently - a perspective camera got 1 instead of the depth,
    // so the disc came out scaled by the camera distance. At the 4.0 units this
    // sphere's surface sits at, the old 0.35 therefore rendered as 25 px of
    // scattering rather than the 6 px it asks for. The factor of four is put
    // back here so the scene keeps the footprint its baseline was authored
    // around; without it the two diffusion scenes land within 10% of each other
    // and stop telling the per-channel radii apart, which is the whole point of
    // the pair.
    material.subsurfaceProfile.preset = 'skin';
    material.subsurfaceProfile.meanFreePathDistance = 1.4;
  }
};

/**
 * The stylization range of the diffusion, and the evidence that grounding it in
 * a physical model did not cost any.
 *
 * Identical to `sss` in geometry and lighting; the only difference is the
 * subsurface profile driving the per-channel scatter radii. Jade is the furthest
 * thing from skin the presets offer - green travels furthest instead of red - so
 * a diff against `sss` isolates exactly what the channel ratios contribute.
 *
 * The profile is a property of the material, so the contrast could live in one
 * scene; it stays split across two so that a diff against `sss` isolates
 * exactly what the channel ratios contribute.
 *
 * This is the scene that fails if the channels ever collapse back to a shared
 * radius: it would converge on `sss` and both would read as flat haze.
 */
export const skinDiffusionJade: VisualScene = {
  name: 'sss-diffusion-jade',
  description:
    'The sss setup diffused with the jade profile instead of skin. Pins the per-channel scatter radii and the stylization range the presets provide.',
  setup({ scene, camera }) {
    bareScene(scene);
    // Grazing key from the left, so the terminator runs down the middle of the
    // sphere and is wide enough to read. The original pair of near-frontal
    // lights left almost no terminator at all - the diffusion had nothing to
    // act on and the scene could not see it working.
    const key = keyLight(scene);
    key.lookAt(new Vector3(-5, 0.8, 1.6), Vector3.zero(), Vector3.axisPY());
    // Dim warm rim from behind, to keep the unlit side from crushing to black
    // so that light diffusing into it stays measurable.
    const rim = keyLight(scene);
    rim.lookAt(new Vector3(1.5, 1, -5), Vector3.zero(), Vector3.axisPY());
    rim.color = new Vector4(0.35, 0.22, 0.2, 1);

    const material = new SSSMaterial();
    material.albedoColor = new Vector4(0.85, 0.66, 0.58, 1);
    material.transmissionStrength = 0.6;
    // The profile lives on the material now, so the channel ratios are a
    // per-mesh property rather than a property of the whole pass.
    //
    // Kept equal to `sss`'s distance, so that a diff between the two scenes
    // isolates the channel ratios and nothing else. See the note there for why
    // it is 1.4 rather than the 0.35 it used to be.
    material.subsurfaceProfile.preset = 'jade';
    material.subsurfaceProfile.meanFreePathDistance = 1.4;
    const head = new Mesh(scene, new SphereShape({ radius: 1.5 }), material);
    head.position.setXYZ(0, 0, 0);
    placeCamera(camera, new Vector3(0, 0, 5.5));
  }
};

/**
 * Skin under a shadow-casting light, which `sss` deliberately is not.
 *
 * That scene lights its sphere with `keyLight`, whose `castShadow` defaults to
 * false, so every shadow-dependent line in SSSMaterial is dead code there -
 * the material's whole shadow path went untested until this scene existed.
 *
 * The terminator is where skin shows shadow bugs that other materials hide.
 * SSSMaterial mixes a wrapped diffuse into the visible lighting, so the band
 * around NdotL = 0 still receives roughly 10% of full diffuse; a Lambert surface
 * multiplies the same band by a vanishing NdotL and swallows the evidence.
 * Grazing-angle self-shadow acne is therefore plainly visible here and nearly
 * invisible elsewhere, which is the whole reason for the scene.
 *
 * Two deliberate choices:
 *
 * 1. **The light is low and to the side** (~65 deg off vertical). Angle is what
 *    sets the depth slope per shadow texel, and the acne it produces grows
 *    without bound as the surface turns away from the light. A high key light
 *    makes a prettier frame that pins nothing.
 *
 * 2. **The occluder is a sphere, not a box.** A cube casts a genuinely angular
 *    hexagonal shadow, and its straight edges and sharp corners are impossible
 *    to tell apart from the torn, stair-stepped boundary that a broken shadow
 *    bias produces - measured, not assumed: the first version of this scene used
 *    a box and the "artifact" turned out to be the cube's own silhouette. A
 *    sphere casts a smooth ellipse, so any angularity in this baseline is a
 *    defect by construction.
 */
export const skinShadow: VisualScene = {
  name: 'sss-shadow',
  description:
    'SSSMaterial sphere under a grazing shadow-casting light, with a spherical occluder casting across its lit side. Pins the self-shadow terminator and a cast shadow whose edge must stay elliptical; sss cannot see either, since its light casts no shadow.',
  setup({ scene, camera }) {
    bareScene(scene);
    // A little ambient, so the shadowed side is readable rather than pure black
    // and a shadow that leaks or detaches still shows up.
    scene.env.light.type = 'constant';
    scene.env.light.ambientColor = new Vector4(0.1, 0.1, 0.12, 1);

    const light = keyLight(scene, true);
    light.lookAt(new Vector3(-5, 2.4, 3), Vector3.zero(), Vector3.axisPY());
    light.shadow.applyQualityPreset('character-small');
    light.shadow.mode = 'pcf';
    light.shadow.numShadowCascades = 1;

    const material = new SSSMaterial();
    material.albedoColor = new Vector4(0.85, 0.66, 0.58, 1);
    // The profile is left at its default, whose mean free path is sub-pixel on a
    // sphere this size, so the diffusion the engine now runs automatically cannot
    // move the terminator this baseline exists to pin.
    const head = new Mesh(scene, new SphereShape({ radius: 1.5 }), material);
    head.position.setXYZ(0, 0, 0);

    // Between the light and the head, so the shadow lands across the lit side
    // rather than where the surface is already dark and nothing could be seen.
    const occluder = new Mesh(
      scene,
      new SphereShape({ radius: 0.6 }),
      pbr(new Vector4(0.4, 0.42, 0.5, 1), 0, 0.8)
    );
    occluder.position.setXYZ(-2.4, 1.5, 1.6);

    placeCamera(camera, new Vector3(0, 0, 5.5));
  }
};

/**
 * Kajiya-Kay hair. Anisotropic highlights are strongly view- and
 * tangent-dependent, so the camera sits off-axis: head-on, both specular lobes
 * collapse onto each other and the scene stops testing the thing it is named for.
 */
export const hair: VisualScene = {
  name: 'hair',
  description: 'HairMaterial sphere off-axis, so both anisotropic specular lobes are separated and pinned.',
  setup({ scene, camera }) {
    bareScene(scene);
    keyLight(scene, false, HAIR_KEY_LIGHT_INTENSITY);
    const material = new HairMaterial();
    material.albedoColor = new Vector4(0.22, 0.13, 0.09, 1);
    material.transmissionColor = new Vector3(0.5, 0.22, 0.12);
    material.transmissionIntensity = 0.7;
    const mesh = new Mesh(scene, new SphereShape({ radius: 1.5 }), material);
    mesh.position.setXYZ(0, 0, 0);
    placeCamera(camera, new Vector3(2.6, 1.4, 4.6));
  }
};

/**
 * The same hair card sphere under the Marschner fibre model.
 *
 * @remarks
 * Two jobs, and the second is the reason it is a card scene rather than another
 * strand one.
 *
 * It pins all three fibre paths at once, which needs a light behind the sphere:
 * the key alone sits beside the camera, and from there the transmitted path that
 * leaves the far side of a fibre points away from the viewer and contributes
 * essentially nothing. With a back light there is a bright rim that the double
 * lobe cannot produce at any setting, a broad hair-coloured highlight from the
 * path that reflects once inside, and a narrow white one straight off the
 * surface. Each is a different lobe, so a change to any one of them is legible
 * as a change in a specific place rather than an overall shift.
 *
 * And it runs on both backends. The strand path needs storage buffers in the
 * vertex stage, so every scene that uses it is WebGPU-only; this is the only
 * coverage the model gets against the WebGL2 shader generator.
 *
 * `transmissionIntensity` is left at zero on purpose even though the sibling
 * `hair` scene raises it. That parameter fakes exactly what the TT path here
 * computes, and running both would double it.
 */
export const hairMarschner: VisualScene = {
  name: 'hair-marschner',
  description: 'HairMaterial sphere under the Marschner model, back-lit so the R, TT and TRT paths separate.',
  setup({ scene, camera }) {
    bareScene(scene);
    keyLight(scene);
    // Behind and slightly above, opposite the key. This is what makes TT visible.
    const back = new DirectionalLight(scene);
    back.lookAt(new Vector3(-3, 2.5, -5), Vector3.zero(), Vector3.axisPY());
    back.color = new Vector4(1, 0.94, 0.86, 1);
    // Held below the key. The transmitted path is a narrow lobe with a tall peak,
    // and on a smooth sphere a large band of the surface satisfies its condition
    // at once; at equal strength it floods the whole silhouette and buries the
    // two reflected paths this scene also has to show.
    back.intensity = KEY_LIGHT_INTENSITY / 20;
    const material = new HairMaterial();
    material.shadingModel = 'marschner';
    // Dark brown, and measured rather than picked: at a mid-brown the diffuse
    // term buries all three paths. Diffuse scales with this colour directly,
    // while the surface path does not depend on it at all and the two transmitted
    // paths only take a root of it, so darkening the base suppresses the flat
    // component far faster than the structure - which is also why real hair reads
    // as its highlights rather than as its colour.
    material.albedoColor = new Vector4(0.16, 0.09, 0.05, 1);
    // The wrap exists to soften a terminator across a thin card. Here it spreads
    // both lights most of the way round the sphere, which is the other half of
    // what was flattening the frame.
    material.diffuseWrap = 0.15;
    const mesh = new Mesh(scene, new SphereShape({ radius: 1.5 }), material);
    mesh.position.setXYZ(0, 0, 0);
    placeCamera(camera, new Vector3(2.6, 1.4, 4.6));
  }
};
