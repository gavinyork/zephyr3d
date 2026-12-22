# Change Log - @zephyr3d/backend-webgpu

This log was last generated on Tue, 22 Dec 2026 17:25:49 GMT and should not be manually modified.

## 0.3.0
Tue, 22 Dec 2026 17:25:49 GMT

### Minor changes

- Apply DeviceOptions.profile when requesting the device, record each pipeline under the profile of the device that used it, and compile the pipelines of the recorded profile closest to the device.
- Check when the device is created whether render bundles use the render pass's stencil reference, reported as miscCaps.supportRenderBundleStencilReference, with a warning where they do not.
- Record the debug groups of AbstractDevice.pushDebugGroup on the command encoder when debugGroupsEnabled is set. A group changing while a pass is open takes effect after the pass, which is not split for it.

### Patches

- Precompile only the recorded pipelines the device can create: those with storage texture formats, render targets or shader extensions it lacks are skipped instead of raising uncaught validation errors, and the errors of any that still fail go to the precompile failure log.
- Generate the mipmaps of a render target once drawing to it is over, rather than each time its pass is split by a buffer upload, a dispatch or a clear, or the texture is drawn through another framebuffer, as fog does. A scene with refraction saved 4 to 8 full mip chains of the scene color copy a frame.
- Fix every draw being drawn twice on the frames a render bundle is recorded: besides into the bundle, each was also drawn into the current render pass.
- Shaders reading the vertex color of a mesh without one read white instead of zero, without a warning, and the buffer bound for a missing vertex attribute is no longer reused for meshes with more vertices than it holds.
- Readback fixes: readPixels reads the color attachment index it is given rather than always the first, readPixels and readPixelsToBuffer read the attachment's own mip level and array layer or cube face, regions whose rows are not a multiple of four bytes no longer fail validation, and the staging buffer is released even when mapping fails.
- Draws no longer set again the pipeline, bind groups, vertex and index buffers or stencil reference the render pass or render bundle encoder already holds, so draws in a row that share them make fewer calls into the browser's GPU process. Each draw named by AbstractDevice.debugDrawLabel is wrapped in a debug group of that name.
- Write the raw data of a bind group relative to the range of its buffer it binds.

## 0.2.1
Wed, 02 Dec 2026 17:36:49 GMT

### Patches

- Batch buffer uploads into shared staging chunks and record each frame into one command encoder.
- Support anisotropic default samplers.
- Generate the mip chains of array and cube textures in one dispatch per level.
- Fix textures not being reallocated when their format or size changes, and bind groups keeping the views of a reallocated texture.
- Bound each bind group's cache of GPU bind groups and key it by the bound GPU buffers, so a reallocated buffer never reuses a stale bind group.
- Replay render bundles with the stencil reference they were captured with.

## 0.2.0
Fri, 06 Nov 2026 12:12:00 GMT

### Minor changes

- Add ETC2/EAC compressed texture formats; render bundles capture indirect draws.
- Record the pipelines draws and dispatches use under stable content keys and compile them ahead of time with asynchronous pipeline creation; share shader modules and pipeline layouts by content.
- Support tier1/tier2 storage texture formats and read-only/read-write access; build 3D texture mip chains with compute; implement frame pacing.

### Patches

- Defer destroying staging buffers with a pending mapAsync so disposing a buffer mid-frame no longer reports a validation error
- Supports indirect dispatch API.
- Reuse per-frame upload and readback buffers and defer readback copies to the next submit.

## 0.1.21
Tue, 01 Sep 2026 07:54:12 GMT

### Patches

- Implement indirect draw (buffer / commandqueue / renderpass / capabilities).
- Report float32-blendable from an actual query instead of assuming support.
- Fix exceeding the material sampler binding limit; remove the Samplers debug logging.

## 0.1.20
Tue, 04 Aug 2026 10:43:23 GMT

### Patches

- Add reverse-z support
- Add shader-f16 support

## 0.1.19
Sun, 19 Jul 2026 16:11:50 GMT

### Patches

- Add RHI per-target blending support
- Support per-target framebuffer clear colors
- encode pixel readbacks into the frame command stream

## 0.1.18
Thu, 16 Jul 2026 10:58:45 GMT

### Patches

- Optimize sampler usage for program builder

## 0.1.17
Thu, 09 Jul 2026 06:50:05 GMT

### Patches

- Fix possible NaN error when setting viewport or scissor rectangle

## 0.1.16
Mon, 06 Jul 2026 06:18:13 GMT

### Patches

- Add timestamp query

## 0.1.15
Tue, 30 Jun 2026 20:07:17 GMT

### Patches

- Switch API reference from api-documenter to TypeDoc

## 0.1.14
Wed, 24 Jun 2026 16:45:43 GMT

### Patches

- Add support of float32-filterable feature

## 0.1.13
Tue, 23 Jun 2026 16:50:23 GMT

### Patches

- Add checking for render target output count mismatch

## 0.1.12
Tue, 12 May 2026 03:53:58 GMT

### Patches

- Simplify upload segmentation
- Update documentation

## 0.1.11
Wed, 29 Apr 2026 18:55:40 GMT

### Patches

- Update tsconfig compiler options

## 0.1.10
Fri, 20 Mar 2026 11:37:32 GMT

### Patches

- Fix issue #10: Canvas becomes huge if its size is not set in style

## 0.1.9
Tue, 10 Feb 2026 07:50:06 GMT

### Patches

- Change canvas resize logic
- Improve DeviceBackend.supported()

## 0.1.8
Mon, 24 Nov 2025 05:23:10 GMT

_Version update only_

## 0.1.7
Mon, 04 Nov 2024 16:42:57 GMT

### Patches

- Update README.md

## 0.1.6
Sun, 02 Jun 2024 11:21:22 GMT

### Patches

- Add device object pool
- Allow v-sync to be turned off.

## 0.1.5
Fri, 19 Apr 2024 18:09:58 GMT

### Patches

- Add render bundle support

## 0.1.4
Tue, 19 Mar 2024 19:55:21 GMT

### Patches

- Update documentation

## 0.1.3
Mon, 11 Mar 2024 18:19:27 GMT

_Version update only_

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

