
# Indirect Lighting

This page covers ambient lighting (IBL and hemispheric light) and DDGI, dynamic diffuse global illumination from scene geometry.

> Code on this page is illustrative and omits imports and application setup. See the embedded
> live demos for complete runnable examples.

In **Zephyr3D**, a scene supports only a single **ambient light source**,  
which simulates indirect illumination from the surrounding environment.

The ambient light is configured through `scene.env.light`,  
and its type is defined by the property `scene.env.light.type`.

Available types include:

| Value | Description |
|:--------|:------------|
| `'ibl'` | *Image-Based Lighting*, suitable for PBR materials |
| `'hemisphere'` | *Hemispheric Sky Light*, a simplified ambient lighting model |
| `'constant'` | A constant colour, set by `scene.env.light.ambientColor` |
| `'none'` | No ambient lighting |

The default value is `'ibl'`.  
If set to `'none'`, the scene disables all ambient lighting, leaving only direct lighting sources (e.g., directional or point lights).

`scene.env.light.strength` is an overall multiplier on the ambient light that works for every type, and 0 turns it off; `specularStrength` scales the specular part of the ambient light on its own.

---

## IBL (Image-Based Lighting)

**Concept Overview:**

IBL uses the scene's sky as the light source, integrating it over the spherical domain and  
pre‑calculating the *radiance* and *irradiance* distributions used in PBR shading.  
It provides realistic environmental reflections and energy exchange between objects and their surroundings.

**IBL Characteristics:**
- Designed for **PBR materials**;
- Simulates realistic environmental reflection and diffuse lighting;
- The light source is the current sky: both skyboxes and atmospheric scattering skies can drive IBL;
- With the scattering sky, the lighting is re-baked automatically when the sun direction or color changes, so ambient light follows the time of day.

**Setup Procedure:**

1. Set `scene.env.light.type = 'ibl'` (this is the default);  
2. Set the sky type; `scene.env.sky.skyType` must not be `'none'`:
   - `'scatter'`: atmospheric scattering sky. No texture needed; the lighting follows the sun direction in real time;
   - `'skybox'`: skybox. Requires a cube map, loaded directly or converted from an HDR panorama.

The scattering sky needs no assets at all:

```javascript
scene.env.sky.skyType = 'scatter';
scene.env.light.type = 'ibl';
```

For a skybox, the example below converts an HDR panorama into a cube map and uses it as the skybox:

```javascript
// Load an HDR panorama and create IBL lighting
getEngine().resourceManager.fetchTexture('https://cdn.zephyr3d.org/doc/assets/images/Wide_Street.hdr')
  .then(tex => {
    // Create a cube map (512x512, RGBA16F precision)
    const skyMap = myApp.device.createCubeTexture('rgba16f', 512);

    // Convert panorama (equirectangular projection → cube map)
    panoramaToCubemap(tex, skyMap);

    // Configure skybox
    scene.env.sky.skyType = 'skybox';
    scene.env.sky.skyboxTexture = skyMap;

    // Enable Image-Based Lighting
    scene.env.light.type = 'ibl';
  });
```

> **Notes:**
> - IBL requires a *sky source* to evaluate environment reflections,  
>   meaning `scene.env.sky.skyType` must **not** be `'none'`.  
> - Commonly used with **PBRMetallicRoughnessMaterial**.  
> - Swapping the skybox texture, or moving the sun under the scattering sky, updates the ambient lighting accordingly.

The example below lets you toggle IBL ambient lighting with the buttons in the top-left corner.

<div class="showcase" case="tut-14" style="width:600px;height:500px;"></div>

---

## HemisphericLight

**Concept Overview:**

A *Hemispheric Light* is a simplified approximation of natural ambient illumination.  
It assumes objects receive blueish diffuse light from the **sky hemisphere** above,  
and reflected grayish or brownish light from the **ground** below.  
The resulting ambient color is determined by interpolating between the two colors based on each surface normal’s orientation.

This method is easy to compute and real‑time friendly,  
ideal for non‑PBR materials or performance‑sensitive scenes.

**Usage:**

```javascript
// Set ambient light type to Hemispheric
scene.env.light.type = 'hemisphere';

// Define sky color (ambientUp): bluish tone for upper hemisphere
scene.env.light.ambientUp = new Vector4(0.3, 0.6, 1.0, 1.0);

// Define ground color (ambientDown): grayish tone for ground reflection
scene.env.light.ambientDown = new Vector4(0.2, 0.2, 0.2, 1.0);
```

> **Tips:**
> - Hemispheric lighting does not rely on a skybox.  
> - It only affects the **ambient** contribution of materials.  
> - For PBR materials, the effect is approximate—use **IBL** for physically accurate reflections.

The example below lets you toggle hemispheric ambient lighting with the buttons in the top-left corner.

<div class="showcase" case="tut-15" style="width:600px;height:500px;"></div>

---

## Disabling Ambient Lighting

If you want the scene to use only direct lighting sources  
(such as directional, point, or spot lights) without environmental contribution,  
you can disable ambient lighting entirely:

```javascript
scene.env.light.type = 'none';
```

After disabling:
- PBR materials will no longer receive environment reflections or irradiance;  
- Non‑PBR materials respond only to direct lighting;  
- The scene will appear with higher contrast—suitable for stylized or spotlight‑focused scenes.

---

## SDF-based DDGI

**Concept Overview:**

The ambient modes above know nothing about scene geometry: corners do not darken, and a red wall does not tint the white wall next to it.
DDGI (Dynamic Diffuse Global Illumination) places probes in the scene, traces probe rays through the scene SDF, and interpolates probe irradiance and visibility on surfaces,
giving diffuse indirect light that follows lights and geometry in real time.
Zephyr3D combines a voxel material field with a multi-level probe clipmap, which suits moving cameras in medium-sized indoor and outdoor scenes.

DDGI is not one of the types of `scene.env.light` but works together with it: within the probes' reach, the DDGI result **replaces** the diffuse part of the ambient light, and outside it the ambient light takes over again, with a gradual transition at the boundary. Probe lighting is not scaled by `scene.env.light.strength`; adjust its brightness with `scene.gi.intensity`. It also works with `scene.env.light.type = 'none'`.

**Example: Cornell box**

The example below is the classic Cornell box: a roughly 20 m white box with a red left wall and a green right wall, lit only by a rectangular area light on the ceiling.
Ambient light and the sky are off, so everything beyond direct light comes from DDGI. Toggle GI with the buttons in the top-left corner:
with it on, shadows are no longer black, and the blocks and ceiling pick up red and green from the side walls.

The scene is a project built and published in the editor; the page only loads and starts it. SDF and GI are enabled in the scene properties,
and the fields of the walls and blocks were baked to `.zsdf` in the editor with **Mesh Settings > Bake SDF** (see [Mesh and Global SDF](sdf.md)),
so they stream in at run time with no `scene.sdf.bakeField()` call.

```typescript
// Keep the probes running and only scale their light, so switching back is instant
const intensity = scene.gi.intensity > 0 ? scene.gi.intensity : 1;
const setGI = (enabled: boolean) => {
  scene.gi.intensity = enabled ? intensity : 0;
  // ...update the button state
};
btnOff.addEventListener('click', () => setGI(false));
btnOn.addEventListener('click', () => setGI(true));
```

<div class="showcase" case="tut-88"></div>

> The first frames wait for asset loading, voxelization, and probe convergence; they are not the final image.

**Enable it:**

```ts
scene.sdf.enabled = true;
scene.gi.enabled = true;

scene.gi.probeSpacing = 1;
scene.gi.probeGrid = [32, 16, 32];
scene.gi.probeLevels = 4;
scene.gi.probeRays = 128;
scene.gi.probeBudget = 4096;
```

In the editor, these settings are in the **Global Illumination** group of the scene properties, named with a GI prefix, such as **GIProbeSpacing**, **GIProbeRayGuiding** and **GISunShadowSource**.

Enabling `scene.gi` keeps the scene SDF enabled. Only static meshes with a field (a baked asset or `bakeField()`) enter the voxel material field; terrain in the scene takes part automatically, with its albedo taken from the terrain itself. When the sun casts [volumetric cloud shadows](en/sky.md#cloud-shadows), they shade the voxel lighting as well, so bounce light dims under clouds.

**Convergence and quality:**

`probeSpacing` is the probe spacing of the nearest level and `probeGrid` the number of probes in each level. The probes form a clipmap in which each level has twice the spacing and reach of the one before; `probeLevels` is the number of levels, and 4 is both the default and the maximum, so with default settings it cannot be raised to extend the reach. For a larger reach, increase `probeSpacing` or `probeGrid`. With default settings the nearest level covers 32×16×32 units and the farthest about 256×128×256. `probeRays` improves per-probe quality, and `probeBudget` controls updates per frame.

Changing `probeSpacing`, `probeGrid`, `probeLevels`, `probeRays` or `probeBudget` destroys the probe volume and starts convergence from scratch, so do not change them often at run time; `probeHysteresis`, `probeRayGuiding`, `intensity`, `probeNormalBias` and `probeViewBias` can be adjusted live. A higher `probeHysteresis` reduces noise but slows changes. Increase `probeNormalBias` or `probeViewBias` when leakage appears, then verify that the SDF is closed and the scene scale is correct.

Each probe update blends the new result into the history by `probeHysteresis` (default 0.97), taking in only about 3%, so a modest lighting change takes some tens of updates to complete. Large changes are not held back like this:

- A probe entering the reach or starting over averages its first updates instead of blending them at 0.97, so it takes shape quickly; until it converges, the level above lights in its place.
- When an update measures a brightness about 2 stops (4 times) or more away from before, such as a light switched on or off or the sun going down, that update keeps only 0.22 of the history.
- Probes with no surface near enough to read them, such as those in open air, are updated only about every 240 frames, so each frame's `probeBudget` goes to the probes in use.

When light comes in through a small bright opening (a room lit through a doorway, a hall under a skylight), only a few rays find the opening and the result jumps from update to update, which shows as flickering bounce light. `probeRayGuiding` (on by default) has each probe send more of its rays towards the directions light came from before, while every direction still keeps at least one ray so new light is not missed. At the same ray count, such rooms flicker far less. It only takes effect with `probeRays` at 64 or more.

**Shadows in the bounced light:**

The voxel lighting has to decide whether each voxel sees the sun, and `sunShadowSource` sets how:

| Value | How | Trade-off |
| --- | --- | --- |
| `'field'` (default) | Traces a cone through the global SDF along the sun | Soft, with no extra draw; but an opening narrower than about two SDF voxels counts as closed, a width of about 0.5 units near the camera and more farther away |
| `'shadowMap'` | Renders a depth map along the sun covering the area around the camera | Small openings such as a dome's oculus or window tracery let the sun into the bounced light, as they do in the on-screen shadows; costs one more depth draw of the scene's opaque geometry per frame. Beyond the map the SDF is used |

If an interior lit mostly through small openings comes out darker than expected with GI on, try `'shadowMap'`:

```ts
scene.gi.sunShadowSource = 'shadowMap';
```

`sunShadowConeAngle` is the half angle of the `'field'` cone trace, in degrees, 0.5357 by default, the apparent radius of the sun. Widening it softens shadow edges in the bounced light, but darkens floors lit through narrow openings. `localLightShadows` (on by default) gives shadow-casting point, spot and rect lights their shadows in the bounced light too, for the nearest 8 of them, traced through the global SDF.

Keep `updateMode = 'continuous'` for changing scenes. A converged volume can be saved and frozen:

```ts
const state = await scene.gi.exportProbeState();
scene.gi.importProbeState(state); // imports also select frozen mode
scene.gi.updateMode = 'frozen';
```

> **Limits and diagnostics:**
> - DDGI, the global SDF, and voxel lighting are WebGPU-only; on WebGL2 `scene.gi.enabled` builds no lighting.
> - Probe spacing and reach, and the global SDF (about ±128 units around the camera), are measured in scene units and are not converted by `scene.metersPerUnit`. A scene modelled in centimetres needs a correspondingly larger `probeSpacing`.
> - The first frames wait for SDF streaming, voxelization, and probe convergence.
> - Use `scene.gi.getStats()` and `scene.sdf.getStats()` to inspect support, updates, missing fields, and residency.
> - `atlasSize`, `voxelizeBudget`, and `lightingSlicesPerFrame` are the main memory and update-cost controls.

---

## Summary

| Ambient Type | Characteristics | Suitable Materials | Typical Use | Performance |
|---------------|-----------------|--------------------|--------------|-------------|
| **IBL** | HDR‑based indirect reflection & diffuse lighting | PBR | Realistic / reflective environments | Higher |
| **Hemispheric** | Interpolated upper/lower hemisphere lighting | Lit materials (Lambert, Blinn, PBR, ...) | Mobile, stylized, or simple scenes | Very High |
| **Constant** | Uniform ambient light of a single colour | Lit materials | Simple scenes, debugging | Very High |
| **None** | No indirect lighting, direct lights only | Any | FX, dark scenes, artistic control | Highest |

DDGI can work with any of these, replacing their diffuse part within the probes' reach, for diffuse indirect light that follows scene geometry; it is WebGPU-only and the most expensive.

---

By choosing an appropriate ambient lighting mode,  
you can balance **visual realism** and **performance** effectively within Zephyr3D.
