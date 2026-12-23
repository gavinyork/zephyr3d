# Change Log - @zephyr3d/scene

This log was last generated on Wed, 23 Dec 2026 11:45:36 GMT and should not be manually modified.

## 0.14.0
Wed, 23 Dec 2026 11:45:36 GMT

### Minor changes

- New scene GI setting GIScreenResolve (SceneGI.screenResolve: off, half or full; default half) that lowers the cost of GI on opaque surfaces, most of all where they are expensive to shade or drawn over each other. Off keeps the previous behaviour.
- The scatter sky has a new cloud mode, none, that draws a clear sky (SkyRenderer.cloudMode, CloudMode in the editor).
- Auto exposure now uses centre-weighted histogram metering that leaves out the darkest and brightest parts of the view, set by the new camera properties autoExposureLowPercent and autoExposureHighPercent, so dark corners, lights and sky sway it less; some views may settle at a different exposure than before. In physical lighting the manual exposure can now be set as an EV100 value with Camera.exposureMode 'ev100' and Camera.exposureEV100, besides the default 'physicalCamera' mode with aperture, shutter time and ISO. New Camera.meterExposureAsync measures the luminance of the view to judge its exposure by, and tonemapDisplayGrey gives the display value of a grey through a tone mapping curve.

### Patches

- Fixed GI converging in patches after a lighting change of the whole scene, such as the sun setting or the sky dimming. The GI probe stats now report such changes (lightingChange).
- Lower GI cost for SSGI when GIScreenResolve is on, and for particles, MToon and water with ground foam.
- Fixed water reflecting the height fog of a night sky far too bright.
- Fixed a bright line along the waterline in water reflections.
- Fixed a dark ring with coloured fringes on walls around bright windows and openings when GIScreenResolve is half or full.
- Fixed GI letting sunlight through thin roofs and walls, which lit interiors with a bright band along the ceiling and the top of the walls.

## 0.13.0
Tue, 22 Dec 2026 17:25:49 GMT

### Minor changes

- Add AppOptions.deviceProfile, passed to the device so it stands in for another browser, for example to record the pipelines that browser uses.
- Add a description option to scriptProp, explaining what a runtime script parameter means; the editor shows it as a tooltip on the parameter name.
- Add FollowCameraOptions.chaseTurnFollow: in chase mode the camera turns along with the target's smoothed turn rate, so it stays behind a fast-turning vehicle instead of trailing it; 0 by default.
- Add Scene.terrains, the terrains attached under the root in the order they were attached, and Scene.getTerrain(x, z), the first attached terrain whose region holds a position, else the first one. Water and the scene distance field take their terrain from these instead of searching the scene; with several terrains the shore waves, the interaction depth and the global distance field follow the terrain under the camera, and water tiles are hidden by any terrain.
- Name the GPU commands of the render graph, its passes and subpasses, RenderGraphExecutor.profileScope and each directional shadow cascade with debug groups when the device's debugGroupsEnabled is set.
- Sample the probe volume once for both the irradiance and the sky specular occlusion of a PBR surface, rather than once for each: the two read the same probes with the same weights. EnvironmentLighting.getIrradiance() takes the probe irradiance a caller has sampled already as an optional last parameter.
- Add Camera.toneMapOperator ('aces', 'agx' or 'neutral', with Tonemap.operator and the ToneMapOperator type) and a white balance, Camera.whiteBalanceTemperature and Camera.whiteBalanceTint. The tone mapping curve is baked into a 32³ lookup table when the operator changes, so every operator costs the same per pixel; the white balance adapts the exposed scene from the white of a colour temperature and tint to daylight before the curve. Perceptual auto exposure aims through the chosen operator, so a view keeps about the same brightness across them.
- Add Camera.resolutionScale (0.25 to 1, default 1): the scene and the post effects ahead of TAA render at that fraction of the output resolution, and TAA reconstructs the full resolution from the jittered frames into a history at the output size, with a longer jitter cycle and thin features kept that the reduced samples miss in some frames; without TAA the image is scaled up bilinearly. The effects after TAA run at the output size, those depth testing against the scene through an upscaled copy of its depth. Adds DrawContext.outputWidth/outputHeight, PostEffectSetupContext.inputWidth/inputHeight and AbstractPostEffect.upscales().
- With TAA and a Camera.resolutionScale below 1, material textures are sampled with a mip bias of log2(scale), in standard and blueprint materials, terrain detail maps and virtual textures, and impostors, so they keep the detail of the output resolution rather than of the rendered pixels. Adds ShaderHelper.getTextureMipBias, getMipBias and sampleMaterialTexture.
- Add Camera.measureVisibilityAsync and the ObjectVisibilityStats type, a diagnostic telling how much of what a camera draws is hidden behind other geometry from a full resolution object id pass, and RenderGraphExecutor.getDefaultProfilingOptions.
- Add SceneGI.diffuseColorBoost (1 to 4, default 1, the GIDiffuseColorBoost scene property in the editor): the surface colours used for bounced light have their luminance raised to the power 1 / boost with the hue kept and held under 1, so dark or saturated materials such as grass and soil throw more coloured light onto their surroundings. Direct lighting is unchanged, and the default leaves existing scenes as they were.
- Add River nodes: water whose surface is built along its RiverSpline children, each a smooth course through RiverControlPoints from the source downstream whose heights are the water level. Width, depth and speed follow from the flow: RiverSpline.sourceFlow (m³/s, default 0.5) adds up downstream where a course flows into another, the width is River.widthCoefficient (default 3) times the square root of the flow, and the depth and speed come from Manning's formula with River.roughness (default 0.04) and the slope; a point can set its own width, depth or speed. Tributaries end on their outlet's surface and join it without a seam. A flow map drawn from the courses carries the waves, the foam and its texture downstream, faster midstream than at the banks (River.flowEdgeSpeed, default 0.6, and River.flowPeriod, default 2 s). The river foams in drifting clumps where it runs rapid (whitewaterFoam) or meets a tributary (confluenceFoam), and steadily against rocks and other static geometry standing in it (obstacleFoam, found in the scene's distance field, WebGPU only). River.getFlowVelocity gives the current on the CPU. RiverProfile and fitRiverProfile are exported for tools that fit the water levels to the ground, with River.maxSlope (default 0.1) capping the fall.
- Water with a surfaceMesh can slope: set Water.restSurface (Rest Surface in the editor) to 'mesh' and the mesh's own heights become the still water, with the waves raised over it, for gentle slopes up to about 15%. The default 'level' keeps the mesh as a plane at the node's height, so existing water is unchanged. Shore waves, wall foam and caustics, which work from one level, are off on a sloped surface. Water gains getRestHeight, slopedSurface, getFlowVelocity and setSurfaceMesh, and containsXZ is now public.
- WaterDisturbers now displace the water surface instead of pushing it: something that comes to rest lets the water settle rather than sinking on, and something faster than the waves leaves a wake behind it rather than a trench or ridge that keeps growing. The interaction field also drifts downstream with a river's flow, so a stone holding still in the current trails a V-shaped wake. WaterDisturber.strength (Strength in the editor) is now how far the fully submerged shape presses the surface down and its default rises from 0.15 to 0.5; disturbers left at the default pick up the new one, but strengths set by hand need raising about threefold.
- FloatingBody can drift with a current and run aground: set waterVelocity each frame, for instance from WaterSurfaceSampler.sampleVelocity at the body's position, and the water drags the body towards it; give it ground, a GroundHeightFn such as (x, z) => terrain.getHeightAt(x, z), and the hull rests and slides on it with groundFriction (default 0.5), so a body touches bottom in shallow water and stops on a bank. Bodies that set neither behave as before.
- Add SceneGI.screenResolve ('off', 'half' or 'full', type GIScreenResolve, default 'half', the GIScreenResolve scene property in the editor). Opaque surfaces no longer walk the GI probes as they are shaded: the probes are resolved once per pixel of the depth prepass ahead of the light pass into L1 spherical harmonics, which the light pass evaluates at the shaded normal, so normal maps still shape the bounced light; 'half' resolves every other pixel in each direction and upsamples by depth. This saves the walk on every overdrawn fragment and pays off most where surfaces are expensive to shade. Transparent surfaces still walk the probes. Each camera holds about 10 MB of resolve targets at 1920×1080 at 'half' (41 MB at 'full'). Existing scenes with GI enabled take the 'half' default, which can change their bounced light slightly; set it to 'off' for the previous result. WebGPU only, like the probe GI. SSGI now takes its probe baseline from the resolve, so it matches the bounced light the light pass used.
- Probe GI follows a lighting change of the whole scene, such as the sun setting or the sky dimming, as one instead of converging in patches: while the brightness the probes hold lags what they recently traced by more than 0.1 stops, every probe update keeps less of its previous value, down to a hysteresis of 0.5 at 1 stop, returning to SceneGI.probeHysteresis as the scene settles. The faster update a single probe takes when its own light changes now ramps in between 2 and 4 stops rather than switching on at 2, so neighbouring probes no longer split into fast and slow ones. The measured change is reported as ProbeVolumeStats.lightingChange, in SceneGI.getStats() and the gi_stats editor tool.
- Add the 'none' cloud mode (CloudMode, SkyRenderer.cloudMode, None in the CloudMode scene property): the scatter sky is drawn clear, with no clouds in the sky or in the environment lighting baked from it, no cloud shadows and none of the clouds' cost. The default stays 'volumetric', so existing scenes are unchanged.
- Add an aerial perspective virtual distance to the scatter sky: SkyRenderer.aerialPerspectiveHorizontalScale (AerialPerspectiveHorizontalScale, default 1) hazes surfaces as if they were that many times farther away, so the hills of a small scene fade into the sky colour like distant mountains while the sky and clouds stay unchanged, and SkyRenderer.aerialPerspectiveStretchHeight (default 2000 atmosphere meters) is the altitude rising lines of sight level off towards. Existing scenes are unchanged.
- Screen-space reflections traced with the default fixed-step method (Camera.ssrTraceMethod 'march') no longer fade a hit by the step it is found at, nor test it against Camera.ssrThickness; together these turned down most hits on distant geometry, so existing scenes now show fuller reflections of distant objects and at grazing angles, on water too. ssrThickness is read only by the 'hierarchical' method, and the editor shows Thickness only for it.
- Add IMixinLight.receivesCloudShadow(), which a lit material short of texture units can override to leave out the volumetric cloud shadow, and ShaderHelper.getPrevSceneColorTexture() and getPrevSceneColorScale(), which give materials drawn over the scene color copy the last frame's TAA output (WebGPU, TAA on).
- Add Camera.TAAMipBias (Mip Bias in the TAA group, -2 to 0, default 0), a mip bias added to material textures while TAA is on, on top of that of a reduced resolutionScale, so textures keep the detail the accumulation filters itself; lower values bring more shimmer for TAA to average out. Existing scenes are unchanged.
- ColorAdjust contrast (Camera.colorAdjustContrast) now pivots on sRGB-encoded 0.5, close to mid-grey, rather than on linear 0.5, so raising it no longer darkens nearly the whole frame or clips shadows and the sky to black. With tone mapping on, the colour adjustment runs in the tone mapping pass instead of a pass of its own (about 1.3 ms of GPU time saved in a large scene), and its sharpening (Camera.colorAdjustSharpen) works on the HDR colour before the curve, leaving edges against content much brighter than display white unsharpened instead of ringing around them. Scenes with a contrast other than 1 or with sharpening look somewhat different and may need retuning.
- Add MToonMaterial.distantDetailBoost and distantDetailStart (DistantDetailBoost and DistantDetailStart in the editor) to keep blended layers such as eyelines, irises and their highlights legible once they shrink to a few pixels on screen: past the pixel footprint distantDetailStart every doubling of the footprint makes the dark parts of the layer more opaque and fades its bright parts, by distantDetailBoost. distantDetailBoost is 0 by default, so existing materials are unchanged.
- Loading a model leaves out the joint dynamics springs whose motion changes nothing on screen, typically chains of bones no drawn vertex is weighted to, which only cost simulation time; ModelFetchOptions.skipUnusedJointDynamics and the new last parameter of SharedModel.createSceneNode keep them (both default true). Springs listing the same collider share one collider node, and a spring whose bones belong to several skins is simulated once rather than once per skin.
- Joint dynamics run the collision broad phase by default: ControllerConfig.enableBroadPhase (Broad Phase in the JointDynamics settings) now defaults to true for new systems and imported VRM springs; it only skips collider tests that cannot hit, so the motion is unchanged. Saved joint dynamics keep the value they were saved with.
- Spring bones (JointDynamics, VRM spring bones included) take about half the CPU time and allocate next to nothing per frame: colliders out of reach are passed over with one bounds test, world transforms are decomposed once per move however many springs read them, zero-strength constraints are skipped, and a bone's world pose is written with one change notification through the new optional TransformAccess.setWorldPose; the TransformAccess getters take an optional out object. In a meadow scene this took the simulation from 5.2 to 2.8 ms per frame. ColliderRW no longer has worldToLocal, localBoundsMin and localBoundsMax, which nothing read.
- Add Scene.whenAssetsLoaded(), which resolves once the assets nodes load for themselves after the scene file is read, such as the prefabs, models and impostors of foliage layers. ResourceManager.loadScene waits for it, so these assets are recorded in the preload lists of builds and foliage shows from the scene's first frame instead of popping in. Loading a scene also keeps the children of each node in their saved order, where a prefab instance that finished loading late used to end up after its siblings.
- Add SceneFileOptions.embeddedDir, taken by ResourceManager.saveScene and loadScene, which writes and reads the scene's embedded files (terrain maps, foliage instances, road terrain bases) in that directory so a snapshot can be kept without touching the live files, and ResourceManager.resolveEmbeddedPath and readEmbeddedFile for custom serializers. Add SceneNode.siblingIndex, the node's position among its parent's children, which moves the node within the same parent when set.
- RenderQueueItem.sortDistance is deprecated and always 0, since nothing read it and working it out cost every queued item a distance to the camera. Drawable.getSortDistance of graph nodes now returns the squared distance to the camera; it multiplied the vertical and depth terms together instead of adding them.
- Blade grass is lit by the GI probe volume once per blade, in a compute pass after the blades are placed, instead of each fragment walking the probes; the indirect light is taken at the middle of each blade, and blades no longer show water caustics. Add MeshMaterial.getProbeSample, through which a material hands the lighting a probe sample read ahead of its fragments, and make EnvProbeSample public.
- Add ShadowMapper.shadowCaching (ShadowCaching on directional lights): the cascades keep what static casters draw from frame to frame and redraw only the casters that move, bringing back the cached map only where those were drawn the frame before; SceneNode.shadowMobility (ShadowMobility: auto, static or movable) sets how each caster takes part. Off by default.
- Add ShadowMapper.depth16 (ShadowDepth16): the shadow map stores depth in 16 bits instead of 32, halving its memory and the bandwidth drawing and caching it use, at some cost in depth precision. Off by default.
- Shadow caching also works for directional lights with a single cascade and for shadows fitted to a shadow region, which are clamped as without caching. Add ShadowMapper.getCacheStats(camera), counting per cascade how it was drawn and why it was drawn whole, and Camera.shadowCacheView, a debug view tinting the screen by how the shadow was drawn this frame.
- Add ShadowMapper.cascadeTransition (0 to 0.3, default 0.1, the ShadowCascadeTransition light property in the editor): each cascade but the last reaches past its split into the next one and the two blend over that band, so the change in shadow resolution no longer shows as a line. It applies to existing scenes too; the PCSS mode does not blend.
- A directional light's shadow depthBias is now in shadow map texels, 2.5 by default and in both quality presets, so every cascade gets the same proportion of its own texel size and a bias free of stripes in one cascade is free of them in all. Values set for the old unit, a fraction of the depth range, give next to no bias now and need retuning, typically to 1 to 2.5. Other lights keep the old unit and defaults.
- Add grass interaction: characters and other GrassDisturbers push the blade grass aside as they move through it and leave a trail that stands back up behind them, smoothly or with a bounce. Set up with scene.env.grassInteraction (the Grass Interaction scene properties in the editor, with a list of disturbers following scene nodes); a script can add its own disturbers, switch one off while its node is in the air, and press a patch down once with addFootprint. WebGPU only, like the blade grass.
- Screen-space ambient occlusion (Camera.SSAO) is now GTAO instead of SAO. It is computed from the depth prepass ahead of the light pass and darkens only the indirect light (environment light, probe GI and lights casting no shadow); lights casting shadows are no longer darkened by it. It combines with a PBR material's occlusion map by taking the lower of the two and adds multiple-bounce and specular occlusion, which also applies to materials with an occlusion map when SSAO is off. New camera properties SSAOQuality (auto picks half resolution with temporal accumulation under TAA), SSAOThickness and SSAODebugView. SSAOIntensity is now an exponent on the visibility, so existing settings need retuning; SSAOBlurDepthCutoff is deprecated and has no effect; the SAO post effect class is removed.
- FoliageSystem.chunkSize now defaults to 256 m instead of 64 m: with the instances culled one by one on the GPU, smaller chunks only add batch groups for every view to cull and draw. A scene saved without its own chunk size now loads with 256 m chunks; on WebGL, where a whole chunk is culled and turns into impostors at once, set a smaller size where that matters.
- Let the scene's wind blow hair and cloth on spring bones (JointDynamics, including VRM spring bones): the new Wind Influence setting carries the bones along with the air through the same drag that settles their swing, and the wind's new eddies (Eddy Strength and Eddy Size in the Wind scene properties, WindField.sampleVelocity) buffet them so they flutter instead of leaning still. Wind Influence is 0 by default, so existing scenes are unchanged; the grass does not feel the eddies.

### Patches

- Water with shore waves and a foam field no longer evaluates the shore waves for fragments hidden behind the opaque scene, such as the sea under an island, which made up most of the cost of the water (about 2 ms at 1080p in a coastal scene).
- Water clipmap tiles lying wholly under a terrain, such as the sea under an island, are no longer drawn while the camera is above the terrain; ClipmapTerrain gains occludesBox for the test, which keeps a min pyramid of the CPU heights.
- FFTWaveGenerator bounds the tiles of the surface by 8 standard deviations of the height and sideways displacement its spectrum gives, rather than eight times the wind speed, so far fewer tiles outside the view are drawn and bounded water gets a tight bounding box.
- Fix the SSR and SSS shaders failing to compile on WebGPU under Direct3D when shader symbols keep their names, as frame capture tools have them: a local shared its name with the function that set it.
- Leave the color-only varyings of the blade grass out of its depth and shadow passes.
- Find the closest depth and sample the Catmull-Rom history of the temporal AA in 5 taps rather than 9.
- Draw the water tiles beyond the reach of any waterline of the shore waves in a second pass writing no fragment depth, so that early depth testing drops the parts of the open water the scene hides.
- Trace each ray of the volumetric cloud sky cache in 4 parts side by side on the compute path, joined front to back in workgroup memory, for the few thousand rays of a frame to keep more of the GPU busy.
- Screen-space reflections take the sky specular occlusion of a receiving surface from the light pass, through the alpha of the scene normal, instead of sampling the probe volume again for their environment fallback in the resolve and in both combines.
- When the light pass writes surface targets (SSR, SSGI, SSS) and materials need the refraction background, the opaque scene is drawn once and the background copied off the light pass target, instead of drawn a second time ahead of it. The background no longer has the environment reflection of SSR receivers, and visible opaque surfaces get the height fog they lost in that case.
- An unconnected Color input of the blueprint vertex block passes the mesh's vertex color through instead of overriding it with white, and a blueprint graph with nothing connected now compiles as valid (MaterialBlueprintIR.ok).
- Blueprint materials that displace vertices now output the motion vector of the displaced vertex: the vertex graph is evaluated a second time with the previous frame's elapsed time, world matrix and skinned position, so time-driven displacement such as wind sway no longer reads as static to TAA. The TAA motion vector debug view shows the velocity alone instead of every surface white.
- Give the serialized SSR max roughness, max distance, max steps and thickness the defaults a new camera has (0.55, 64, 96 and 0.9), so the editor's defaults and the code's agree.
- The GI probe trace and the voxel lighting run faster: the distance field levels, the voxel scene levels and the six voxel faces are looped at run time instead of unrolled, so the inlined shaders fit the instruction cache, and the probe blend works out what depends only on a ray once when staging it rather than in every texel.
- The GI probe blend runs faster: a thread per interior texel of a probe tile also writes the border texels mirroring it, instead of the border texels summing every ray again, and the ray loop is bounded at run time so that it is not unrolled beyond the instruction cache.
- The GI voxel lighting runs faster: a compute pass lists the voxels with material and only those are lit, in full warps, instead of a fragment pass over every voxel of the slab, most of them air. Environment lights now declare their bindings in compute shaders as well as fragment shaders.
- Lights giving off no light (no color or zero intensity) are no longer shaded, shadowed or lit into the voxel scene; each still cost every pixel within its range.
- Water no longer adds its refraction, the scene behind it and its reflection again in the additive light passes of the transparent queue, which brightened it whenever a local light was present.
- Reading the GI probe volume at a surface is about a fifth cheaper: the corners of a probe cell are addressed from the first one, the probe tiles are located by float rather than integer division, and the normal is encoded once per cell.
- Lit materials compile to fragment shaders about two fifths smaller: the lights reaching every fragment and the cluster's own are shaded in one loop rather than two, each inlining the light shading, and the point, spot and directional branch of the PBR models no longer carries the rect light code.
- Water no longer turns dark and red under auto exposure: the sky it mirrors follows the exposure of every frame, where it kept the exposure of the last frame the material changed in until the camera moved or a water setting changed.
- The colour modes of renderSceneSDFView (albedo, emissive, radiance, sky visibility and irradiance) are gamma-encoded when drawn to the screen, as the compositor does, so they no longer show far darker than the surfaces they read.
- Wake fronts and ripples of the water interaction field narrower than the water mesh's vertex spacing no longer show as steps along the triangle edges: the field is smoothed to the spacing before it moves the vertices, while the shading keeps its full detail.
- After a terrain height edit, such as a sculpt stroke or a road or river carved into the ground, a FoliageSystem moves only the instances standing where the heights changed onto the new ground, instead of rebuilding every chunk with all its meshes and colliders.
- Materials reading the probe irradiance along several directions (ParticleSpriteMaterial, MToonMaterial and the ground foam of WaterMaterial) walk the probes once for all of them instead of once per direction.
- With physical lighting and height fog, water no longer mirrors the fog of a night sky hundreds of times too bright: the fog composited into the baked sky that water reflects is stored at the bake exposure like the rest of that sky, and the bake takes the current fog parameters and sun direction rather than those of the previous frame.
- Water reflections are steadier and cheaper: they trace with the jittered projection the scene was drawn with and start each pixel's march at a per-frame offset, and on WebGPU with TAA they read the reflected scene from the last TAA output, so grass blades and other thin objects no longer flicker in and out of them; a hit on the bank right next to the ray start is kept, so the waterline no longer shows a bright line of sky; and the march takes 32 steps through the depth pyramid instead of 160, which saved about 14 ms of GPU time in a large outdoor scene.
- Water renders on WebGL2: its shader stays within WebGL2's 16 fragment texture units by reading the FFT wave data and the rect light LTC tables from array textures, and leaving out shore waves, the volumetric cloud shadow and the TAA history reflection there (WebGPU only). Hex tiled terrain detail layers no longer flicker in 2x2 pixel blocks on WebGL2.
- Transparent objects such as particles and glass are no longer blended twice in frames where the refraction background is rendered in a pass of its own ahead of the light pass; the background copy now holds the opaque scene, sky and fog only.
- AssetManager caches are kept per file system, so an asset fetched with options.overrideVFS no longer comes back for the same path from another VFS, and a load that fails is dropped from the cache so the next fetch retries it instead of failing for good. invalidateMaterial, invalidateBluePrint, getFontAsset and releaseFontAsset take an optional options naming the overrideVFS of the entry.
- Terrain virtual texture pages no longer show black for the first frames: the first update of a VirtualTexture fills every page of its pinned levels at once (WebGPU only).
- Meshes honour Camera.commandBufferReuse: with it off a mesh is drawn directly instead of being recorded into a WebGPU render bundle.
- Culling and the other per-frame passes over the scene take less CPU time: SceneNode.hidden, the nearest batch group above a node and whether physics moves it are kept until a show state, parent or physics body changes; with shadow caching on, the uncached casters are found in one walk of the scene for all cascades; on WebGPU a batch group whose instances are all beyond their draw distances in a view, such as a far foliage chunk showing its impostors, is left out of that view; and submitting the draws of a pass applies each material only for the kinds of item it draws, reusing the render bundle hash and material state lookups across lists. In a meadow scene this took about 1.2 ms off culling and drawing the scene from 8.15 to 6.95 ms of CPU time per frame.
- The lit shaders of the light pass carry the code of only the light types the view's lights have, so a scene lit by a directional light and point lights no longer carries the spot and rect light code in every lit fragment (about 2.6 ms of GPU time saved in a meadow scene); the first light of a new type makes lit materials build new shaders. Surfaces reading the GI probe volume skip probe levels faded out and the sky irradiance where the probes cover in full, and read the probe corners in a loop with float ring buffer wrapping, which keeps their shaders within the GPU's instruction cache.
- Water costs less GPU time: the water interaction field is stepped only while something forces it and until it settles, the material skips reading a settled field, and the foam field's wall foam is read only with shore waves.
- On WebGPU, local exposure builds its bilateral grid and the input of its blur in one compute pass that also meters the scene for auto exposure, and auto exposure adds up its meter and adapts in a single dispatch; in a meadow scene the two went from about 2 ms to 0.6 ms of GPU time. WebGL2 keeps the fragment passes.
- With GPU debug groups on (?gpumarkers), each draw of a render pass is named in frame captures after its drawable class, node, material and asset, so PIX or RenderDoc show which object every draw belongs to.
- Shadow caching keeps working while the camera moves: a cascade's cached map slides with it, so only the strips a move uncovers are drawn, and a caster that changes redraws only the part of the cascade around it rather than the whole cascade.
- Fix foliage and other batch groups losing their shadows for good once shadow caching had been on, even after turning it off; a batch group takes part in caching as a whole, drawn every frame if one of its meshes moves by itself. The caches of lights that no longer render shadows are released after 2 seconds instead of holding memory other lights could cache in.
- Recognise humanoid finger joints numbered with a leading zero, such as index_01 (Unreal mannequin), f_index.01 (Rigify) and indexFinger01, so retargeted animations from these rigs now move the fingers too instead of leaving the hands in their rest pose.
- Cull the instances of all the batch groups a view draws in one dispatch per window of the shared culling pool, rather than one per group and block of instance data, each waiting for the last; the draws of a pass also read their arguments from a few buffers, which the browser checks once per buffer.
- Opaque batch groups (foliage chunks among them) are drawn nearest first, and on WebGPU the instances each batch keeps after GPU culling are sorted near to far, so the depth prepass rejects more hidden alpha-tested foliage before shading it.
- Particles carried by the scene's wind (forces.windInfluence) now also swirl in its eddies, sideways and up and down, the same way hair and cloth do, on both the GPU and CPU simulations; the wind's eddyStrength and eddyScale control how much and how large. Existing effects that use the wind will drift less evenly than before.
- TAAStrength now works on blended materials without motion vectors: the pixels they cover take at least the share of the current frame it leaves, so small moving particles such as drifting seeds or sparks are no longer faded into the background by TAA. Set it to around 0.5 or lower on such particle materials; the default leaves them as before.
- Keep the punctual lights attached to a scene in a list, Scene.lights, which the voxel lighting of the global illumination reads each frame instead of walking the whole scene graph.
- Mark the light probes around the objects a frame draws as the corners of boxes, applied once per probe update with running sums, so that each object costs the same whatever its size instead of a write per probe within its reach; in a meadow of large foliage chunks this took the marking from about 6 ms of the frame to under 1 ms.
- Humanoid animations copied from a rig whose root joint is turned differently, such as a Z-up rig from Blender, keep the hips rising and sinking instead of moving them sideways, so the feet stay on the ground.
- MToon surfaces in shadow show their shade colour again where shadows come from the screen-space shadow mask, instead of going dark with only the indirect light left.
- Spring bones (JointDynamics, including VRM hair and skirts) no longer stretch out across the scene and snap back when a character is loaded: the simulation now starts from where the model is once it is placed, instead of from where its prefab was built.
- On WebGPU the instances of transparent batches kept by GPU culling are now sorted far to near, with their coarsest level of detail drawn first, so overlapping instanced transparent objects blend in the right order from any viewpoint.
- Impostor trees behind buildings and other near geometry are no longer drawn over them: each impostor is pushed toward the camera only as far as its baked views actually reach, instead of by its whole radius. Impostors baked before this change keep working with the old conservative push until they are baked again (impostor asset version 2).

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

