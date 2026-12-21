# SSAO (Screen Space Ambient Occlusion)

In the creases between objects and where they touch the ground, fewer directions are open to the ambient light, so those areas should be darker. Without this occlusion objects seem to float above the floor.
`camera.SSAO` computes it from the depth prepass (GTAO, Ground Truth Ambient Occlusion) and darkens the indirect light with it during lighting.

## Minimal example

<<< @/../src/tut-29/main.js{56-57 js}

<div class="showcase" case="tut-29" style="width:600px;height:500px"></div>

`camera.SSAO = true` turns it on. The example's "AO Only" button turns on `camera.SSAODebugView`, which shows the occlusion term the lighting reads:

<<< @/../src/tut-29/main.js{69-70 js}

## What it darkens

The rules follow UE:

- **Environment light**: the diffuse and specular of the sky, IBL and probe GI. Specular uses a specular occlusion derived from the view angle and roughness (UE's approximation).
- **Lights casting no shadow**: also multiplied by the occlusion.
- **Lights casting shadows are not affected**: their shadows take care of occluding the direct light.

So where the sun shines directly, toggling SSAO changes almost nothing; the difference shows in the shadows and the creases. In outdoor scenes with a strong sun and weak ambient light the effect is subtle; indoors, under overcast skies or against the light it is clear.
When tuning, look at the occlusion term alone with `SSAODebugView` rather than at the final image.

A material's own occlusion map is combined with the screen-space occlusion by taking the lower of the two rather than multiplying them: both usually describe the same occlusion, and multiplying would darken it twice.
For PBR materials the result then gets a multiple-bounce compensation based on the surface albedo, so the occlusion on light surfaces does not turn grey.

## Tuning and trade-offs

- `SSAOOcclusionRadius` (default `0.25`, scene units): how far the occlusion reaches. Beyond about 40% of the radius, the contribution of farther occluders fades out to 0.
  Scale it with the scene: 0.25 suits contact shadows at the scale of people and furniture, while architectural scenes need 1 to 5 (the example uses 2).
- `SSAOIntensity` (default `1`): exponent applied to the visibility. Around 2 makes the occlusion clear; below 1 lightens it.
- `SSAOBias` (default `0.05`, 0 to 1): occluders whose elevation sine is below this do not count, which removes self-occlusion blotches on low-poly curved surfaces.
- `SSAOThickness` (default `0`, 0 to 1): thin occluder compensation. Raising it darkens less behind thin occluders such as poles and foliage.
- `SSAOQuality` (default `'auto'`):

| Quality | Slices × steps per side | Resolution | Cost on the test machine (1920×967) |
| --- | --- | --- | --- |
| `low` | 1 × 2 | Half, upsampled by depth | About 0.6 ms |
| `medium` | 2 × 2 | Full | About 2.1 ms |
| `high` | 3 × 3 | Full | More than `medium` |

`auto` picks `low` when TAA is on (the frame has motion vectors), letting SSAO's own temporal accumulation average out the sampling noise that changes every frame; without TAA it picks `medium`, denoised spatially only.

## Limitations and pitfalls

- **Inherent to screen space**: objects off screen or hidden behind the foreground cast no occlusion, and the occlusion changes slightly as the view turns.
- **Half resolution loses detail**: `low` computes one sample per 2×2 pixels, so details one pixel wide (thin grass blades, thin railings) can be missed and their occlusion looks blurry. Use `medium` when such detail matters.
- **Capability gate**: half resolution and temporal accumulation need half-float render targets (`device.getDeviceCaps().textureCaps.supportHalfFloatColorBuffer`). Without them `low` falls back to full resolution without temporal accumulation, and the noise is more visible.
- **Opaque objects only**: transparent objects do not read the screen-space occlusion.
- **Do not combine with SSGI's AO**: SSGI's own ambient occlusion (`camera.ssgiAOIntensity`) also darkens, so running both darkens twice.
- **Ground under grass**: grass blades count as solid in the depth buffer, so the ground under them is darkened.

> The SAO used before 1.0 (multiplied into the whole image, direct light included) has been replaced by GTAO, and its settings need retuning. `SSAOBlurDepthCutoff` is deprecated and has no effect.
> The earlier `SSAOScale` (a multiple of the far plane) and `SSAORadius` are removed; `SSAOOcclusionRadius` replaces both.
