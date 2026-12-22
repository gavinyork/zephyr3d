# SSAO (Screen Space Ambient Occlusion)

In the creases between objects and where they touch the ground, fewer directions are open to the ambient light, so those areas should be darker. Without this occlusion objects seem to float above the floor.
`camera.SSAO` computes it from the depth prepass (GTAO, Ground Truth Ambient Occlusion) and darkens the indirect light with it during lighting.

## Minimal example

<<< @/../src/tut-29/main.js{56-57 js}

<div class="showcase" case="tut-29" style="width:600px;height:500px"></div>

`camera.SSAO = true` turns it on. The example's "AO Only" button turns on `camera.SSAODebugView`, which shows the occlusion term the lighting reads:

<<< @/../src/tut-29/main.js{69-70 js}

## Tuning and trade-offs

- `SSAOOcclusionRadius` (default `0.25`, scene units): how far the occlusion reaches. Beyond about 40% of the radius, the contribution of farther occluders fades out to 0.
  Scale it with the scene: 0.25 suits contact shadows at the scale of people and furniture, while architectural scenes need 1 to 5 (the example uses 2).
- `SSAOIntensity` (default `1`): exponent applied to the visibility. Around 2 makes the occlusion clear; below 1 lightens it.
- `SSAOBias` (default `0.05`, 0 to 1): occluders whose elevation sine is below this do not count, which removes self-occlusion blotches on low-poly curved surfaces.
- `SSAOThickness` (default `0`, 0 to 1): thin occluder compensation. Raising it darkens less behind thin occluders such as poles and foliage.
- `SSAOQuality` (default `'auto'`):

| Quality | Slices × steps per side | Resolution |
| --- | --- | --- | --- |
| `low` | 1 × 2 | Half, upsampled by depth |
| `medium` | 2 × 2 | Full |
| `high` | 3 × 3 | Full |

`auto` picks `low` when TAA is on (the frame has motion vectors), letting SSAO's own temporal accumulation average out the sampling noise that changes every frame; without TAA it picks `medium`, denoised spatially only.

