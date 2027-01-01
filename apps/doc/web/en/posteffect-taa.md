# Temporal Anti-Aliasing (TAA)

With one sample per pixel, anything finer than a pixel, such as distant railings, wires, fine texture or the highlight on a curved metal part, is hit by the sample in one frame and missed in the next: it shows as jagged edges and flicker.
**TAA (Temporal Anti-Aliasing)** shifts the projection by less than a pixel every frame, so successive frames sample different spots within each pixel. It then aligns the previous result to the current frame by the motion vectors and blends the two. Over a number of frames, each pixel gathers many samples.
The same accumulation also smooths what other effects vary from frame to frame, such as the rays of SSR and SSGI and the dithered transparency of `alphaDither`. TAA is also what a reduced render resolution relies on: the scene renders at a lower resolution, and TAA rebuilds the output resolution from it.

## Example

Below are two fences running off into the distance: posts, polished rails and polished knobs, on a floor of fine tiles, with a ring turning between them.

- Turn **TAA** off and orbit: the distant rails break into dashes, the tiles turn to moire and crawl, and the highlights on the knobs flicker.
- Drag **Resolution scale** to 0.5. The line below shows the render and output resolutions. With TAA on, most of the detail comes back once the view stops; with TAA off, the low resolution image is simply stretched.
- Turn **Specular AA** off and watch the highlights on the distant rails and knobs: they flicker even with TAA on.
- **Debug view** shows what the TAA resolve works with, see [Debug Views](#debug-views) below.

<div class="showcase" case="tut-51"></div>

## Turning TAA On

<<< @/../src/tut-51/main.js#taa

In the editor, TAA is **Enabled** in the **PostProcessing > TAA** group of the camera properties.

TAA relies on motion vectors: as each object renders, it records how far its pixels moved since the previous frame, and TAA finds the same point in the history with them. Moving meshes, skeletal animation and the vertex displacement of material blueprints all write motion vectors without any setup.

## Rendering at a Lower Resolution

<<< @/../src/tut-51/main.js#resolution

`camera.resolutionScale` (0.25 to 1, default 1) renders the scene at this fraction of the output resolution, in both width and height, so the cost falls with its square: 0.75 renders 56% of the pixels, 0.67 about 45%, 0.5 a quarter. What renders at the lower resolution is the scene itself (depth, lighting, transparent objects) and the post effects ahead of TAA (SSGI, SSR, SSS, SAO). Shadow maps have resolutions of their own and are not affected.

With TAA on, the jittered low resolution frames accumulate into a history at the output resolution, which recovers most of the detail and keeps features thinner than a pixel from breaking up for lack of samples. The effects after TAA (motion blur, bloom, tone mapping, color adjustment, FXAA) run at the output resolution. Without TAA the image is only stretched bilinearly to the output resolution, and looks clearly blurred.

The output is the camera's viewport, or without one the drawing buffer, whose size the device pixel ratio sets. On high DPI screens (a device pixel ratio of 2 or 3) the drawing buffer is often far larger than needed. Lowering `resolutionScale` is then better than lowering the device pixel ratio: the effects after TAA and any UI drawn over the image stay at full resolution and sharp.

In the editor, this is the camera property **ResolutionScale**.

### Texture Mip Bias

At a reduced resolution, the GPU picks the mip level of a texture by the size of a rendered pixel, so textures keep only the detail of the lower resolution. TAA recovers geometry edges at full resolution while textures stay blurred, and the two do not match. With TAA on and the resolution reduced, the mip level of material textures is therefore biased by log2(`resolutionScale`), towards finer levels: by -1 at 0.5, which keeps textures as sharp as at the output resolution. The texture flicker the finer levels bring is averaged out by the jitter and the history, as it is at full resolution. Without TAA there is no bias, as nothing would average the flicker out.

Built-in materials, terrain, material blueprints and foliage impostors all sample their textures with this bias. In a material shader of your own, sample material textures with `ShaderHelper.sampleMaterialTexture()` to get the same bias.

### Choosing a Scale

The lower the scale, the more frames a pixel is rebuilt from: the jitter sequence is 8 frames times the upscaling factor, 16 frames at 0.5 and 32 at 0.25. A still image converges in the end, but on moving objects and on areas just uncovered, the history has not built up yet, and they look closer to the low resolution original.

- **Around 0.75**: in most scenes, and in still images, the difference is hard to see, and the GPU load drops noticeably.
- **0.5 to 0.67**: low end devices and high DPI screens. Detail in motion is a little soft.
- **Below 0.5**: a last resort only. Blur and lagging detail show clearly in motion.

## Material Controls

How much history TAA keeps for a pixel is decided by the material that pixel belongs to. `MeshMaterial` has these properties:

| Property | Default | Effect |
| --- | --- | --- |
| `TAAStrength` | `15/16` | **Share of the history kept**, 0 to 1. The current frame always weighs at least `1 - TAAStrength`. Higher values are smoother but ghost more in motion; 0 disables the history entirely, so the jitter shows through as is |
| `TAADisabled` | `false` | Excludes this material from TAA accumulation entirely |
| `transparentMotionVector` | `false` | Lets a blended (translucent) material write motion vectors too. Suited to geometry that "owns" its pixels, such as hair and foliage cards; leave it off for truly transparent surfaces like glass, which should keep the motion of what is behind them |
| `alphaDither` | `false` | With alpha cutoff on, uses a per-frame dithered coverage to fake soft transparency, which TAA averages into translucency |

### Specular Anti-Aliasing

<<< @/../src/tut-51/main.js#specular

TAA averages what changes within a pixel, provided the samples of different frames are not too far apart. On smooth thin rods, wires, bevelled edges and distant small spheres, the surface normal turns through a wide angle within one pixel: one frame catches the highlight and the next misses it, the brightness differs enormously, TAA cannot average it out, and it shows as flickering sparkles.

`specularAntiAliasing` on PBR materials (`PBRMetallicRoughnessMaterial`, `PBRSpecularGlossinessMaterial`, `OpenPBRMaterial`) raises the roughness by how fast the vertex normal changes between neighbouring pixels: where the surface curves faster than a pixel can show, the highlight is widened and dimmed, and no longer flickers. Flat and gently curved surfaces are unaffected, and the same rail stays sharp close up and softens only in the distance. The clearcoat roughness is raised the same way.

- **New materials have it on**. Materials saved before it existed load with it off and keep their look; turn it on in the editor with the material property **SpecularAntiAliasing**.
- It does not depend on TAA, and also reduces highlight aliasing without it.
- It only looks at the geometric normal, not at normal maps. Flicker from normal map detail is left to the texture's mipmaps and to TAA.
- The cost is that small polished objects no longer look mirror-like in the distance. If a prop must keep a sharp glint far away, turn it off on that prop's material.

## Debug Views

<<< @/../src/tut-51/main.js#debug

`camera.TAADebug` replaces the final image with an intermediate value; the values are also exported from `@zephyr3d/scene` as the `TAA_DEBUG_*` constants. In the editor it is **Debug** in the **PostProcessing > TAA** group, with these options:

| Value | Editor option | Shows |
| --- | --- | --- |
| 0 | None | The image itself |
| 1 | Current Color | This frame's color, before it is blended with the history |
| 2 | History Color | The history color, reprojected and clipped |
| 3 | Velocity | The difference between this frame's color and the history's (not a velocity); brighter is a larger difference |
| 4 | Edge | White where the reprojection falls outside the screen, pixels without history |
| 5 | Alpha | The final blend weight of this frame; brighter relies more on this frame |
| 6 | Motion Vector | The motion vector, horizontal in red and vertical in green; brighter moves faster, still pixels are black |
| 7 | Strength | The `TAAStrength` of each pixel's material |

## Limitations and Pitfalls

By symptom:

- **Moving objects ghost**: lower that material's `TAAStrength`; for translucent objects without motion vectors, consider `transparentMotionVector`. Check whether an object has motion vectors in the Motion Vector view: with the camera still, a moving object should show color there.
- **The image jitters or flickers with TAA on**: check first whether a material's `TAAStrength` is very low (at 0, the per-frame subpixel jitter shows directly).
- **Small polished parts flicker**: check the material's `specularAntiAliasing`; materials in older scenes have it off.
- **Translucent edges blur and follow the background**: translucent objects write no motion vectors by default, so TAA reprojects them with what is behind. Hair and foliage cards can turn on `transparentMotionVector`.
- **Blur in motion at a reduced resolution**: the scale is too low. Moving and newly uncovered areas have the samples of only a few frames, and become fully sharp once still.
- **Slight texture flicker at a reduced resolution**: this comes from the mip bias, and TAA averages it; if the material's `TAAStrength` is low, the flicker stays.
- **Textures of a custom material blur at a reduced resolution**: they are not sampled with `ShaderHelper.sampleMaterialTexture()`, so they get no mip bias.
- **Slight ghosting on morph target animation**: the vertex changes of morph targets (such as facial expressions) do not enter the motion vectors, and TAA treats them as still. For fast deforming parts, lower the material's `TAAStrength`.
