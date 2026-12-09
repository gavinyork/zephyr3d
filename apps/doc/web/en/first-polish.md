# Shadows and Post-processing

Once the scene has objects in it, shadows and post-processing are the two most direct ways to lift
image quality. This page covers getting them working; parameter details and per-effect tradeoffs live
in the dedicated topic pages.

## Enabling shadows

Shadows are controlled from both the light and the mesh side:

<<< @/../src/tut-16/main.js{28-35 js}

- `light.castShadow = true` — makes that light cast shadows; it **defaults to false**. Directional,
  point, spot and rect lights all support it.
- `mesh.castShadow` — controls whether an individual mesh casts a shadow. It **defaults to true**, so
  you normally only set it explicitly to exclude something.

`shadow.depthBias` removes the self-shadowing stripes known as shadow acne. Too small leaves stripes,
too large detaches the shadow from the object (peter-panning). For a directional light it is in shadow
map texels, 2.5 by default whatever the scene scale; for the other lights it is a fraction of the
shadow depth range, 0.003 by default. The shadow map is 1024×1024 by default (`shadow.shadowMapSize`) and the
default mode is PCF.

<div class="showcase" case="tut-16"></div>

If the scene has many shadow casters that never move, register them as static casters so the engine
can cache their shadows instead of recomputing every frame:

```javascript
light.shadow.shadowRegion.addStaticCaster(box);
```

Shadow mode selection (PCF/PCSS/VSM/ESM/CSM), soft-shadow quality and cascade configuration are
covered in [Shadow Anti-aliasing](en/shadow-aa.md).

## Enabling post-processing

Post effects live on the camera, and the common ones are plain property switches (the comments give
each property's default):

```javascript
// HDR rendering + tone mapping: both are on by default
camera.HDR = true;              // default true
camera.toneMap = true;          // default true
camera.toneMapExposure = 1.1;   // default 1; not used when scene.lightingMode is 'physical'

// Bloom
camera.bloom = true;            // default false
camera.bloomThreshold = 0.85;   // default 0.8
camera.bloomIntensity = 1.2;    // default 1

// Anti-aliasing: FXAA is cheap; TAA looks better and is turned on with camera.TAA = true (default false)
camera.FXAA = true;             // default false
```

**Tone mapping is almost always something you want on.** Lighting is computed in high dynamic range,
and lights, emissive surfaces and strong highlights easily go beyond what a display can show. Written
out directly, whatever is beyond is cut off channel by channel: bright areas lose their gradation and
colors shift.

<div class="showcase" case="tut-27"></div>

In the example above, set tone mapping to Off to compare directly, or switch between its curves; see [Tonemap](en/posteffect-tonemap.md).

Per-effect parameters are covered in [Post-processing](en/posteffect-intro.md). For a custom chain,
append your own `AbstractPostEffect` instances to `camera.compositor`.

## Adding ambient light

Scenes have ambient (indirect) lighting by default: `scene.env.light.type` defaults to `'ibl'`, lit every frame from the current sky (the atmospheric scattering sky by default), so no extra texture is needed. Shadowed areas only go pitch black when ambient light is turned off and only direct lights remain.

```javascript
// Default: image-based lighting from the sky; a sky box texture can be used instead, see Indirect lighting
scene.env.light.type = 'ibl';          // default 'ibl'; also 'hemisphere' | 'constant' | 'none'

// Or hemispheric sky light, which is cheaper. Set the upper and lower colors with ambientUp / ambientDown
scene.env.light.type = 'hemisphere';
scene.env.light.ambientUp.setXYZW(0.3, 0.5, 0.8, 1);    // default (0.3, 0.5, 0.8, 1)
scene.env.light.ambientDown.setXYZW(0.2, 0.2, 0.2, 1);  // default (0.2, 0.2, 0.2, 1)

// Ambient strength
scene.env.light.strength = 0.6;        // default 1
```

The shadow example above (tut-16) turns ambient light off (`scene.env.light.type = 'none'`) to isolate
the contribution of the light itself. **Real projects normally want both direct and ambient lighting.** See
[Indirect lighting](en/lighting-indirect.md).

## A reasonable starting point

Putting it together, a realistic-looking scene can start from this and be tuned from there. The sky type, ambient light type, HDR and tone mapping are already the defaults; they are spelled out to make the intent explicit:

```javascript
// Environment
scene.env.sky.skyType = 'scatter';       // atmospheric scattering sky (default)
scene.env.light.type = 'ibl';            // ambient lighting (default)
scene.env.light.strength = 0.6;          // default 1

// Main light + shadows
const sun = new DirectionalLight(scene);
sun.lookAt(new Vector3(0, 15, -10), Vector3.zero(), Vector3.axisPY());
sun.castShadow = true;                   // default false

// Camera post-processing
camera.HDR = true;                       // default
camera.toneMap = true;                   // default
camera.bloom = true;                     // default false
camera.FXAA = true;                      // default false
```

## Next

That completes the getting-started track. From here, go deeper as needed:

- [Basic Framework](en/scene-basic.md) — application lifecycle, input middleware, frame events in full
- [Meshes and Materials](en/mesh-material.md) — manual vertex data
- [Geometry Instancing](en/instancing-intro.md) — material instancing and batching
- [Lighting](en/lighting-intro.md) / [Shadows](en/shadow-intro.md) / [Post-processing](en/posteffect-intro.md)
- [Animation](en/animation-intro.md) — skeletal animation, keyframes, blending and orchestration
- [Using the Editor](en/editor/overview.md) — the visual workflow for authoring assets and scenes
