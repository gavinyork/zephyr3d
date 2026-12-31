# Navigation and Pathfinding

Enemies that come around a wall after the player, companions that follow, a crowd in which everyone goes their own way without walking through each other: all of these need two things. A **nav mesh** records where in the scene characters can stand, and a `NavAgent` takes a character along it to where you send it.

Click the ground and the blue character walks there; the blue dots are the way it has found. The buttons at the top left let the others roam or follow the blue one. Drag to turn the camera:

<div class="showcase" case="tut-107"></div>

Scenes made in the editor need no code to build a nav mesh, see [Navigation in the Editor](en/editor/navigation.md).

---

## Preparing the Nav Mesh

Navigation is in a package of its own, `@zephyr3d/navigation`, which is loaded once before use:

<<< @/../src/tut-107/main.js#bake

A `NavMeshVolume` is a box in the scene that says how far characters get around and how large they are. It is centred on the node, and has to reach below the lowest floor and above the highest place they stand on.

`source` decides what the ground is taken from:

| Value | What counts as ground | When to use it |
| --- | --- | --- |
| `'colliders'` (default) | Colliders that do not move | Scenes with physics. Colliders are what characters stand on and bump into anyway |
| `'meshes'` | Visible meshes and terrains | Scenes without physics |

Things that move (dynamic and kinematic bodies), characters, triggers and hidden nodes are left out. To leave out a node, such as grass or small props, set its `walkability` to `'ignored'`. With `'unwalkable'` it stays an obstacle, but nobody stands on it, as on tables and in water basins.

Four sizes decide where characters get to:

- `agentRadius`: they keep this far from walls and ledges. A passage less than twice as wide is closed to them.
- `agentHeight`: they do not go where there is less room above the floor.
- `stepHeight` and `maxSlope`: the steps and slopes they climb. With a character controller, do not exceed its `stepHeight` and `slopeLimit`, or the ways found lead where it can not climb.

Characters of very different sizes, such as people and giants, need a `NavMeshVolume` each; every character takes the one that fits its radius.

A nav mesh shows the scene **as it was when it was built**; moving a wall later does not change it, unless you [let it follow the scene](en/navigation-dynamic.md). It is built in background threads, but a large scene still takes some seconds. For a finished game, build it in the editor and save it with the scene, rather than when the page opens as in this example.

---

## Sending a Character Somewhere

Give a node a `NavAgent`, and it can walk:

<<< @/../src/tut-107/main.js#agent

`moveTo` takes a position or a node. The promise it returns tells how the move ended, and never rejects:

<<< @/../src/tut-107/main.js#walk

| Result | Meaning |
| --- | --- |
| `'reached'` | It is there |
| `'unreachable'` | No way leads there, and it has gone as near as it can. With `{ partial: false }` it stays where it is |
| `'blocked'` | No progress for about five seconds: others have taken the goal, or something the nav mesh does not know of is in the way |
| `'interrupted'` | It was sent elsewhere or stopped with `stop()`, or it or the node it went after was removed |

Nothing leads up the red block in the example. To have characters jump over a gap, climb a ladder, open a door or keep out of the water, see [Water, Ledges, Ladders and Doors](en/navigation-links.md).

To visit one place after another, put them in a row with `await`. **Leave the loop on `'interrupted'`**: other code has taken the character over, or it is no longer in the scene:

<<< @/../src/tut-107/main.js#roam

Sent to a node, a character heads for where that node is now, until it gets there. Calling `moveTo` again with the same goal just lets it go on, so it may be called every frame:

<<< @/../src/tut-107/main.js#follow

---

## With a Character Controller

On a node with a [character controller](en/physics-character.md), `NavAgent` moves the controller: the character collides with things the nav mesh does not know, climbs steps, and gravity is applied for you. Do not call `controller.move()` yourself then.

- For a jump or a knockback set `agent.enabled` to `false`, move the character in your script, and turn it on again after the landing. It goes on from where it is.
- The player's character may have a `NavAgent` as well, with `movesNode` set to `false`: it does not move the character, but others walk around the player.

Without a controller, the node is moved along the nav mesh. That is cheaper and needs no physics, but the feet may be off the ground by up to a voxel (`voxelSize`, a third of the radius by default), which suits crowds in the distance.

Either way, the origin of the node belongs at the feet.

---

## Tuning

- `speed` is how far it goes in a second: 1.4 is a walk, 3.5 a jog. `agent.velocity` is its current velocity; use the length to switch between idle, walk and run animations.
- With a low `acceleration`, characters start slowly and swing wide around corners; raise it for quick reactions.
- `turnSpeed` is how fast it turns, in degrees per second. 0 leaves its rotation to your script. If a character walks sideways or backwards, tell which side of the model is its front with `forward`.
- `stopDistance` is how near is near enough. Going after a character, it is the gap **between the two bodies**; set it to the reach of the weapon for an enemy that fights up close.
- `avoidance` is how carefully it walks around others. `'low'` saves a good deal of work in large crowds; with `'none'` characters go straight on and push against each other.

Characters that stand still get out of nobody's way; those that walk go around them.

---

## Asking for Ways Directly

To know a way without walking it, use `scene.navigation`:

```js
const path = scene.navigation.findPath(from, to);
if (path?.complete) {
  console.log(path.length, path.points);
}
```

- When the path of `findPath` does not get to the end, `complete` is `false` and the path leads as near as possible. Use it to tell whether a room can be reached before and after a door opens, or which of two goals is nearer.
- `findNearestPoint` finds the nearest place to stand on, for putting something down where the mouse was clicked or near where loot fell.
- `findRandomPoint` picks a place that can be reached within a radius, for roaming and spawning.
- `raycast` tells whether one can **walk straight** from one point to another. It looks at the ground only and says nothing about sight.

They return `null` when the start or the end is not near a nav mesh. Without the navigation library, `scene.navigation` itself is `null`.

---

## Good to Know

- Finding a way costs far more than walking it. `NavAgent` looks for a new way only when it has to, and spreads many searches in one frame over several. If you call `findPath` yourself, do not do so for every character in every frame.
- If a character does not move, check in this order: is `moveTo` called, are its feet on the nav mesh (does `findNearestPoint` return `null`), is the node hidden.
- Things that move, such as doors, lifts and crates, do not close the nav mesh. Characters walk right up to them and end with `'blocked'`. For how to do doors, see [Open the Door First](en/navigation-links.md); for crates, see [Levels That Change](en/navigation-dynamic.md).
- When dozens of characters cross in the same place at once, those without a character controller overlap for a moment. Give them controllers where that must not happen.
- `NavAgent` moves by the time each frame takes, whatever the frame rate, but two runs are not exactly the same.
