# Shadow

> Code on this page is illustrative and omits imports and application setup. See the embedded
> live demos for complete runnable examples.

Shadows add depth and realism to scenes. Directional, point, spot and rect lights can all cast shadows.

## Enable shadow

Each light source can be individually configured to cast shadows or not, along with settings for shadow mode and quality parameters.

```javascript

const light = new DirectionalLight(scene);
// The castShadow property controls whether the light casts shadows
light.castShadow = true;

```

Meshes can also be configured to cast shadows or not.

```javascript

// Allow this mesh to cast shadows
// Default value is true
mesh.castShadow = true;

```

## Defaults and Bias

A light's shadow settings live on `light.shadow`. The default mode is `'pcf'`, with a 1024 shadow map, a single cascade, and a shadow distance of 2000.

A shadow map has limited resolution, so a surface easily shadows itself and shows stripes (shadow acne). Two bias settings remove it:

| Property | Default | Effect |
| --- | --- | --- |
| `depthBias` | `2.5` directional, `0.003` others | Depth offset. In shadow map texels for a directional light, a fraction of the shadow depth range for the others. Too small leaves stripes; too large detaches the shadow from the object (peter-panning) |
| `normalBias` | `1.5` | How far the receiver is pushed out along its normal, in shadow map texels. It is what removes acne at grazing angles; 1 to 4 is typical, and too much detaches contact shadows from thin geometry |
| `shadowStrength` | `1` | How dark the shadow is, from 0 (none) to 1 (fully blocked) |

**Limit**: at most 32 shadow-casting lights at once. Lights beyond that cast no shadow, with a warning in the console once.

## Contact Shadows

Shadow maps lack the resolution for the small shadows where objects touch the ground or in crevices. Screen-space contact shadows trace a short distance from each pixel towards the light to add that detail. They are set per light and off by default:

```javascript
light.castShadow = true;            // only lights that cast shadows
light.contactShadowLength = 0.05;   // trace length, a fraction of the screen height by default; 0 turns it off (default)
light.contactShadowLengthInWS = false;   // true measures the length in world units instead
light.contactShadowCastingIntensity = 1; // darkness of contact shadows, 0 to 1
```

Contact shadows are computed in the screen-space shadow mask, so they need both `camera.contactShadows` and `camera.screenSpaceShadowMask` (both on by default). They only see geometry visible on screen; objects that are hidden or off screen cast no contact shadow.

## Shadow Caching

The cascades of a directional light draw every shadow caster again each frame, yet most of them, such as terrain, buildings and trees, never move. With shadow caching on, the shadows of what stays still are kept from frame to frame, and each frame draws only:

- the objects that move;
- the parts of the cascades the view moved to;
- the surroundings of objects that changed.

The shadows look the same as without caching. They cost almost nothing while the camera holds still, and much less than without caching while it moves.

```javascript
light.castShadow = true;
light.shadow.numShadowCascades = 3;  // a single cascade works too
light.shadow.mode = 'pcf';           // 'hard' and 'pcf' only
light.shadow.shadowCaching = true;   // off by default
light.shadow.depth16 = true;         // optional: 16-bit depth, half the memory and bandwidth
```

It applies to directional lights in the `'hard'` or `'pcf'` mode, with one cascade or more, on WebGPU and WebGL2. In the editor these are the light properties **ShadowCaching** and **ShadowDepth16**; ShadowCaching is hidden when it does not apply. Each camera takes two more shadow maps, the cached one and the one rendered; several directional lights can cache at once, but all caches together stay under 150 MB (at 2048 with 4 cascades, a light takes 128 MB per camera with 32-bit depth and 64 MB with 16-bit), and a light that would exceed it renders as usual without caching. The caches of lights that no longer render shadows (cast no shadow, hidden or out of the scene) and of cameras no longer used are released after 2 seconds.

**How objects take part** is set by the node's `shadowMobility` (editor property **ShadowMobility**), for meshes, batch groups, hair, terrain and MSDF text:

| Value | Behavior |
| --- | --- |
| `'auto'` (default) | Cached while still; drawn every frame once it moves, and cached again after 100 frames without moving |
| `'static'` | Always cached; when it moves, only the surroundings of where it was and where it is are drawn again. Suits large objects that move now and then |
| `'movable'` | Drawn every frame, for objects that keep moving |

Meshes that move by themselves, such as skinned meshes, morph animations and materials displacing vertices, are drawn every frame under `'auto'`. Meshes in a batch group, foliage included, are drawn with the group and take part as the group is set; under `'auto'` the whole group is drawn every frame if one of its meshes moves by itself.

**When a cascade is drawn whole**:

- the light turns;
- the cascade changes size: the camera's field of view, aspect ratio, near or far plane, the shadow distance or the shadow map size changes. A field of view that follows a vehicle's speed redraws every frame while it speeds up or slows down;
- the camera moves far toward or away from the light at once;
- the view cuts, or moves or turns too far in one frame;
- objects that changed cover most of the cascade;
- the shadows are fitted to a scene or Shadow Region smaller than the cascade, and the fitted area changes: the region grows or shrinks with objects that move, or the camera nears its edge so that only part of it lies within the shadow distance. A fixed region wholly within the shadow distance does not cause this.

**Notes**:

- The cache keeps the level of detail each object had when it was drawn. Coming closer, the cached part still shows the coarser outline until that part is drawn again.
- Caching widens the depth range so the camera can move along the light, which costs 16-bit depth some precision. Raise `depthBias` if stripes show in the distance.

**Debugging**: **Shadow Cache** in the editor's **View** menu tints the view by how the shadow was drawn this frame: red where cached objects were drawn again, blue where only moving objects were, green where the shadow came from the cache. In code it is `camera.shadowCacheView = true`, which needs `globalThis.__ZEPHYR3D_DEBUG_VIEWS__ = true` set before the engine loads. `light.shadow.getCacheStats(camera)` returns, per cascade, the frames counted by how they were drawn (`kept`, `scrolled`, `updated`, `rebuilt`) and by why a cascade was drawn whole.

## Shadows of directional light

<div class="showcase" case="tut-16"></div>

## Shadows of point light

<div class="showcase" case="tut-17"></div>

## Shadows of spot light

<div class="showcase" case="tut-18"></div>

## Shadows of rect light

A rect light's shadow map is a cube map, as for a point light. With the `'pcss'` shadow mode the
penumbra follows the size of the rectangle: the larger the light, the softer the shadow, and the
wider it spreads with distance from the object casting it. Other modes keep the same edge
whatever the light's size.

<<< @/../src/tut-84/main.js#shadow

The example sweeps the light over pillars of different heights. Drag the size slider to watch the
penumbra grow, and switch modes to compare.

<div class="showcase" case="tut-84"></div>
