# Change Log - @zephyr3d/base

This log was last generated on Tue, 22 Dec 2026 17:25:49 GMT and should not be manually modified.

## 0.2.13
Tue, 22 Dec 2026 17:25:49 GMT

### Patches

- Vector, quaternion and plane lengths, distances and normalization, and the rotation and scale matrices take apart, are computed as the square root of the sum of squares instead of with Math.hypot, which V8 runs about ten times slower; Matrix4x4.rotateLeft, rotateRight and decompose no longer allocate a temporary matrix for a Quaternion rotation.

## 0.2.12
Wed, 02 Dec 2026 17:36:49 GMT

### Patches

- Require Node.js 20 or later and move build-only packages out of runtime dependencies.

## 0.2.11
Fri, 06 Nov 2026 12:12:00 GMT

### Patches

- Add the DEBUG_VIEWS global flag that gates engine debug views.

## 0.2.10
Tue, 01 Sep 2026 07:54:12 GMT

### Patches

- Recognize new asset types in the VFS (hair / abc, etc.).
- Improve VFS asset cache invalidation performance.
- Fix diff (root cause of SpringModifier prefab scene serialization failures).

## 0.2.9
Tue, 04 Aug 2026 10:43:23 GMT

### Patches

- Add reverse-z support for matrix math

## 0.2.8
Tue, 30 Jun 2026 20:07:17 GMT

### Patches

- Switch API reference from api-documenter to TypeDoc

## 0.2.7
Tue, 23 Jun 2026 16:50:23 GMT

### Patches

- Add MIME type of .vrma file

## 0.2.6
Thu, 04 Jun 2026 07:58:17 GMT

### Patches

- Add detection for absolute http/https URL while reading VFS files

## 0.2.5
Tue, 19 May 2026 07:41:46 GMT

### Patches

- Add splitStringByGraphemes helper function

## 0.2.4
Tue, 12 May 2026 03:53:58 GMT

### Patches

- Add custom protocol support for HttpFS

## 0.2.3
Wed, 29 Apr 2026 18:55:40 GMT

### Patches

- Update tsconfig compiler options
- Fix VFS error when making/deleting directories at mounted path

## 0.2.2
Fri, 27 Mar 2026 06:21:52 GMT

### Patches

- Add twist/wing decompos suppor for Quaternion

## 0.2.1
Tue, 10 Feb 2026 07:50:06 GMT

### Patches

- Change typescript compiler options

## 0.2.0
Mon, 24 Nov 2025 05:23:10 GMT

### Minor changes

- Add VFS implementation

## 0.1.5
Mon, 04 Nov 2024 16:42:57 GMT

### Patches

- Update README.md

## 0.1.4
Sun, 02 Jun 2024 11:21:22 GMT

### Patches

- Add weight-average functional.

## 0.1.3
Tue, 19 Mar 2024 19:55:21 GMT

### Patches

- Upate documentation

## 0.1.2
Thu, 08 Feb 2024 10:49:24 GMT

### Patches

- update rollup config
- minor changes

## 0.1.1
Thu, 08 Feb 2024 09:11:35 GMT

### Patches

- changes README.md of base package

## 0.1.0
Thu, 08 Feb 2024 08:12:06 GMT

_Initial release_

