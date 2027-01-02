# Screen Space Reflections (SSR)

The specular reflection an environment light (IBL) gives comes from a sky baked in advance, which holds none of the scene's objects: boxes and columns standing on a polished floor leave no reflection in it.
Screen Space Reflections (SSR) trace reflected rays through the current image, find the visible pixel each one hits and use its color in place of the environment's reflection.
It can only reflect what is on screen; whatever its rays cannot reach still falls back to the environment's reflection.

## Minimal Setup

<<< @/../src/tut-49/main.js#camera

TAA is not required but recommended alongside: SSR's rays change randomly every frame, and TAA removes the noise its temporal accumulation leaves.

In the example below, the objects on the floor are reflected in it while SSR is on; with SSR off the floor reflects only the sky. The panel in the top left sets the floor's roughness and the main SSR parameters; drag with the left button to orbit, scroll to zoom.

<div class="showcase" case="tut-49"></div>

SSR stands in for the environment light's reflection, so the scene must have an environment light. The example bakes an IBL from the scattering sky:

<<< @/../src/tut-49/main.js#environment

## How It Works

The parameters below make sense once these steps are clear:

1. **Trace**: every pixel receiving SSR draws one reflected ray from the GGX distribution for its roughness and steps it through a depth pyramid until it hits a visible surface or runs out of steps. By default this runs at half resolution: one ray per 2×2 pixels, the tracing pixel changing every frame.
2. **Resolve**: every pixel reuses the rays of the pixels around it, weighting them by its own BRDF. The reflection of a rough surface is blurred as the physics says it should be, with no separate blur filter. Rays that hit nothing take the environment's reflection.
3. **Temporal accumulation**: the result is blended with the history reprojected by the motion vectors, removing the noise of the random rays frame by frame.

## Which Surfaces Receive SSR

`camera.SSR` is the master switch. Whether a pixel receives SSR is decided by its material's `receiveSSR` (default `true`, the **ReceiveSSR** material property in the editor), and only for materials that are:

- opaque (`blendMode` is `'none'`) and do not read the scene color (refractive and transmissive materials do not receive it, and surfaces seen through them do not have the reflections of SSR yet, see [Glass and Liquids](en/material-glass.md#limits));
- shaded with a PBR lighting model: `PBRMetallicRoughnessMaterial`, `PBRSpecularGlossinessMaterial`, `OpenPBRMaterial`, the editor's PBR blueprint materials and terrain. Lambert, Blinn-Phong, unlit and grass materials do not receive it.

A surface with `receiveSSR` off keeps its own environment reflection. In a frame where no visible surface receives SSR, SSR is skipped altogether and costs nothing. **Floor receives SSR** in the example's panel switches this property of the floor material:

<<< @/../src/tut-49/main.js#controls

Water traces its reflections in its own material, independently of `camera.SSR` and the parameters on this page; see [Water](en/water.md).

## Tuning and Trade-offs

| Property | Default | What it does |
| --- | --- | --- |
| `ssrMaxRoughness` | `0.55` | Surfaces rougher than this are not traced and keep the environment's reflection; over the 0.1 of roughness below it, SSR hands over to the environment gradually, leaving no visible edge |
| `ssrMaxDistance` | `64` | How far a ray is traced, in scene units. Objects farther away do not appear in reflections |
| `ssrIterations` | `96` | Steps per ray. Too few and small objects are stepped over |
| `ssrThickness` | `0.9` | How far behind a surface a ray still counts as hitting it, in scene units. Used only when `ssrTraceMethod` is `'hierarchical'`; the default `'march'` counts a hit wherever a step lands behind the depth by no more than a step of the ray, and ignores it |
| `ssrHalfResolution` | `true` | One ray per 2×2 pixels, about a quarter of the full resolution tracing cost |
| `ssrTemporal` | `true` | Temporal accumulation |
| `ssrTemporalWeight` | `0.95` | Upper bound of the history's share, 0 to 1 |
| `ssrBRDFBias` | `0.3` | Share of the edge of the GGX distribution left unsampled, 0 to 0.95 |

In the editor these are in the **PostProcessing > SSR** group of the camera properties, named without the `ssr` prefix (**MaxDistance**, **Thickness** and so on), except that `ssrMaxRoughness` shows as **RoughnessThreshold** and `ssrIterations` as **MaxSteps**.

By symptom:

- **Reflections break up, with gaps or stripes across a reflected object**: rays passing behind the object were not counted as hits. With `ssrTraceMethod` set to `'hierarchical'`, raise `ssrThickness`. For thin objects such as poles and railings, raise `ssrIterations` as well.
- **A reflection trails a smear, or shows colors from the back of an object**: rays passing behind objects count as hits. With `ssrTraceMethod` set to `'hierarchical'`, `ssrThickness` is too large; lower it.
- **Distant objects have no reflection**: raise `ssrMaxDistance`. Scenes modelled in centimeters need `ssrMaxDistance` and `ssrThickness` scaled up to match.
- **Rough surfaces are noisy**: keep `ssrTemporal` on and turn on TAA. Raising `ssrBRDFBias` reduces the noise further, at the cost of rough reflections looking slightly sharper than they should.
- **Reflections lag behind moving objects or lighting changes, leaving ghosts**: lower `ssrTemporalWeight`. Mirrors already keep fewer frames of history than rough surfaces, so ghosting mostly shows on rough ones.
- **Mirror reflections are not sharp enough, or their edges flicker**: turn `ssrHalfResolution` off, at about four times the tracing cost.
- **Rougher surfaces should reflect objects too**: raise `ssrMaxRoughness`. The rays of a rough surface spread widely and are noisier, while its reflection is so blurred that the environment's often looks no different, which is why tracing stops at 0.55 by default.

## Limitations and Pitfalls

- **Only what is on screen is reflected.** Objects outside the image, hidden behind the foreground or behind the camera do not appear in reflections. Those places fall back to the environment's reflection, and reflections fade out near the edges of the image.
- **The scene needs an environment light.** With `scene.env.light.type` set to `'none'`, SSR does not run, without any warning. `'ibl'`, `'constant'` and `'hemisphere'` all work; rays that hit nothing take that environment's reflection.
- **Both WebGL2 and WebGPU are supported.** Firefox 161's WebGPU replays render bundles without the stencil reference, which is how SSR marks the surfaces that receive it, so SSR draws nothing in such browsers. A device capability tells; where it is missing, turn SSR off and surfaces go back to their own environment reflection:

  <<< @/../src/tut-49/main.js#caps

- **Deprecated properties**: `ssrStride`, `ssrCalcThickness`, `ssrBlurScale`, `ssrBlurDepthCutoff`, `ssrBlurKernelSize`, `ssrBlurStdDev` and `ssrRoughnessFactor` belonged to the former linear-march-and-blur implementation. Setting them has no effect any more; they can be removed from your code.
- `camera.HiZ` is no longer needed for SSR: SSR builds the depth pyramid it needs by itself.
