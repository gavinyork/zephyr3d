# Fog

Fog lets distant objects sink into their surroundings, which tells how deep a space is and what the weather is like. The engine has three layers of it, which work together:

- **Height fog** covers the whole scene and thins out upwards. It is on in new scenes and costs little.
- **Volumetric fog** replaces the height fog near the camera with fog that is really lit: shafts of sunlight, a glow around lamps, and the shadows of objects falling through it.
- **Local fog volumes** are patches of fog placed in the scene or, the other way round, spaces without any.

In the example below a forest lies in volumetric fog, there is none inside the cabin, and a puff of steam stays over the pot. The buttons at the top left change how much fog there is indoors; drag to look around:

<div class="showcase" case="tut-106"></div>

## Fog over the whole scene

<<< @/../src/tut-106/main.js#fog

`heightFogDensity` is how thick the fog is at the height `heightFogStartHeight`, and `heightFogFalloff` how quickly it thins out above: high values keep it close to the ground, low values veil the whole picture, and 0 makes it equally thick everywhere.

`volumetricFog` reaches as far as `volumetricFogViewDistance` (60 by default); beyond, the height fog takes over without a seam. A longer distance spreads the same amount of work over a longer range, so the light shafts nearby get coarser. Set it to how far the shafts should be seen, not to the size of the scene.

The shafts come from the shadows of the directional light, so the sun needs `castShadow`, with what blocks it registered in its shadow region. The higher `volumetricFogScatteringDistribution`, the brighter the fog looking towards the light: to bring out the shafts, raise this rather than the density.

## Local fog

A `LocalFogVolume` is a scene node. By default it is a sphere of fog, with a radius of 5 meters at scale 1:

<<< @/../src/tut-106/main.js#steam

Its fog has two parts: `radialFogExtinction` thins out from the centre of the sphere, `heightFogExtinction` from the bottom upwards, and it only shows while both are above 0. For mist lying on the ground raise `heightFogFalloff` and move its surface with `heightFogOffset`; for a puff of smoke lower the falloff, as here.

Local fog does not depend on the fog of the scene: it is drawn with `fogType` set to `'none'` too.

## Keeping fog out of a room

Height fog does not know what is indoors and reaches into every room. A `LocalFogVolume` whose `mode` is `'clear'` takes fog out of the scene instead:

<<< @/../src/tut-106/main.js#clear

The space it clears is a box, 10 meters across at scale 1. Each axis scales on its own and the box can be turned, so it fits a room. `clearShape = 'sphere'` makes it a sphere, for places without walls such as the surroundings of a campfire.

**Let the box end in the middle of the walls.** From its edge inwards, the fog thins out over the distance `clearFade`. With the edge in the middle of the walls and a fade of half their thickness, all of that is hidden inside them: the room is entirely clear, and the fog right outside the walls is not touched. Where the edge is out in the open there is nothing to hide it, so give `clearFade` a few meters, or the fog visibly ends at a border.

`clearAmount` is how much is taken away:

<<< @/../src/tut-106/main.js#amount

Values below 1 leave a thin haze indoors. It is a share of the fog rather than a fixed density, so the fog gets thinner to the same degree high up and low down.

### Which fog is cleared

A clearing volume works on the height fog, volumetric or not, and on the local fog whose `fogSortPriority` is not higher than its own. The steam in the example stays because its priority is 1 and that of the room 0. Do the same for any fog that belongs indoors, such as smoke from a fireplace or dry ice on a stage.

The blue haze the atmosphere puts over distant objects, clouds and murky water are not fog in this sense and stay as they are.

## Limits and cost

- Volumetric fog is for perspective cameras only and needs half float render targets. On a WebGL2 device without them only the height fog is drawn; local fog and clearing work as before.
- Volumetric fog is worked out in large cells of the screen, 16×16 pixels with `volumetricFogQuality` set to `'high'` and 8×8 with `'epic'`. Light shafts and the borders of fog are soft for that reason and show no shapes finer than a cell; `'epic'` makes them sharper at several times the cost.
- A view draws 32 local fog volumes at most, those that add and those that clear fog together. Past that, the volumes adding fog with the lowest priority and the longest distance are left out first.
- Clearing changes the fog you see, not the light: the ambient light from the sky stays the same, and how bright a room is still depends on lights and shadows.

## In the editor

**Add → Local Fog Volume** adds a patch of fog, **Add → Fog Clearing Volume** a space without any. Both are the same kind of node, and **Mode** in the inspector switches between them at any time.

A clearing volume is drawn as an orange wireframe, with a darker one inside where its fade ends. The scale tool changes one axis of a box at a time, while a sphere always scales as a whole. **View → Show Local Fog Volumes** hides the wireframes when they are in the way.

The fog of the whole scene is set on the root node of the scene, with **FogType** and the group **HeightFog**, which also has the switch for the volumetric fog.
