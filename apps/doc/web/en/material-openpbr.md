# OpenPBR Material

`OpenPBRMaterial` describes a surface the way the [OpenPBR Surface](https://academysoftwarefoundation.github.io/OpenPBR/) specification does: a base of metal or non-metal, covered by a coat of varnish, covered in turn by a layer of fuzz or dust. Light that one layer reflects no longer reaches the ones below it, so layers can be combined freely without the surface getting brighter with each of them.

Brushed metal, car paint, oiled wood, velvet, clay and blued steel are all this one material.

## Example

<div class="showcase" case="tut-112"></div>

The six balls are, from left to right and top to bottom, rough gold, brushed steel, clay, car paint, velvet and blued steel. Each has a slider for the property that matters the most for that kind of surface. **glTF material** replaces them with the closest settings of `PBRMetallicRoughnessMaterial`; switch back and forth to compare.

> The code below is taken from this example and leaves out the imports and the initialization of the application.

## When to Use It

`PBRMetallicRoughnessMaterial` is still the default choice: it is what importing a glTF file gives you. Use `OpenPBRMaterial` for surfaces like these:

| Surface | What changes |
| --- | --- |
| Rough metals | They no longer darken as the roughness goes up, and their color is richer |
| Gold, copper and other metals with a colored edge | The color of the edge can be set on its own |
| Clay, plaster, concrete, anything dusty | The lit side looks flatter, rather than darkening towards the edges like a plastic ball |
| Car paint, varnished wood, wet stone | The color below the varnish gets darker and richer, and a rough varnish also blurs the highlight of what is below it |
| Cloth, dust | The fuzz has a color of its own and hides the surface below it |
| Soap bubbles, oil, blued steel | The colors follow from the real thickness of the film, on metals as well |
| Glass, liquids, ice | Things behind frosted glass are sharp up close and blurred further away, and the shadow is pale. Also makes window panes, soap bubbles and milk, see [Glass and Liquids](en/material-glass.md) |

Subsurface scattering is not part of `OpenPBRMaterial`; for skin see [Skin and Subsurface Scattering](en/material-skin.md).

### Coming from the glTF Material

Color, normal and metallic-roughness maps can be used as they are. What changes are the names of the properties and a few defaults:

| `PBRMetallicRoughnessMaterial` | `OpenPBRMaterial` | Note |
| --- | --- | --- |
| `albedoColor`, `albedoTexture` | The same | |
| `metallic` (1 by default) | `baseMetalness` (0 by default) | Metals have to set it to 1 |
| `roughness` (1 by default) | `specularRoughness` (0.3 by default) | |
| `metallicRoughnessTexture` | `metalnessRoughnessTexture` | The same channels: G roughness, B metalness |
| `anisotropy`, `anisotropyDirection` | `specularRoughnessAnisotropy`, `anisotropyDirection` | No negative values: turn the direction by 90° instead |
| `clearcoat`, `clearcoatIntensity`, `clearcoatRoughnessFactor` | `coatWeight`, `coatRoughness` | On whenever `coatWeight` is above 0, with no separate switch |
| `sheen`, `sheenColorFactor`, `sheenRoughnessFactor` | `fuzzWeight`, `fuzzColor`, `fuzzRoughness` | The same |
| `iridescence`, `iridescenceFactor`, `iridescenceThicknessMax` | `thinFilmWeight`, `thinFilmThickness` | The thickness is in **micrometers**, not nanometers |
| `transmission`, `transmissionFactor` | `transmissionWeight` | On whenever it is above 0, with no separate switch |
| `thicknessFactor`, `thicknessTexture` | `geometryThickness`, `transmissionTexture` | The same channels, R for the amount of transmission and G for the thickness, in a single texture |
| `attenuationColor`, `attenuationDistance` | `transmissionColor`, `transmissionDepth` | `albedoColor` no longer tints the glass; all of its color goes into `transmissionColor` |

## The Surroundings Are Half of the Look

<<< @/../src/tut-112/main.js#environment

What metals and varnish look like is the reflection of what is around them. With a single light and no environment light they are almost black except for the highlight, and no parameter will fix that. Set up an environment with bright and dark parts first, then tune the material. See [Indirect lighting](en/lighting-indirect.md).

## The Base

### Metal

<<< @/../src/tut-112/main.js#metal

`albedoColor` is what the metal reflects when looked at straight on, `specularColor` what it reflects towards the edges. White, the default, lets the edges brighten as usual and suits most metals; darker or tinted colors give the edge of gold, copper or steel.

Values of `baseMetalness` in between only make sense for the edges of worn paint or dust, usually from a texture. A surface as a whole is either 0 or 1.

### Brushed Metal

<<< @/../src/tut-112/main.js#brushed

The highlights are drawn out along `anisotropyDirection`, which lies **across** the brush strokes: use 90 if the strokes run along the U direction of the texture. The angle is measured from the tangents of the mesh. Without tangents they are derived from the texture coordinates, so the mesh needs at least those.

With a low `specularRoughness` there is nothing to see; start from 0.3.

### Clay and Dust

<<< @/../src/tut-112/main.js#clay

With a `baseDiffuseRoughness` of 0 the lit side falls off gradually towards the shadow, like paper and plastic. Higher values make it flatter, like clay, plaster or the surface of the moon. The difference shows the most with the light behind the camera. Metals do not change.

### Highlights of Non-Metals

How much a non-metal reflects is set by `specularIor`. The default of 1.5 suits plastic, wood and stone; use 1.33 for water and 1.76 or more for gemstones. Most surfaces can leave it alone. For a surface without any highlight use `specularWeight = 0` rather than a roughness of 1.

## Thin Film

<<< @/../src/tut-112/main.js#film

`thinFilmThickness` picks the color, `thinFilmIor` how strong it is: the further it is from the index of refraction of what lies below, the stronger. The two common uses need very different values:

| Effect | Base | `thinFilmIor` | `thinFilmThickness` (micrometers) |
| --- | --- | --- | --- |
| Blued steel, anodized titanium | Gray metal | 2.4 | 0.02 straw, 0.03 bronze, 0.04 purple, 0.05 blue |
| Soap bubbles, oil, beetle shells | Black non-metal | 1.33 to 2 | 0.2 to 0.6 |

Above 0.7 the colors fade into pale pink and green. A texture that varies the thickness slowly looks far more natural than one even color.

## Coat

<<< @/../src/tut-112/main.js#coat

The coat has its own roughness and normal map. For bumps under a smooth varnish, as on car paint or varnished wood grain, give a normal map to the base only. Add a `coatNormalTexture` if the varnish itself has orange peel or raindrops.

- The color below the coat gets darker and richer by itself, because light bounces back and forth inside the varnish. That is also what happens to oiled wood and wet stone. Set `coatDarkening` to 0 to keep the original color.
- `coatColor` tints what lies below the coat while its own highlight stays white, for amber varnish or candy paint.
- A `coatWeight` in between stands for varnish that is worn off in parts, usually from a texture.

## Fuzz

<<< @/../src/tut-112/main.js#fuzz

`fuzzRoughness` sets how far the bright rim reaches in from the outline: 0.2 is a thin rim as on satin, 0.5 velvet, 1 dust that covers the whole surface evenly. Velvet is most convincing with a dark base color and bright fuzz.

## Textures

Every texture is **multiplied** with the properties it belongs to, so set those to 1, or to the largest value you need, when you add one. The textures of a layer that is off have no effect.

| Texture | Channels |
| --- | --- |
| `metalnessRoughnessTexture` | G roughness, B metalness |
| `specularColorTexture` | RGB color, A strength |
| `anisotropyTexture` | RG direction, encoded like a normal map, B strength |
| `thinFilmTexture` | R strength, G thickness |
| `coatTexture` | R coverage, G roughness |
| `coatNormalTexture` | Normal of the coat |
| `fuzzTexture` | RGB color, A roughness |

`specularColorTexture` and `fuzzTexture` store color and are loaded the default way. The others store data: load them with `linearColorSpace: true`.

## Performance

Layers that are off cost nothing. With only the base, the material costs about the same as `PBRMetallicRoughnessMaterial`; with the sun and a rect light together it is about 12% to 15% slower.

This is the GPU time each layer adds to the lighting pass, compared to the base alone, when the material fills a 2560×1440 screen. Measured on an AMD Radeon 780M integrated GPU:

| Layer | Sun and environment light | With 24 more point lights |
| --- | --- | --- |
| Base only (total time) | 1.9 ms | 4.5 ms |
| Diffuse roughness | Next to nothing | +1.4 ms |
| Anisotropy | Next to nothing | +0.6 ms |
| Fuzz | Next to nothing | +0.5 ms |
| Coat | +0.4 ms | +1.8 ms |
| Thin film (non-metal) | +0.7 ms | +4.1 ms |
| Thin film (metal) | +1.2 ms | +7.8 ms |

The cost grows with the area of the screen the surface covers and with the number of lights that reach it. **The colors of a thin film are calculated for each light**, so it is meant for small objects; do not use it on large floors or walls lit by many lights.

## Limitations

- **Do not fill every texture slot.** A shader can only use so many textures, and shadows and environment light need some as well. With all layers on and all their textures set, WebGPU is exactly at the limit and WebGL2 is beyond it, where the material stops working. If you need many layers, use properties instead of textures wherever the value is the same all over.
- **Raising a weight from 0 compiles a new shader**, which can cause a hitch the first time. To fade in a coat or dust while the application runs, start from a small value such as 0.001 rather than 0.
- **[SSR](en/posteffect-ssr.md) traces a single reflection.** On a coated surface it is that of the coat; the base below it keeps reflecting the environment map. Where the coat is partly worn off, the two are blended by its coverage.

## In the Editor

`/assets/@builtins/materials/openpbr.zmtl` is the built-in OpenPBR material. It is read-only: right-click it and choose `Create Material Instance` to create an instance in a folder of your own, and edit that. The properties have the names used above, with a capital first letter. While the weight of a layer is 0, its other properties cannot be edited.

## See Also

- [Glass and Liquids](en/material-glass.md): the transmission of the same material
- [Meshes and Materials](en/mesh-material.md): the basics of meshes, materials and textures
- [Indirect lighting](en/lighting-indirect.md): environment light and reflections
- [Skin and Subsurface Scattering](en/material-skin.md): skin and other surfaces light shines into
