# Change Log - @zephyr3d/physics-rapier

This log was last generated on Wed, 23 Dec 2026 11:45:36 GMT and should not be manually modified.

## 0.1.5
Wed, 23 Dec 2026 11:45:36 GMT

_Version update only_

## 0.1.4
Tue, 22 Dec 2026 17:25:49 GMT

### Patches

- RapierWorld steps the physics pipeline directly, skipping the soft body and collider remapping that Rapier's World.step does after every step across the WebAssembly boundary, which took milliseconds per step in scenes with a few hundred colliders.

## 0.1.3
Thu, 03 Dec 2026 11:33:36 GMT

_Version update only_

## 0.1.2
Wed, 02 Dec 2026 17:36:49 GMT

### Patches

- Update wheel grip on a running vehicle without rebuilding it.

## 0.1.1
Fri, 06 Nov 2026 12:12:00 GMT

_Initial release_

