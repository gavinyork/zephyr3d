# Glass and Liquids

With `transmissionWeight` at 1, the surface of an [`OpenPBRMaterial`](en/material-openpbr.md) becomes glass or a liquid: what is behind it shows through, shifted by refraction, blurred by a rough surface and tinted according to the thickness. Window panes, frosted glass, tea, juice, milk, ice, soap bubbles and crystal are all made this way.

## Example

<div class="showcase" case="tut-113"></div>

On the upper shelf are a clear glass ball, a frosted pane and a crystal ball, on the lower one a glass of tea, an opal glass ball and a soap bubble. Each has a slider for the property that affects it the most. Behind each piece are two rows of wooden bars, one right behind it and one further back. Orbit the camera, or drag **Direction** until the light comes from behind, to see the differences more clearly.

> The code below is taken from this example, without the imports and the setup of the application.

## When to Use It

| Surface | Use |
| --- | --- |
| Glass, liquids, ice, gems, soap bubbles | The transmission of `OpenPBRMaterial`, described on this page |
| Glass that comes with a glTF model | Keep the imported `PBRMetallicRoughnessMaterial`, unless you need one of the effects below |
| Oceans, rivers, pools | [Water](en/water.md) |
| Decals, smoke, holograms and other things that only need to fade | Blending (`blendMode`), see [OIT](en/oit.md) |
| Skin, wax and other surfaces that let light through but hide what is behind them | [Skin and Subsurface Scattering](en/material-skin.md) |

Compared to the transmission of `PBRMetallicRoughnessMaterial`: things that touch frosted glass are sharp and get more blurred with distance, glass casts a pale shadow instead of a solid one, and frosted glass lights up when a light is behind it. Thin walls, cloudy insides and colored fringes are new.

## Solid or Thin-Walled

Decide this first, because it determines whether things behind the glass are shifted:

- **Solid**: things filled with glass or liquid, such as a glass ball, a drink, an ice cube or a gem. What is behind them is shifted, and the color deepens with the thickness.
- **Thin-walled**: a skin with air on both sides, such as a window pane, a light bulb or a soap bubble. Turn on `geometryThinWalled`: what is behind stays in place, and the surface is visible from both sides.

### Solid: Set the Thickness

<<< @/../src/tut-113/main.js#clear

`geometryThickness` **is 0 by default, which shows no refraction**, and the color does not change with the thickness either. This is the most common reason why a glass ball looks hollow. Set it to the typical thickness of the object along the line of sight, in units of the mesh: the diameter of a ball, the thickness of a slab, the inner diameter of the cup for a drink. It scales along with the object.

`specularIor` controls how strongly things are bent: water 1.33, ordinary glass 1.5, crystal glass 1.6, gems 1.76 and above, diamond 2.4.

### Thin-Walled: Windows and Soap Bubbles

<<< @/../src/tut-113/main.js#bubble

A soap bubble is nothing but a film, so `specularIor` is 1 and all of the reflection comes from the thin film. A window pane needs no film and keeps the default `specularIor`. For how the thickness of a film relates to its color, see [Thin Film](en/material-openpbr.md#thin-film).

A single flat sheet is enough for a window pane. There is no need to model its thickness or to change `cullMode`.

## Frosted Glass

<<< @/../src/tut-113/main.js#frosted

`specularRoughness` controls both the highlights on the surface and how blurred things behind it are. Things that touch the glass stay sharp and get more blurred the further away they are, as with the glass door of a shower. 0.1 to 0.2 looks like fogged glass, 0.35 like frosted glass, and above 0.6 only patches of color remain.

## Color

<<< @/../src/tut-113/main.js#tea

The color comes from `transmissionColor`, not from `albedoColor`, which has no effect with a transmission of 1. `transmissionDepth` controls how the color is distributed:

- **0 (the default)**: the same color everywhere, regardless of the thickness. Use it for cellophane, stained glass and thin walls.
- **Above 0**: light has to travel this far inside to become `transmissionColor`. Thin parts are paler, thick parts are deeper and the outline fades, as with drinks, bottles and gems. Smaller values give a denser color. The distance is in world units; the thickness of the object is a good starting point.

## Cloudy: Ice, Juice, Milk, Opal Glass

<<< @/../src/tut-113/main.js#opal

`transmissionScatter` makes the inside cloudy: black is perfectly clear, a dim color looks like misty ice or juice, a bright one like milk. It needs both `transmissionDepth` and `geometryThickness` to be above 0; the smaller `transmissionDepth` is, the denser it gets. With a light behind it, all of a cloudy object glows.

With `transmissionScatterAnisotropy` above 0 it looks clearer and glows more when lit from behind; 0.5 to 0.8 works for milk and ice. Below 0, the side that faces the light is whiter.

## Colored Fringes

<<< @/../src/tut-113/main.js#crystal

This splits sharp edges behind the glass into a red and a blue one. The fringes widen with the thickness and towards the outline of the object. They do not show where there are no sharp edges behind the glass, nor through frosted glass. `transmissionDispersionAbbeNumber` is the Abbe number from the data sheet of a glass: 20 to 30 for lead crystal, 55 for diamond, 64 for window glass.

## Light and Shadow

<<< @/../src/tut-113/main.js#light

- The **shadow** gets paler the more light the glass lets through. It is always grey: stained glass casts no colored shadow, and there are no caustics, the bright patches next to a wine glass.
- This needs one of the shadow modes `'hard'`, `'pcf'` and `'pcss'`. With `'vsm'` and `'esm'`, glass casts a solid shadow.
- **Lit from behind**: with a light behind frosted glass, a lampshade or opal glass, all of it lights up. This works with directional, point, spot and rect lights.
- **Dynamic global illumination**: objects with a `transmissionWeight` of 0.5 or more do not block indirect light, so a room does not get darker when its windows get panes. To choose otherwise, set the `sdfMode` of the mesh.

## Textures

| Texture | Channels |
| --- | --- |
| `transmissionTexture` | R amount of transmission, G thickness |
| `transmissionColorTexture` | RGB color, for stained glass |

Like all other textures, they are multiplied with the matching properties. `transmissionTexture` holds data, so load it with `linearColorSpace: true`.

Coat, fuzz and thin film all work on top of glass; for a dusty window, for instance, use `fuzzWeight`.

## TAA

Refraction magnifies what is behind the glass, so without anti-aliasing its edges tend to flicker. Before it draws the glass, the engine runs [TAA](en/posteffect-taa.md) on the scene behind it. Turning on `camera.TAA` is therefore recommended for scenes with glass; nothing else needs to be set.

## Performance

Without `transmissionWeight` there is no cost at all.

Once the first piece of glass is visible, the engine has to keep a copy of the scene behind it and a chain of smaller versions of that copy. It pays for this once, no matter how many pieces there are, and shares the copy with water and with glass made with `PBRMetallicRoughnessMaterial`. At 2560×1440 on an AMD Radeon 780M integrated GPU this takes about 1 ms. With TAA, which then has to run one more time, it is about 4 ms, and more when the glass is spread over more of the screen.

Beyond that, the cost grows with the area the glass covers on screen. For the same area, compared to glass made with `PBRMetallicRoughnessMaterial`:

| Glass | Cost per pixel |
| --- | --- |
| Glass made with `PBRMetallicRoughnessMaterial` | 1 |
| Clear, thin-walled or colored | about 1.25 |
| Frosted | about 1.5 |
| Cloudy | about 1.4 to 1.8 |
| Colored fringes | about 1.4 to 1.8, the upper end when frosted |

Measured on an AMD Radeon 780M integrated GPU, with sunlight only. For large glass facades, prefer clear or thin-walled glass over frosted glass, and leave the colored fringes off.

## Limits

- **Glass does not show other glass behind it.** Each piece only shows the opaque things behind it; water and blended materials do not show through either. Make a glass of tea a single object, as in the example: with the cup and the tea as two pieces of glass, the tea does not show through the cup.
- **The view inside a glass ball is not upside down**, because the thickness is a number you set rather than measured from the shape.
- **Only what is on screen can be seen.** Where refraction leads off the screen or to something hidden by another object, the view smoothly returns to the unshifted one.
- **With [SSR](en/posteffect-ssr.md), smooth surfaces have no reflections when seen through glass**, and polished metal turns black, because the glass shows the scene before SSR has added its reflections. Turn off `receiveSSR` on metals and mirrors that are often seen through glass, so that they reflect the environment instead.
- Glass itself reflects only the environment map and does not receive SSR.
- **Cloudy glass is derived for round objects.** Flat slabs look too bright from shallow angles. What lights it from behind are lights and the environment, not emissive objects behind it.
- Thin walls can be neither cloudy nor show colored fringes. For an opal glass lampshade, use a solid object with the light outside of it.

## In the Editor

`/assets/@builtins/materials/openpbr_glass.zmtl` is the built-in glass material. As with the built-in OpenPBR material, create a material instance first and edit that. Any other `OpenPBRMaterial` also shows the remaining glass properties once **TransmissionWeight** is above 0.

## See Also

- [OpenPBR Material](en/material-openpbr.md): base, coat, fuzz and thin film
- [Water](en/water.md): surfaces with waves
- [Anti-aliasing](en/shadow-aa.md): choosing a shadow mode
