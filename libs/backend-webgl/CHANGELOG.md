# Change Log - @zephyr3d/backend-webgl

This log was last generated on Tue, 22 Dec 2026 17:25:49 GMT and should not be manually modified.

## 0.2.2
Tue, 22 Dec 2026 17:25:49 GMT

### Patches

- Report miscCaps.supportRenderBundleStencilReference, always true.
- Shaders reading the vertex color of a mesh without one read white instead of black.

## 0.2.1
Wed, 02 Dec 2026 17:36:49 GMT

### Patches

- Support anisotropic default samplers.
- Fix textures not being reallocated when their format or size changes.

## 0.2.0
Fri, 06 Nov 2026 12:12:00 GMT

### Minor changes

- Drop WebGL1 support: backendWebGL1 is a deprecated alias that creates WebGL2 devices.
- Add ETC2/EAC compressed texture formats.
- Record and precompile shader programs through the pipeline cache; implement frame pacing.

### Patches

- Add dummy implementation for computeIndirect API.

## 0.1.18
Mon, 14 Sep 2026 20:07:40 GMT

### Patches

- Reset color and depth write masks before a clear so a clear covers the whole attachment, matching WebGPU's load operation.

## 0.1.17
Tue, 01 Sep 2026 07:54:12 GMT

### Patches

- Implement indirect draw capability reporting and dispatch for the device API.

## 0.1.16
Tue, 04 Aug 2026 10:43:23 GMT

### Patches

- Add reverse-z support

## 0.1.15
Sun, 19 Jul 2026 16:11:50 GMT

### Patches

- Add RHI per-target blending support
- Support per-target framebuffer clear colors

## 0.1.14
Mon, 06 Jul 2026 06:18:13 GMT

### Patches

- Add supportTimestampQuery device capability

## 0.1.13
Tue, 30 Jun 2026 20:07:17 GMT

### Patches

- Switch API reference from api-documenter to TypeDoc

## 0.1.12
Wed, 29 Apr 2026 18:55:40 GMT

### Patches

- Update tsconfig compiler options

## 0.1.11
Fri, 20 Mar 2026 11:37:32 GMT

### Patches

- Fix issue #10: Canvas becomes huge if its size is not set in style

## 0.1.10
Tue, 10 Feb 2026 07:50:06 GMT

### Patches

- Change canvas resize logic

## 0.1.9
Mon, 24 Nov 2025 05:23:10 GMT

_Version update only_

## 0.1.8
Mon, 04 Nov 2024 16:42:57 GMT

### Patches

- Update README.md

## 0.1.7
Sun, 02 Jun 2024 11:21:22 GMT

### Patches

- Add device object pool

## 0.1.6
Fri, 19 Apr 2024 18:22:46 GMT

### Patches

- change keywords

## 0.1.5
Fri, 19 Apr 2024 18:09:58 GMT

### Patches

- implement render bundle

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

