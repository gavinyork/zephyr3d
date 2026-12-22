# Change Log - @zephyr3d/device

This log was last generated on Tue, 22 Dec 2026 17:25:49 GMT and should not be manually modified.

## 0.5.0
Tue, 22 Dec 2026 17:25:49 GMT

### Minor changes

- Add DeviceProfile and DeviceOptions.profile, which restrict a device to the features and limits of another, less capable one, so it takes the paths that one takes and uses the pipelines it would use; pipeline cache data lists the profiles its pipelines were recorded under (PipelineCacheData.profiles).
- Add MiscCaps.supportRenderBundleStencilReference, false where draws replayed from render bundles ignore the render pass's stencil reference (Firefox 161), which leaves screen-space reflections blank.
- Add AbstractDevice.debugGroupsEnabled, pushDebugGroup and popDebugGroup: named, nested groups around the GPU commands for frame capture tools such as PIX and RenderDoc. Off by default; only the WebGPU backend records them.
- ProgramBuilder.textureSampleBias accepts an explicit sampler as its second argument, like textureSample (WebGPU; WebGL2 ignores it).
- Add AbstractDevice.debugDrawLabel, the name of the draws recorded from then on: while debugGroupsEnabled is set each such draw gets a debug group of its own, so frame capture tools can tell apart the draws of a render pass. Only the WebGPU backend records it.

### Patches

- The shader builder's select() takes a single bool condition for vector, integer and bool values on WebGL2 as it does on WebGPU.
- Document that BindGroup.setRawData() writes relative to the range of the buffer setBuffer() binds.

## 0.4.0
Wed, 02 Dec 2026 17:36:49 GMT

### Minor changes

- Filter default texture samplers anisotropically, configurable with device.defaultMaxAnisotropy (16x by default).

### Patches

- Defer frames the GPU lags behind to the next refresh in the frame pacer instead of dropping them, and default maxFramesInFlight to 0.

## 0.3.0
Fri, 06 Nov 2026 12:12:00 GMT

### Minor changes

- Drop WebGL1 support: the shader builder no longer generates GLSL ES 1.00, WebGL2 is the minimum.
- Add ETC2/EAC compressed texture formats and normalized integer vertex formats for normals, tangents and skin weights.
- Time frames by the vsync timestamp and add framePacing, which holds frames for a steady number of display refreshes and presents them at the last held refresh.
- Support texture-formats-tier1/tier2 storage formats and read-only/read-write storage texture access.
- Add pipeline recorder and pipeline cache interfaces for recording and precompiling pipelines.

### Patches

- Add maxFramesInFlight property to device.
- Supports indirect dispatch API.
- Add the supportIndirectFirstInstance device capability.

## 0.2.19
Tue, 01 Sep 2026 07:54:12 GMT

### Patches

- Add an indirect draw abstraction (new API across base_types / device / gpuobject).
- Program builder: rewritten uniform reuse for identical textures, corrected sampler sharing (fixes black screen on multi-sampled transparent materials), and fixes to material function sampling and program caching.
- Add a debug log hook for swapchain textures allocated outside a frame.
- Add a texture pool cleanup path, fixing leftover TAA history textures.

## 0.2.18
Wed, 05 Aug 2026 08:50:14 GMT

### Patches

- Fix wrong ClipSpaceCorrection flag

## 0.2.17
Tue, 04 Aug 2026 10:43:23 GMT

### Patches

- Add reverse-z support

## 0.2.16
Sun, 19 Jul 2026 16:11:50 GMT

### Patches

- Add RHI per-target blending support
- Support per-target framebuffer clear colors

## 0.2.15
Thu, 16 Jul 2026 10:58:45 GMT

### Patches

- Optimize sampler usage for program builder

## 0.2.14
Sat, 11 Jul 2026 13:49:41 GMT

### Patches

- Fix constant type detection for program builder

## 0.2.13
Thu, 09 Jul 2026 06:50:05 GMT

### Patches

- Fix possible NaN error when setting viewport or scissor rectangle

## 0.2.12
Mon, 06 Jul 2026 06:18:13 GMT

### Patches

- Add api for timestamp query

## 0.2.11
Tue, 30 Jun 2026 20:07:17 GMT

### Patches

- Switch API reference from api-documenter to TypeDoc

## 0.2.10
Tue, 23 Jun 2026 16:50:23 GMT

### Patches

- Track fragment outputs when building shaders

## 0.2.9
Tue, 19 May 2026 07:41:46 GMT

### Patches

- Update draw text helper function

## 0.2.8
Wed, 29 Apr 2026 18:55:40 GMT

### Patches

- Update tsconfig compiler options

## 0.2.7
Fri, 20 Mar 2026 11:37:32 GMT

### Patches

- Fix issue #10: Canvas becomes huge if its size is not set in style

## 0.2.6
Tue, 10 Feb 2026 07:50:06 GMT

### Patches

- Change canvas resize logic
- Make select function available for WebGL1
- Change typescript compiler options

## 0.2.5
Mon, 24 Nov 2025 05:23:10 GMT

_Version update only_

## 0.2.4
Mon, 04 Nov 2024 16:42:57 GMT

### Patches

- Update README.md

## 0.2.3
Sun, 02 Jun 2024 11:21:22 GMT

### Patches

- Add device object pool

## 0.2.2
Fri, 19 Apr 2024 18:09:58 GMT

### Patches

- Implement uniform buffer with dynamic offset
- Add render bundle support

## 0.2.1
Tue, 19 Mar 2024 19:55:21 GMT

### Patches

- Update documentation

## 0.2.0
Mon, 11 Mar 2024 18:19:27 GMT

### Minor changes

- Improve webgpu shader generation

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

