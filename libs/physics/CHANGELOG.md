# Change Log - @zephyr3d/physics

This log was last generated on Wed, 23 Dec 2026 11:45:36 GMT and should not be manually modified.

## 0.2.1
Wed, 23 Dec 2026 11:45:36 GMT

_Version update only_

## 0.2.0
Tue, 22 Dec 2026 17:25:49 GMT

### Minor changes

- A collider without a RigidBody whose node moves, such as an animated platform or door, now becomes a kinematic body that follows its node and pushes dynamic bodies as a kinematic RigidBody does, instead of having its shape rebuilt every frame it moves; a change of scale or a terrain collider still rebuilds it.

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

