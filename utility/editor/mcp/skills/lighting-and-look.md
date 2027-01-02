---
name: lighting-and-look
description: Light a scene and make it look right through MCP (sun and other lights, shadows, sky, environment light, fog and GI, legacy vs physical units, exposure and tone mapping, camera post effects, PBR material pitfalls) and check it with clean renders and the exposure meter; read before lighting a scene or when it looks too dark, too bright, flat or wrong.
---

# Lighting and look

Tools are in the `node`, `scene`, `camera`, `material`, `mesh`, `gi` and `editor` toolsets; run them with `call_tool`. Guides (`docs_read_guide { path }`): `lighting-direct.md`, `lighting-indirect.md`, `lighting-physical.md`, `shadow-intro.md`, `sky.md`, `sdf.md`, `posteffect-tonemap.md`, `posteffect-exposure.md`, `posteffect-bloom.md`, `posteffect-ssao.md`, `posteffect-ssr.md`, `posteffect-taa.md`.

## Orient first
1. `editor_status`: `scene.sunLightNodeId`, `scene.mainCameraNodeId`, `scene.envLightType`, `device.type` (`webgpu` or `webgl2`).
2. `scene_outline` prints each light with `dir=(x, y, z)`, its world facing; `node_find { class: ["Light"] }` lists every light.
3. A new scene already has the sun (a DirectionalLight, no shadows, legacy `Intensity` 10, shining along (-1, -1, -1)), a camera, a scattering sky lighting the scene as IBL, and height fog. Adjust that sun instead of adding a second one.
4. `scene_checkpoint { label }` before a series of look changes; `scene_restore` rolls back.

## Reading and setting properties
- Lights and cameras: `node_get_property_list` / `node_get_properties` / `node_set_properties { id, properties: [{ property_name, value }] }`. Scene: the `scene_*` equivalents. Materials: the `material_*` ones with the `.zmtl` path.
- Explore with `compact: true` plus `group` or `query`, then read the few you need in full with `names`. Every result lists its `groups`.
  - Camera: `group: "PostProcessing"` (subgroups `PostProcessing/ToneMap`, `/LocalExposure`, `/Bloom`, `/TAA`, `/SSAO`, `/SSR`, `/SSGI`, ...).
  - Scene: groups `Global Illumination`, `SDF`, `HeightFog`, `VolumetricClouds`, `Rendering`. Sky, environment and cloud basics have no group: `query: "sky"`, `"env"`, `"cloud"`, `"fog"`.
  - Light shadow settings have no group: `query: "shadow"`.
- Each list entry carries the current `value`. A new DirectionalLight has `Intensity` 10, and once `CastShadow` is on, `ShadowType` `pcf`, `ShadowDepthBias` 2.5 and `ShadowNormalBias` 1.5; a new PointLight has `Range` 0 (automatic).
- Lists hold the properties of both lighting modes and of switched-off features; those of switched-off features show `inactive: true` instead of a value (the shadow settings while `CastShadow` is off). Setting one that does not apply is accepted and does nothing. Updates run in array order: put switches (`CastShadow`, `...Enabled`, `SkyType`, `FogType`, `ExposureMode`) before what depends on them.

## Lights
- `node_create { class, name?, position? }` with `DirectionalLight`, `PointLight`, `SpotLight` or `RectLight`; position matters for point, spot and rect lights only.
- Directional, spot and rect lights shine along their local -Z. Aim them with `Rotation` (Euler degrees) as `[-elevation, yaw, 0]`: direction = (-cos e·sin y, -sin e, -cos e·cos y). Yaw 0 shines toward -Z, yaw 90 toward -X; `[-90, 0, 0]` points straight down. A positive X component lights from below. `camera_look_at` accepts cameras only.
- Check the facing in `scene_outline` (`dir=`). `Rotation` reads back rounded to whole degrees, sometimes as an equivalent triple such as `[180, 90, 180]`.
- A low sun gives long shadows; a sun below the horizon turns the scattering sky to dusk or night.
- Common: `Color` (rgb 0-1), `Intensity` (legacy), `CastShadow`. Point and spot: `Range` (0 derives it from the brightness). Spot: `BeamAngle` (legacy, full cone angle in degrees) or `PhysicalInnerConeAngle` / `PhysicalOuterConeAngle` (physical, half angles in degrees). Rect: `Width`, `Height`, `Range`.

## The sun
- At most one DirectionalLight is the sun; it drives the scattering sky and cloud shadows. The first DirectionalLight becomes it, and `node_create` keeps an existing sun.
- Make another light the sun with `SunLight: true` on it, then confirm `sunLightNodeId` in `editor_status`. With no sun the sky uses a fixed default sun direction.
- `CastCloudShadows: true` on the sun gives cloud shadows (volumetric clouds only).

## Shadows (light properties)
- Set `CastShadow: true` first: shadow settings of a light that casts no shadow are not saved with the scene.
- Then `ShadowType` (`hard`, `pcf`, `pcss`, `vsm`, `esm`), `ShadowMapSize` (128-4096), `ShadowCascades` (1-4, directional), `ShadowDistance`, `ShadowStrength` (0-1), `ShadowDepthBias`, `ShadowNormalBias`.
- Shadows end at the smaller of `ShadowDistance` (default 2000) and the camera's `Far`.
- Directional shadows are spread over the bounds of the whole scene unless the light names what they cover, and the scene bounds grow in powers of two, so even a small level gets soft shadows. Name the casters: `ShadowStaticCasters` for what stays put (the level group, ground, buildings) and `ShadowDynamicCasters` for what moves (the player, physics bodies), each an array of `{ properties: { Node: node_id } }`. A node counts with every mesh under it, so one group covers a level; a node in both lists is dynamic. They are saved with the scene.
- With dynamic casters also set `ShadowRegionLimit` to the play area (`{ class: "AABB", properties: { Min: [x, y, z], Max: [x, y, z] } }`, world space), so a body falling out of the level does not stretch the shadow after it.
- `ShadowRegion`, an AABB of the same form, adds a fixed box to what the casters cover; on its own it replaces the scene bounds and must enclose what casts shadows. Null and empty lists use the scene bounds again.
- Blurry shadows over a large area: name the casters and set the limit first; then `ShadowCascades` 3-4, `ShadowMapSize` 2048, and a `ShadowDistance` no longer than the view needs. Striped self-shadowing: raise `ShadowDepthBias` / `ShadowNormalBias`. Shadows floating off their contact points: lower them.
- `ContactShadowLength` (0-0.1, a fraction of the screen height) adds short contact shadows.
- A mesh casts only while its own `CastShadow` is on (on for new meshes).

## Legacy vs physical lighting
- Scene `LightingMode`: `legacy` (default) or `physical` (experimental). Switching changes the meaning of every light, emissive and exposure value.
- Legacy: unitless `Intensity` per light; exposure is the camera's `ToneMapExposure` (a multiplier, 2^stops).
- Physical:
  - Lights: DirectionalLight `Illuminance` (lux, default 100000, a midday sun), point and spot `LuminousPower` (lm), rect `Luminance` (nit). Scene `EnvLightIntensity` (lux) applies to skybox and image skies only; scene `MetersPerUnit` sets the scale.
  - Camera exposure by `ExposureMode`: `physicalCamera` (`Aperture`, `ShutterSpeed`, `ISO`) or `ev100` (`ExposureEV100`: 15 sunny, 12 overcast, 7 lit room, -4 moonlit night; +1 is one stop darker). `ExposureCompensation` (stops, positive brightens) applies to both.
  - `Intensity`, `ToneMapExposure` and `BeamAngle` do nothing in this mode.
- Physical defaults (100000 lux sun, f/16, 1/125 s, ISO 100) expose a sunny exterior correctly. Interiors lit by lamps need a lower EV100 or auto exposure.
- Guide: `lighting-physical.md`.

## Sky, environment light, fog, GI (scene properties)
- `SkyType`: `scatter` (default; computed from the sun), `skybox`, `image`, `none`. With `scatter`: `CloudMode` (`none`, `procedural`, `volumetric`) and `AtmosphereExposure`.
- `EnvLightType`: `ibl` (default, from the sky), `hemisphere` (`AmbientUp`, `AmbientDown`), `constant` (`AmbientColor`), `none`. `EnvLightStrength` scales the ambient light in both modes; `EnvLightSpecularStrength` scales environment reflections.
- `FogType`: `height_fog` (on in new scenes) or `none`; tune it in group `HeightFog` (`HeightFogDensity`, ...).
- Local fog (a fog bank, mist in a hollow, haze in a room): `node_create { class: "LocalFogVolume" }`, a sphere of fog with a radius of 5 m times the largest node scale, works with or without `FogType`. Its fog is densest low down, thinning upwards along the node's local y: `HeightFogFalloff` (higher, thinner sooner) and `HeightFogOffset` (in radii) place it; the volume shows nothing where either `RadialFogDensity` or `HeightFogDensity` is 0. Colour with `Albedo` (lit by the sun and sky) and `Emissive`; `SortPriority` orders overlapping volumes.
- Keep fog out of a room or thin it somewhere: a `LocalFogVolume` with `Mode: "clear"`. `ClearShape: "box"` (default) is 10 m across times the node scale of each axis and turns with the node: make it end in the middle of the walls, so that `ClearFade` (0.2, inwards from its edge) is hidden in them. `ClearAmount` 1 leaves none, 0.7 leaves three tenths. It clears the height fog, volumetric or not, and local fog whose `SortPriority` is not higher than its own: raise the priority of smoke that should stay in the room. The haze of the atmosphere and clouds stay.
- GI: `GIEnabled` (WebGPU only; turns on `SDFEnabled`) needs baked mesh fields: `sdf_bake`, then `gi_stats { missing_only: true }`. Its brightness is `GIIntensity`; `EnvLightStrength` does not scale it. Screen-space alternative on the camera: `SSGIEnabled`.

## Camera: tone mapping, exposure, post effects
- Edit the active camera: the `camera.id` of `camera_get_active`. `scene_capture_view` renders with its settings.
- `ToneMapEnabled` (on), `ToneMapOperator` (`aces`, `agx`, `neutral`), `WhiteBalanceTemperature` (6500 is neutral).
- `AutoExposure` is off by default. When on, `ExposureCompensation` and `ToneMapExposure` only set where adaptation starts: change brightness with `AutoExposureBias` (stops) and bound it with `AutoExposureMinEV100` / `AutoExposureMaxEV100`.
- New cameras have local exposure on (highlight and shadow contrast 0.8). `LocalExposureShadowContrast: 1` keeps night and deep shade dark.
- Post effects, each switched by its `...Enabled` property:
  - `BloomEnabled` with `BloomThreshold` and `BloomIntensity`.
  - `TAAEnabled` (temporal anti-aliasing) or `FXAAEnabled`.
  - `SSAOEnabled` with `SSAOOcclusionRadius` in scene units: about 0.25 for people and furniture, 1-5 for buildings.
  - `SSREnabled`: needs an `EnvLightType` other than `none`, and reflects only what is on screen.
  - `SSGIEnabled`, `MotionBlurEnabled`, `ColorAdjustEnabled`.

## Materials that look wrong
- `PBRMetallicRoughnessMaterial` starts at `Metallic` 1 and `Roughness` 1. A metal has no diffuse colour, so it looks dark grey and only reflects its surroundings: set `Metallic` 0 for anything that is not bare metal.
- `OpenPBRMaterial` has the parameters of the OpenPBR Surface specification and starts as a light grey plastic: `AlbedoColor`, `BaseMetalness` and `SpecularRoughness` take the place of the three above. Use it for rough metals, which the other material darkens under lights, for the coloured edge of gold and copper (`SpecularColor`), for clay, plaster and concrete (`BaseDiffuseRoughness`), for anything under varnish or water: car paint, lacquered wood, wet stone (`CoatWeight`), and for velvet, felt, peach skin and dust (`FuzzWeight`, with `FuzzRoughness` near 0.5 for the bright rim of velvet and near 1 for an even layer of dust). `SpecularRoughnessAnisotropy` near 0.9 makes brushed metal, hair and satin, with the strokes turned by `AnisotropyDirection`; it needs a `SpecularRoughness` of 0.3 or more to be seen. `ThinFilmWeight` gives the colours of soap bubbles and oil (black `AlbedoColor`, `ThinFilmIor` 1.33 to 2, `ThinFilmThickness` 0.2 to 0.6) and of tempered steel and anodised titanium (a grey metal, `ThinFilmIor` 2.4, `ThinFilmThickness` 0.02 straw, 0.03 bronze, 0.04 purple, 0.05 blue). `TransmissionWeight` 1 makes glass, liquids and ice; `/assets/@builtins/materials/openpbr_glass.zmtl` is clear glass to clone. Set `GeometryThickness` to the thickness of the object in units of its mesh (the diameter of a ball), which bends what is behind. For window panes, light bulbs, bottles and soap bubbles turn on `GeometryThinWalled` instead: a sheet seen from both sides that bends nothing (a soap bubble also has `SpecularIor` 1, `ThinFilmWeight` 1, `ThinFilmIor` 1.33 and a `ThinFilmThickness` of 0.2 to 0.6). `SpecularRoughness` 0.3 to 0.6 frosts the glass: what touches it stays clear and what is far behind blurs. Colour it with `TransmissionColor`, and with a `TransmissionDepth` near the thickness to have thick parts deeper in colour. `TransmissionScatter` makes the inside cloudy and needs both a `TransmissionDepth` and a `GeometryThickness`: with a `TransmissionDepth` of a tenth of the thickness [0.9, 0.9, 0.9] is milk or opal glass, which glows when it is lit from behind, and with one near the thickness it is mist, ice or juice (the denser it is the more a tint deepens: keep the `TransmissionColor` of milk above 0.95); `TransmissionScatterAnisotropy` 0.5 to 0.8 lets more of the light go on through it. It does nothing in a `GeometryThinWalled` sheet: an opal lampshade is a solid ball or block with the light outside of it. `TransmissionDispersionScale` 1 adds the coloured fringes of a prism or a cut stone, seen where there are sharp edges behind the glass and the widest near its outline; a `TransmissionDispersionAbbeNumber` below 20 exaggerates them. Lights shine through glass: the rougher it is, the wider the glow around a light behind it, so a lampshade is a ball or a cylinder with `GeometryThinWalled` on and a `SpecularRoughness` of 0.5 or more around a point light that casts shadows. The shadow of glass is a shade of grey, the darker the less passes, and has no colour; this takes a light with the `ShadowType` `hard`, `pcf` or `pcss`, as `vsm` and `esm` give glass the solid shadow of anything else; global illumination goes through glass. Glass keeps `BlendMode` none and does not show other glass behind it. `CoatWeight`, `FuzzWeight`, `SpecularRoughnessAnisotropy`, `ThinFilmWeight` and `TransmissionWeight` have to be above 0 before the other properties of their group can be set.
- Mirror or chrome look: `Metallic` 1 with low `Roughness`. Nearly black: metal under `EnvLightType: none` or a dark environment.
- `AlbedoColor` is RGBA 0-1. `EmissiveColor` defaults to black, so a strength alone glows nothing: set the colour, then `EmissiveStrength` (legacy) or `EmissiveLuminance` (physical).
- `mesh_create_shape` meshes share the read-only `/assets/@builtins/materials/pbr_metallic_roughness.zmtl`. Make a material with `material_create` (or `material_clone`), edit it with `material_set_properties` and assign it with `mesh_set_material`. Editing a material changes every mesh that uses it.

## Verify the look
- `scene_capture_view { position?, target?, fov?, views?, warmup_frames? }` renders the scene alone with the active camera's settings, up to 8 poses per call. `warmup_frames` defaults to 8, max 120: raise it after moving the sun or turning on GI or clouds, which settle over many frames. Auto exposure starts fully adapted in captures.
- `camera_exposure_meter` meters the active camera's own view: aim it with `camera_look_at` first. It needs tone mapping on.
  - `scene_average.over_stops` above 0 means the view is that many stops brighter than middle grey. Correct by n stops: legacy `ToneMapExposure` / 2^n; physical `ExposureEV100` + n (ev100 mode) or `ExposureCompensation` - n; with auto exposure `AutoExposureBias` - n. Night scenes are meant to read below 0.
  - `clipped` / `crushed` are the shares of the view at white and black.
  - `grey_ball: [x, y, z]` rests an 18% grey ball on that point (not saved) and reads the light there; `grey_ball: "remove"` takes it away.
- Too dark? Check, in order:
  - the sun's `dir` in `scene_outline` (pointing up means the sun is below the horizon);
  - materials left at `Metallic` 1;
  - `EnvLightType: none`, or `EnvLightStrength` near 0;
  - legacy `Intensity` values in a physical scene;
  - a night or interior view with auto exposure off and the camera still exposed for daylight (`camera_exposure_meter` shows it).
