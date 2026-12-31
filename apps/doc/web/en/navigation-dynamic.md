# Levels That Change

A nav mesh shows the scene as it was when it was built. If players put up walls, crates come tumbling down, bridges collapse, or rooms are put together at random, let it follow the scene: turn on `dynamic` of the `NavMeshVolume`.

Click the ground to drop a crate, click a crate to take it away, and watch the characters change their way; **New Level** puts the walls somewhere else. The blue part of the ground is the nav mesh at that moment:

<div class="showcase" case="tut-109"></div>

---

## Letting the Nav Mesh Follow the Scene

<<< @/../src/tut-109/main.js#dynamic

From then on, whatever is added, removed, moved, shown or hidden on the ground needs no further word: the nav mesh around it is built again by background threads and takes effect some frames later. Characters whose way is closed go around by themselves, or as near as they can get if there is no other way.

The example builds no nav mesh beforehand. All of it is made from the scene once that runs, which suits levels put together by code. For a fixed level, still build it in the editor: there are ways to walk from the start, and only what does not fit the scene is built when the game runs.

### Waiting Until It Is Built

Right after a new level was made, the nav mesh is still the old one. Wait for `whenBuilt()` before looking for places and sending characters. When several characters get random places, keep these apart, or the characters start inside each other and are pushed out:

<<< @/../src/tut-109/main.js#level

---

## Crates, Boulders and Vehicles

Things with a dynamic or kinematic rigid body do not count by default, as they may be somewhere else a moment later. To have characters walk around them, set their `walkability` to `'obstacle'`:

<<< @/../src/tut-109/main.js#crate

They count **once they have stood still for half a second**, and not while they move, so a rolling boulder does not have the nav mesh built again and again. Until then a character may walk right up to it; one with a character controller is stopped by it. Leave the setting alone for things that never rest.

Characters are never obstacles: their `NavAgent`s keep them out of each other's way.

---

## Use a Link for a Door

For doors, lifts and drawbridges, a [link](en/navigation-links.md) fits better. It opens and closes at once, nothing has to be built, and characters wait in front of it until it is open. Keep `dynamic` for changes that may turn up anywhere.

The two work together: once the ground at the ends of a link is built again, the link connects by itself.

---

## Drawing It

`getNavMesh` returns the nav mesh as it is now, and `getNavMeshShape` turns it into triangles and lines to draw. The first returns the same object as long as nothing has changed:

<<< @/../src/tut-109/main.js#draw

---

## Good to Know

- The whole tile in which something has changed is built again, 12.8 units wide by default (128 voxels). That takes some milliseconds on flat ground and some tens of milliseconds on hilly terrain, in background threads. Changing the heights of a terrain builds every tile it covers, so do not do that every frame.
- With `dynamic` on, the things in the scene are checked for changes in every frame. Leave it off for levels that do not change.
- A character on its way keeps to it as long as it is open, even when a shorter one appears. To have it take that right away, call `stop()` and then `moveTo` again.
- With `source` set to `'meshes'`, everything visible counts. If the player's model is moved by a script and has neither a character controller nor a `NavAgent`, set its `walkability` to `'ignored'`, or it becomes an obstacle to itself whenever it stands still.
- `NavAreaVolume`s are followed as well: move them, turn them on or off, or change their cost while the game runs. Change costs in a few steps instead of gradually: a nav mesh has room for some dozens of different costs while the game runs.
- `volume.navMesh` stays the one that was built beforehand. When you turn `dynamic` off, the nav mesh stays the way it is then. Setting `scene.navigation.enabled` to `false` pauses both the characters and the building.
