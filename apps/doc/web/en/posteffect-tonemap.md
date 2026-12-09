# Tonemap

Lighting is computed in high dynamic range (HDR): lights, emissive surfaces, strong highlights and the sun itself easily go beyond the 0 to 1 a display can show. Tone mapping multiplies the scene by the exposure, applies the white balance, then compresses the brightness smoothly into the display's range with a curve, so that bright areas keep their gradation and colors do not shift. It is on by default and almost always needed.

## Minimal Setup

```javascript
camera.toneMap = true;            // default true
camera.toneMapOperator = 'agx';   // 'aces' (default) | 'agx' | 'neutral'
```

In the example below, the front row holds saturated spheres lit by the sun, the back row emissive spheres of the same hues, far brighter than the display can show. Switching curves mostly changes the colors of the back row. With the curve set to Off, colors beyond the display's range are cut at 1 channel by channel: the green and blue spheres at the back both turn cyan, and the purple one pink.

<div class="showcase" case="tut-27"></div>

The controls of the panel set these properties:

<<< @/../src/tut-27/main.js#controls

## Choosing a Curve

| Curve | Look | Suits |
| --- | --- | --- |
| `'aces'` (default) | Strong contrast; the brighter a color, the more its hue shifts towards yellow, ending in white | Realistic scenes after a filmic look |
| `'agx'` | Gentle contrast; overexposed colors fade towards white but keep their hue, so a red lamp does not turn orange-yellow | Scenes full of bright, saturated lights, fire or neon |
| `'neutral'` | Khronos PBR Neutral. Keeps material colors almost as they are up to about 80% brightness and compresses only above | Product and material views, where colors must match the textures |

The chosen curve is baked into a 32³ lookup table, so the three cost the same per pixel and can be switched at run time. In the editor this is **Operator** in the **PostProcessing > ToneMap** group of the camera properties.

## Exposure

The exposure is the factor the scene is multiplied by before the curve. Which property sets it depends on the lighting mode:

- **The default `legacy` lighting mode**: `camera.toneMapExposure`, default 1. The example's slider works in stops (EV), each doubling the last: `toneMapExposure = 2 ** ev`.
- **[Physical lighting mode](en/lighting-physical.md)**: the exposure follows from the camera's aperture, shutter speed, ISO and `exposureCompensation`; `toneMapExposure` is ignored, and the editor hides it.

With auto exposure on, in either mode, the camera's own exposure is only where adaptation starts; see [Exposure](en/posteffect-exposure.md).

## White Balance

As on a camera, `whiteBalanceTemperature` is the color temperature, in kelvin, of the light that is to show white. At its default of 6500 the image is left as it is. Set it to the temperature of the scene's main light and white objects under that light show white: a room lit by 3200 K tungsten lamps no longer looks orange at 3200. Below 6500 the image cools (towards blue); above it warms.

`whiteBalanceTint`, from -1 to 1, compensates light that is greener or more magenta than it should be, such as the green cast of fluorescent tubes: positive values add magenta to the image, negative ones green.

White balance applies to the exposed scene before the curve, as one 3×3 matrix per pixel, so it can change over time, following a day and night cycle for instance. In the editor these are **White Balance** and **Tint** in the same group.

## Limitations and Pitfalls

- White balance and `toneMapExposure` are applied by tone mapping, so they have no effect with tone mapping off. The camera exposure of physical lighting is the exception: it is applied to the lighting itself, whether tone mapping is on or not.
- Tone mapping goes with HDR rendering (`camera.HDR`, on by default). Turn tone mapping off when HDR is off.
- `camera.toneMapDither` (on by default) adds ±1 code value of dither before the 8-bit write, which removes the banding shallow gradients such as bloom halos, skies and fog otherwise show. Turn it off when comparing captures pixel by pixel, or pixel values will vary slightly from frame to frame.
