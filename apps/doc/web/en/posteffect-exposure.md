# Exposure

The exposure the scene is multiplied by before tone mapping decides how bright the image is overall. A fixed exposure only suits scenes whose brightness barely changes: as the sun sets, as the camera walks indoors, as night falls, the image goes dark or burns out.
**Auto exposure** keeps measuring the brightness of the view and adapts to it, as eyes and cameras do. **Local exposure** handles large contrasts within one image, such as a bright sky behind a foreground in shade.
Both happen in [tone mapping](en/posteffect-tonemap.md).

## Example

Below is a small square in physical lighting mode, the sun behind the houses and the camera facing it. **Noon**, **Sunset** and **Night** move the sun there at once, and the exposure can be seen catching up: quickly towards bright, slowly towards dark. With **Enabled** (auto exposure) off, the image keeps the camera's own exposure, the Sunny 16 of a sunny midday, so it goes dark soon after sunset and only the street lamps show at night.

<div class="showcase" case="tut-96"></div>

Auto exposure is best used with physical lighting, for the reason given under "Two Modes" below:

<<< @/../src/tut-96/main.js#physical

## Auto Exposure

<<< @/../src/tut-96/main.js#auto

Every frame, the average log luminance of the view is measured, centre-weighted, and the exposure moves towards the one it calls for. `autoExposureSpeedUp` (default 3) and `autoExposureSpeedDown` (default 1) are how fast it adapts as the view gets brighter and darker, as exponential rates per second: 3 covers 95% of a change in a second, 1 covers 63%. As with eyes, adapting from dark to bright is quicker than from bright to dark.

With auto exposure on, the camera's own exposure no longer changes the image and only starts the adaptation: the aperture, shutter speed, ISO and `exposureCompensation` in physical mode, `toneMapExposure` in legacy mode. To brighten or darken the result overall, use `autoExposureBias` instead (in stops, positive brightens).

### Two Modes

| `autoExposureMode` | How bright a view comes out |
| --- | --- |
| `'perceptual'` (default) | As eyes see it: the lower a view's absolute brightness, the darker it looks, and a sunny day looks brighter than an office. The compensation curve is applied on top |
| `'curve'` | Every view is first brought to the same middle grey, and only the compensation curve tells bright from dark; without a curve, every view looks equally bright |

`'perceptual'` relies on physical units (cd/m²). In legacy mode the scene's brightness is not a physical quantity, so `'perceptual'` falls back to bringing every view to middle grey, without the compensation curve. `'curve'` still applies its curve in legacy mode, but the EV100 on its horizontal axis is then derived from legacy values and means nothing physical; it can only be tuned by trial.

### Compensation Curve

`autoExposureCurve` sets how many stops to add or take off for how bright the view is. Its horizontal axis is the EV100 of the view's average brightness, from -10 (a starlit night) to 20 (bright sun); its vertical axis is in stops, positive brightening. For reference: a sunny day is about 15, a dim room about 3, a moonlit night about -4.

A new camera comes with the default curve, `Tonemap.createDefaultAutoExposureCurve()`: views from EV100 8 up (bright interiors to daylight) are left as they are, dimmer ones darkened progressively, by 2 stops at deep dusk (-5) and 5 at a starlit night (-10). Eyes do not adapt all the way in the dark, and only darkened does a night look like a night. **Night curve** in the example switches between this default curve and `null` (no compensation).

A curve of your own is an `Interpolator` from `@zephyr3d/base`, from EV100 to stops, its points in order:

```javascript
import { Interpolator } from '@zephyr3d/base';

// Darken below dusk harder than the default curve does
camera.autoExposureCurve = new Interpolator(
  'linear',
  'number',
  new Float32Array([-10, -4, 6, 20]),
  new Float32Array([-6, -3, 0, 0])
);
```

In the editor, drag the points of the curve in its curve editor (the camera property **Curve**).

### Adaptation Range

`autoExposureMinEV100` (default -10) and `autoExposureMaxEV100` (default 20) bound the adaptation. A view darker than the lower bound is exposed as if it were that bright and looks darker; a view brighter than the upper bound is exposed as the upper bound and looks brighter. Raise the lower bound to keep nights and caves dark; lower the upper bound to let snow and glare stay dazzling.

### Camera Cuts

After a cut, such as a teleport, a switch of camera or a newly loaded scene, call `camera.resetAutoExposure()`: the next frame takes the exposure of the new view at once instead of adapting to it.

## Local Exposure

<<< @/../src/tut-96/main.js#local

A global exposure is a single value. In backlit views, at sunset, or looking out of a window from inside, bright and dark regions lie several stops apart, and no one exposure suits both: exposed for the average, the sky burns out to white and the shade turns black.

Local exposure splits the brightness of every pixel in two: the overall brightness of the region around it (the base) and the detail within that region. The base is pulled towards the mid level and the detail added back as it was, so large bright regions are brought down and large dark ones lifted while the contrast of textures and outlines stays. The regions come from a bilateral grid, which keeps the boundaries between bright and dark regions sharp. The mid level is the one auto exposure aims at when it is on, middle grey at the current exposure otherwise.

**New cameras have local exposure on**, with both contrasts at 0.8. Scenes saved before the feature existed load with both at 1, that is off. With both contrasts and `localExposureDetailStrength` at 1, local exposure does not run and costs nothing. It does not depend on auto exposure and works without it.

| Property | Default | What it does |
| --- | --- | --- |
| `localExposureHighlightContrast` | `0.8` | How much of the brightness of large bright regions is kept: 1 keeps all of it, lower values bring them down towards the mid level |
| `localExposureShadowContrast` | `0.8` | How much of the darkness of large dark regions is kept: lower values lift them. Set it to 1 to keep nights and caves dark |
| `localExposureDetailStrength` | `1` | Contrast of the detail within regions: above 1 crisper, below 1 softer |
| `localExposureBlurredLuminanceBlend` | `0.6` | Share of a wide blur in telling regions apart: higher values give softer, wider transitions between regions but can leave halos along bright and dark edges, lower values follow edges closely |
| `localExposureBlurredLuminanceKernelSizePercent` | `50` | Diameter of the wide blur, in percent of the view's width |
| `localExposureMiddleGreyBias` | `0` | Shift of the level regions are pulled towards, in stops; positive brightens overall |
| `localExposureHighlightThreshold` / `localExposureShadowThreshold` | `0` | Stops above and below the mid level left as they are |
| `localExposureHighlightThresholdStrength` / `localExposureShadowThresholdStrength` | `1` | How suddenly the adjustment starts past its threshold: 1 at once, lower values ease in |
| `localExposureResolution` | `'quarter'` | Resolution the view is read at. A grid cell covers 256×256 pixels at `'quarter'` and 128×128 at `'half'`: `'quarter'` costs about a quarter as much, `'half'` follows the outlines of bright and dark regions more closely |

Tuning advice:

- Start from the default 0.8. Contrasts pushed too low flatten the image into grey, like an overprocessed HDR photograph.
- To hold back the sky without lifting the shade, keep `localExposureShadowContrast` at 1.
- If halos show along bright and dark boundaries, such as a roofline against the sky, lower `localExposureBlurredLuminanceBlend` or switch to `'half'`.

## In the Editor

Auto exposure is in the **PostProcessing > ToneMap** group of the camera properties: **Auto Exposure**, **Mode**, **Min EV100**, **Max EV100**, **Bias (EV)**, **Curve**, **Speed To Bright** and **Speed To Dark**. The exposure compensation of physical mode, `exposureCompensation`, is in the same group as **Compensation (EV)**.

Local exposure is in the **PostProcessing > LocalExposure** group, its properties named after the table above, such as **Highlight Contrast**, **Shadow Contrast** and **Resolution**.

## Limitations and Pitfalls

- Both need tone mapping on and a device that renders to half float textures: every WebGPU device does, on WebGL2 check `textureCaps.supportHalfFloatColorBuffer`. Otherwise they are off without a warning and the image keeps the camera's own exposure. The example checks for it:

  <<< @/../src/tut-96/main.js#caps

- Auto exposure brightens everything in the dark along with the view. If bright patches or noise show up in a dark scene where they should not, turn auto exposure off first to see whether the lighting itself is at fault, such as light left over while global illumination has not converged yet.
- With auto exposure on, neither `exposureCompensation` nor `toneMapExposure` changes the image; adjust the overall brightness with `autoExposureBias` instead.
