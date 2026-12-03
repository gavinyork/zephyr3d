# Change Log - @zephyr3d/scene

This log was last generated on Thu, 03 Dec 2026 16:52:40 GMT and should not be manually modified.

## 0.12.1
Thu, 03 Dec 2026 16:52:40 GMT

### Patches

- Fix the player requesting a baked field for every mesh in a scene field and logging a 404 for each unbaked one: the asset manifest lists the shipped fields (AssetManifest.meshSDFs), read through Engine.assetManifest.

## 0.12.0
Thu, 03 Dec 2026 11:33:36 GMT

### Minor changes

- Add a lit lighting mode to ParticleSpriteMaterial (lighting = 'lit'): the particle color is an albedo lit non-directionally by the scene lights with their shadows and by the environment and GI, so droplets, dust and smoke darken in shade and at night.

## 0.11.0
Wed, 02 Dec 2026 17:36:49 GMT

### Minor changes

- Add octahedral foliage impostors with dithered cross-fade, LOD-based baking, WebGL2 support and foliage transmission in PBR and blueprint materials.
- Add Mesh.drawDistance with per-instance GPU distance culling.
- Add RoadSpline, a spline road blended into the terrain that can fit the terrain and clear grass and foliage along it.
- Improve procedural grass with detail level chains, per-layer shadow casting, self-shadowing, ground darkening and a runtime switch.
- Time-slice sky light updates and add volumetric cloud shadow maps that also shade the atmosphere and GI.
- Draw volumetric clouds on WebGL2, generating the noise volumes and tracing the sky cache and the cloud shadow map with full-screen draws where WebGPU uses compute.
- Draw volumetric clouds by default in the scatter sky; scenes saved without a cloud mode still load with 2D clouds.
- Adapt auto exposure to absolute luminance with an exposure compensation curve and an EV100 range, and pre-expose frames with the adapted exposure.
- Add bilateral grid local exposure with highlight and shadow contrast, detail strength and a half or quarter resolution grid.
- Replace SSR with stochastic screen-space reflections: GGX-sampled rays traced through a hierarchical depth buffer, at half resolution by default, reused across neighbouring pixels and accumulated temporally; add Camera.ssrTraceMethod, Camera.ssrHalfResolution and a per-material receiveSSR switch.
- Add geometric specular antialiasing to PBR materials (specularAntiAliasing), on for new materials and off for materials saved before.

### Patches

- Improve performance of water shading, waterline and shore field updates, virtual texture page marking and filling, and GPU grass placement.
- Fix pickAsync returning the hit x coordinate instead of the distance.
- Fix loadSceneFromFile, particle burst limits, GPU pick framebuffer buildup, hidden node physics, impostor shading and other issues.
- Improve performance of the WebGPU ocean FFT by transforming each line in a single group-shared dispatch.
- Improve performance of the water foam field: step every level in one WebGPU dispatch, skip steps of no time, read the waves over each cell's footprint, read the shore field once per cell and step the coarser levels less often.
- Follow a moving sun or camera with the time-sliced volumetric cloud cache and sky lighting updates instead of rebuilding them at once, which a sun swept across the sky did every few frames; SkyRenderer.notifyCameraCut now also rebakes the sky lighting at once.
- Deprecate Camera.ssrStride, ssrCalcThickness, ssrBlurScale, ssrBlurDepthCutoff, ssrBlurKernelSize, ssrBlurStdDev, ssrRoughnessFactor and ShaderHelper.getCameraRoughnessFactor, which no longer have any effect.
- Fix GI keeping daylight after sunset: voxels are lit by the sun as dimmed by the atmosphere, and the bounce responds faster to lighting changes.
- Improve TAA stability on fine texture by reconstructing the current frame at the pixel centre, and fix small bright areas such as the physical sun flickering in bloom.
- Bloom threshold now compares against the color directly instead of its square.
- Fix GPU memory growth and WebGPU device loss when rendering several target sizes in a frame, such as a material preview beside the main view.

## 0.10.0
Fri, 06 Nov 2026 12:12:00 GMT

### Minor changes

- Add new SSS material.
- Fix incorrect computation of atmosphere, aerial perspective and height fog.
- Drop WebGL1 support, WebGL2 is the minimum.
- Add mesh levels of detail with runtime generation and GPU selection for BatchGroup instances.
- Add instanced skinned meshes, GPU animation banks and GPU culling of BatchGroup instances.
- Load KTX2 textures, compressed geometry and binary .zmsh primitives.
- Add procedural blade grass, a scene wind field and screen-space contact shadows.
- Add wireframe and LOD debug views; remove the per-mesh wireframe property.
- Add ScenePhysicsSettings: gravity, step rate and collision layers saved with a scene as its optional physicsSettings.
- Add input state polling, gamepad support and input action maps (InputActionMap), and type the input middleware arguments.
- Make camera controllers frame-rate independent with update phases, a lateupdate scene event and the onLateUpdate script hook; add FollowCameraController, a spring-arm camera with collision, chase recentering, target blending and speed-based FOV.
- Breaking: camera controller event types are no longer generic, and the per-type pointer event interfaces (IControllerPointerDownEvent etc.) are removed.
- Add the FoliageSystem node: layered scattering in a worker, density mask painting, placement on any surface and per-chunk static colliders; add terrain getHeightAt/getNormalAt/setHeights and asynchronous height read back.
- Add signed distance fields (scene.sdf, WebGPU): mesh fields baked offline to .zsdf or at run time with bakeField, streamed into a shared atlas and composited with terrain into a global SDF clipmap; materials can opt in to sampling it.
- Add probe-based dynamic global illumination (scene.gi, WebGPU): a voxel scene lit by the sun, local and rect lights and the sky, plus a multi-level DDGI probe clipmap traced through the global SDF. It feeds the environment light and the SSGI baseline and is tuned with the GIProbeHysteresis setting.
- Add volumetric clouds (sky.volumetricCloud, WebGPU): coverage-map and noise shaping, an octahedral sky cache for lighting, generated or imported noise volumes and weather maps, and debug views.
- Add shore waves (ShoreWaveGenerator): trochoid wave trains that shoal, break and swash up the beach. They are driven by a cascaded WaterlineField built from pluggable WaterlineSources (terrain or the scene SDF).
- Rework water foam: a persistent, advected WaterFoamField for breaking crests, shore surf and interaction, with Crest-style foam shading and a new default foam texture.
- Improve water rendering: FFT cascades split into non-overlapping bands sized from the wind, slopes filtered by mip footprint, reflections blurred by roughness, and interaction waves that respond to water depth. The default water TAA history share is lowered to 0.2.
- Breaking: remove the water's legacy ramp medium mode (mediumMode, scatterRampTexture, absorptionRampTexture) and the shoreline foam band properties (shoreFoam*).
- Add getEngine().pipelineCache to compile pipelines recorded in a pipeline-cache.json ahead of time.
- Add the LoadingScreen protocol, driven by LoadingProgress, for application startup.
- Add an onFixedUpdate script hook, called before each physics step.
- Add primitive triangle read back helpers and CPU access to loaded terrain heights; GPU cloth now reads only the full-detail triangles of meshes with LODs.
- Add physics data on scene nodes: SceneNode.physics (NodePhysics with RigidBody, Collider, Joint, CharacterController, Vehicle and Wheel, saved with scenes) and Scene.physicsWorld, which is provided by a physics package through setPhysicsWorldFactory. Also the afterupdate scene event and SceneNode.setWorldPose.

### Patches

- Add serializable GPU cloth component
- rework water subsurface scattering, fix foam lighting on lee slope.
- Add water interaction: a GPU height field layered over the wave generator with disturbers, obstacles and a foam trail; add WaterSurfaceSampler, BuoyancyVolume and FloatingBody
- Fix rect light LTC normalization and use float16 LTC LUT, add rect light visual tests
- Render rect light shadows as cube maps, support point/rect light transmission, fix transmission zeroed by shadow mask
- Support cube maps in deep opacity map shadows for point and rect lights
- Support cube maps in deep opacity map shadows for point and rect lights
- Fix rect light terminator shadow artifacts and black rims under constant ambient.
- Build light clusters in a compute pass with shared light batches on WebGPU.
- Terrain runtime virtual texture
- Fix SSS transmission on WebGL2 and make sky lighting deterministic; improve light clustering and fix several rendering issues.
- Warn once when a WebGPU-only feature degrades on WebGL2; Hair nodes are skipped on WebGL2 instead of failing to build their shaders.
- Fix shapes saved without level of detail settings coming back with levels of detail turned on.
- Spot lights in legacy lighting now use the same inverse square falloff as point lights, so a spot light no longer lights far brighter than a point light of the same intensity.
- Improve subsurface scattering for water.

## 0.9.27
Mon, 14 Sep 2026 20:07:40 GMT

### Patches

- Fix motion blur to streak moving objects; make the blur length configurable at runtime and fix it vanishing at a biased shutter.
- Fix the SAO rendering equation.
- Support configuring a retarget reference pose for skeletons; fix humanoid retargeting of root and pelvis displacement; correct bone namespace matching for externally retargeted poses; extend animation set and skeleton serialization.
- Add underwater effect
- Add a water caustics system
- Add directional sun in-scattering to the water body; fix the surface Fresnel floor, refraction scaling, horizon reflections and distant highlight aliasing.
- Add foam support to the Gerstner wave generator and shoreline foam driven by a Hi-Z proximity query; fix foam not being affected by lights.
- Fix water shading on folded waves; add shading debug output views

## 0.9.26
Tue, 01 Sep 2026 07:54:12 GMT

### Patches

- Post-processing chain: bloom color space and pyramid filtering, display chain moved behind the TAA resolve, TAA history clipped in tonemapped space with reduced flicker, and stale history textures on scene open.
- Fog blending corrupting backbuffer alpha on WebGL; SSGI on WebGL2 devices; OIT rendering when the screen size changes.
- Stale shader variant hash reused when a depth pass keys its programs; TransparentPass not declaring its ShadowMask read, so the mask did not outlive LightPass.
- NaN tangent frame when the screen-space UV jacobian degenerates; alpha dither noise degenerating into a static pattern.
- MetaHuman humanoid bone mapping, humanoid helper node mismatching, morph target normal blending, and selection bounds for skinned meshes with morph targets.
- MorphSourceData serialization blowing up memory when deleting GLB scene nodes; a missing resource reference failing the whole scene load.
- Performance: faster morph target updates and node transform invalidation; parallel deserialization of complex character assets.
- Attenuate direct sunlight by cloud coverage for energy conservation; add shadow normal offset bias.
- Write motion vectors for opted-in blended geometry; add a normal Y-flip parameter to standard PBR; expose the blueprint PBR output evaluation interface.
- SpringModifier / SpringSystem: serialization support, anchor offset inputs, unified solve and writeback for MultiChainSpringSystem, dual-anchor chains for JointDynamics.
- Skinning: configurable multi-bone influence import and runtime binding; duplicate SkinBinding resources merged at runtime.
- Morph target system: sparse storage with active-subset upload, configurable morph target limit and active upload limit, and a new Source GLB Morph Reference mode for prefab import.
- Automatically disable the corresponding backend PBR texture channel when a blueprint output takes it over (isMaterialTextureEnabled / hasXxxTexture); metallicRoughness supports single-channel takeover.
- Extend the blueprint material system: material instances switched to an inheritance model, Expose toggle for texture parameters, value range limits for scalar parameters, material functions with tex2D inputs, single-output returns and explicit interface ordering, plus new TextureProperty / ChannelSDFMask / MorphBlur nodes.
- Rework the skin material: per-channel, energy-conserving SkinSSS diffusion, shadow tint / scatter color, and smoothness and specular detail tuning.
- Add EyeMaterial: corneal refraction, limbal ring, pupil dilation, socket occlusion, energy conservation.
- Add HairStrandMaterial strand-based hair pipeline: Kajiya-Kay plus an optional Marschner scattering model, multiple scattering, round-strand normals and spline sampling, distance decimation LOD, and motion vector output.
- Add deep opacity map shadows for hair self-shadowing: kernel-filtered lookups, optical depth recorded so solid casters shadow correctly, and caster alpha passed to shadow implementations explicitly.
- Add hair physics simulation (TressFX solver ported in), with the TressFX license included.

## 0.9.25
Thu, 06 Aug 2026 08:52:56 GMT

### Patches

- Store terrain grass as density maps instead of per-instance data

## 0.9.24
Wed, 05 Aug 2026 08:50:14 GMT

### Patches

- fix WebGL1 reverse-Z PCF and PCSS shadows

## 0.9.23
Tue, 04 Aug 2026 10:43:23 GMT

### Patches

- Optimize SSS shadow when shadowmask is enabled
- Add reverse-z support
- use UE-style hiz tracer
- Add experimental physical lighting mode support
- Add experimental SSGI support
- support adding module to render pipeline by specifying dependent resources

## 0.9.22
Tue, 21 Jul 2026 11:48:52 GMT

### Patches

- Optimize SSS shadow when shadowmask is enabled

## 0.9.21
Mon, 20 Jul 2026 17:14:56 GMT

### Patches

- fix: ShadowMaskPass reads undeclared linearDepth after TransmissionDepth

## 0.9.20
Sun, 19 Jul 2026 16:11:50 GMT

### Patches

- Support per-target framebuffer clear colors
- Implemented dual-depth-peeling OIT
- screen-space shadow mask for Forward+ clustered lighting

## 0.9.19
Thu, 16 Jul 2026 10:58:45 GMT

### Patches

- Fix: Support bidirectional HiZ ray tracing
- Fix render graph framebuffer attachment lifetimes and model transmission depth as versioned linear depth writes

## 0.9.18
Tue, 14 Jul 2026 09:09:52 GMT

### Patches

- Fix: Serialization not working for MorphTargetGroupTrack
- Fix joint dynamics collision pushout instability
- Improve outline rendering for mtoon material

## 0.9.17
Fri, 10 Jul 2026 09:44:15 GMT

### Patches

- Fix PCSS for point light

## 0.9.16
Thu, 09 Jul 2026 06:50:05 GMT

### Patches

- Add PCSS shadow implementation
- Add specific SSS implementation for skin rendering

## 0.9.15
Mon, 06 Jul 2026 06:18:13 GMT

### Patches

- Add rendergraph profiler support

## 0.9.14
Sat, 04 Jul 2026 17:00:36 GMT

### Patches

- Resolve VRMA retargeting for split rigs

## 0.9.13
Thu, 02 Jul 2026 18:25:31 GMT

### Patches

- Change serialization default values for camera

## 0.9.12
Wed, 01 Jul 2026 16:19:34 GMT

### Patches

- Update point light attenuation calculation

## 0.9.11
Tue, 30 Jun 2026 20:07:17 GMT

### Patches

- Switch API reference from api-documenter to TypeDoc
- fix .mjs runtime bundling

## 0.9.10
Sun, 28 Jun 2026 18:17:14 GMT

### Patches

- Add animation controller

## 0.9.9
Thu, 25 Jun 2026 08:26:57 GMT

### Patches

- Fix external library not working

## 0.9.8
Wed, 24 Jun 2026 16:45:43 GMT

### Patches

- Fix ESM shadowing issue

## 0.9.7
Tue, 23 Jun 2026 16:50:23 GMT

### Patches

- Improve joint dynamics

## 0.9.6
Fri, 05 Jun 2026 10:56:10 GMT

### Patches

- Fixed otf font loading

## 0.9.5
Thu, 04 Jun 2026 07:58:17 GMT

### Patches

- Update resource management API
- Improve text rendering support

## 0.9.4
Tue, 19 May 2026 07:41:46 GMT

### Patches

- Add text rendering support

## 0.9.3
Tue, 12 May 2026 11:06:29 GMT

### Patches

- Fix raycast of torus shape
- Fix WebGL1 rendering issue

## 0.9.2
Tue, 12 May 2026 03:53:58 GMT

### Patches

- Add serialization property descriptions
- Optimize rendergraph system
- Fix instancing rendering issue

## 0.9.1
Fri, 01 May 2026 10:21:50 GMT

### Patches

- Fix instancing rendering issue

## 0.9.0
Wed, 29 Apr 2026 18:55:40 GMT

### Minor changes

- Add animation retarget support for humanoid skeleton
- Add rendergraph based renderer

### Patches

- Fix logical module id bug for remote projects

## 0.8.2
Sat, 28 Mar 2026 03:28:36 GMT

### Patches

- Fix: copying animation between models with different bind poses.

## 0.8.1
Fri, 27 Mar 2026 06:21:52 GMT

### Patches

- Supports copying animation clips at runtime

## 0.8.0
Fri, 20 Mar 2026 11:37:32 GMT

### Minor changes

- Adds IK support and a spring system for bone-chain animation

## 0.7.1
Tue, 10 Feb 2026 07:50:06 GMT

### Patches

- Optimize scene loading
- Add material node types
- Fix morph target rendering issue

## 0.7.0
Mon, 24 Nov 2025 05:23:10 GMT

### Minor changes

- Add TAA support
- Add blueprint material support

### Patches

- Fix crash due to memory leak

## 0.6.1
Mon, 04 Nov 2024 16:42:57 GMT

### Patches

- Update README.md

## 0.6.0
Mon, 04 Nov 2024 16:19:45 GMT

### Minor changes

- Add screen space reflection

## 0.5.0
Sun, 02 Jun 2024 11:21:22 GMT

### Minor changes

- Add animation blending support.

### Patches

- Add draco support for mesh loading
- Add support for PBR transmission
- Add support for morph target animation
- Support PBR iridescence
- Fixed stuttering caused by shader pool invalidation.
- Add support for GLTF extension: EXT_mesh_gpu_instancing.
- Add support for GPU based object picking.

## 0.4.0
Fri, 19 Apr 2024 18:09:58 GMT

### Minor changes

- Add support for command buffer reuse optimization

### Patches

- Improve rendering performance for geometry instancing

## 0.3.1
Fri, 22 Mar 2024 12:38:57 GMT

### Patches

- AssetManger.fetchModel() by default do not use instancing.

## 0.3.0
Tue, 19 Mar 2024 19:55:21 GMT

### Minor changes

- Add material instancing

### Patches

- Geometry instancing optimizaion

## 0.2.0
Mon, 11 Mar 2024 18:19:27 GMT

### Minor changes

- Rewrite material system

### Patches

- Update documentation

## 0.1.2
Thu, 08 Feb 2024 10:49:24 GMT

### Patches

- update rollup config

## 0.1.1
Thu, 08 Feb 2024 09:29:37 GMT

### Patches

- add README.md

## 0.1.0
Thu, 08 Feb 2024 08:12:06 GMT

_Initial release_

