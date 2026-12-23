# Change Log - @zephyr3d/loaders

This log was last generated on Wed, 23 Dec 2026 11:45:36 GMT and should not be manually modified.

## 0.3.1
Wed, 23 Dec 2026 11:45:36 GMT

_Version update only_

## 0.3.0
Tue, 22 Dec 2026 17:25:49 GMT

### Minor changes

- VRM import sets MToonMaterial.distantDetailBoost to 0.5 on blended MToon materials, an avatar's face layers, so eyelines, irises and highlights no longer fade into the face a few metres away; re-import models to pick this up.

### Patches

- VRM spring bones import without duplicates: a file carrying both VRM 1.0 and 0.x springs loads only the 1.0 ones instead of simulating every chain twice, colliders on the same node with the same shape become one, springs that move nothing drawn are marked unused (see ModelFetchOptions.skipUnusedJointDynamics), and the springs run the joint dynamics broad phase. glTF models without springs skip the skin weight scan this takes.
- FBX import now honours the axis system the file declares, so models and animations saved Z-up (as Blender and 3ds Max write them) stand upright and face +Z instead of lying on their back, and their animations retarget correctly onto other humanoids. Y-up files import as before; re-import Z-up files to pick this up.

## 0.2.2
Thu, 03 Dec 2026 11:33:36 GMT

_Version update only_

## 0.2.1
Wed, 02 Dec 2026 17:36:49 GMT

### Patches

- Require Node.js 20 or later.

## 0.2.0
Fri, 06 Nov 2026 12:12:00 GMT

### Minor changes

- Load KTX2 textures (KHR_texture_basisu) and meshopt, quantized and Draco-compressed glTF geometry.
- Generate levels of detail on load with the generateLods option.

### Patches

- Fix the evaluation order of FBX PreRotation/PostRotation.

## 0.1.6
Mon, 14 Sep 2026 20:07:40 GMT

### Patches

- Add an OBJ model importer

## 0.1.5
Tue, 01 Sep 2026 07:54:12 GMT

### Patches

- Add an Alembic model loader.
- Support importing Cem Yuksel's hair models (.hair), including origin options.
- A batch of FBX import fixes: unify skeletons into a single main rig, import bone TRS animation aligned with the bind pose, correct skin bind matrix computation, stop creating duplicate joint nodes, fix global unit conversion, fix UV channels and texture coordinates, fix bind pose for complex skeletons, fix lost morph targets, preserve original mesh material texture names, fix lost HairRoot local pose, and fix hair child-bone rest pose.
- Fix vertex corruption with multi-weight skinning (#29).

## 0.1.4
Sat, 04 Jul 2026 17:00:36 GMT

### Patches

- Fix humanoid mapping for VRM0.0

## 0.1.3
Tue, 30 Jun 2026 20:07:17 GMT

### Patches

- Switch API reference from api-documenter to TypeDoc

## 0.1.2
Tue, 23 Jun 2026 16:50:23 GMT

### Patches

- Support loading of .vrma files

## 0.1.1
Thu, 04 Jun 2026 07:58:17 GMT

### Patches

- Initial commit

