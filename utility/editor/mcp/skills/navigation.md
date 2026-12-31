---
name: navigation
description: Nav meshes, pathfinding and characters that walk by themselves through MCP - the box characters find their way in, building it, checking that places can be reached, NavAgent for enemies, companions and crowds that walk around obstacles and each other, ground they avoid, jumps, ladders and doors; read before making anything walk somewhere.
---

# Navigation

## Basics
- A `NavMeshVolume` node is a box and the size of one kind of character. `nav_build` works out where such characters can walk inside it and keeps that, the nav mesh, in a `.znav` file. In the game, a `NavAgent` walks a character on it to where a script sends it.
- Nothing sets out by itself: a script calls `node.navAgent.moveTo(goal)` (example below). Play sessions and builds load the navigation library when the project uses it; scripts need no setup.
- The nav mesh does not follow changes you make to the scene. Run `nav_build` again after moving, adding or removing anything on the ground, then `scene_save`. What changes while the game runs is another matter: "Levels that change" below.
- Tools (toolset `navigation`, run with call_tool): `nav_build`, `nav_query`.

## Workflow
1. Give the ground and the obstacles colliders that do not move (`node_set_physics`, preset `static_collider`; skill `physics`), which the characters need anyway. In a scene without physics set `Source` of the volume to `meshes`: then every visible mesh and terrain counts.
2. `scene_save` once, so the scene has a file.
3. `node_create { class: "NavMeshVolume", name: "Nav Mesh" }`, then `node_set_properties`: `Size` [x, y, z], centred on the node, from below the lowest floor to above the highest one the characters stand on.
4. Agent properties: `AgentRadius` (0.3) and `AgentHeight` (1.8) as those of the character controller, `StepHeight` (0.3) and `MaxSlope` (45) no more than its `stepHeight` and `slopeLimit`, or paths lead where it can not climb.
5. `nav_build`. Look at `area` and `warnings`: an area far smaller than the floor means a missing collider, a box that is too small, or a passage that is closed.
6. `nav_query { from, to }` between the places that matter: `path.complete` must be true. `from` and `to` are positions or node ids.
7. Give the characters a `NavAgent` and a script (below).
8. `scene_save`. `editor_screenshot` with the volume selected shows the nav mesh: green, orange once it is out of date.

## What counts as ground
- Not part of it: nodes with a dynamic or kinematic body and what hangs on them, characters, triggers, hidden nodes. Doors and lifts that move are therefore open ground, and crates are walked into (but see `obstacle` below).
- `Walkability` of any node, for it and all below it: `ignored` leaves it out (grass, small props), `unwalkable` keeps it as an obstacle nobody stands on (tables, water basins), `walkable` ends either for a part.
- Characters keep `AgentRadius` away from walls and ledges, so a passage must be wider than twice the radius, by about one voxel more (`VoxelSize`, a third of the radius by default).
- Boxes, spheres, capsules, cylinders and convex colliders are solid. Mesh colliders are hollow: a closed room has ground inside that no path leads to.
- Characters of very different sizes need a volume each. A query takes `agent_radius` (`agentRadius` in scripts) to choose among them.

## Finding places
- `nav_query { from: <player id>, radius: 15, count: 6 }`: random places that can be reached from there, for patrol points, spawns and pickups.
- `nav_query { from: [x, y, z] }`: the nearest point one can stand on, to place something on the ground where characters get to.
- Null `start` or `end`: more than twice the radius sideways, or one and a half times the height up or down, from the nav mesh; `search_extent` looks further.

## Characters that walk
- `node_set_physics { node_id, preset: "character" }`, then `node_set_properties { id, properties: [{ property_name: "NavAgent", value: { class: "NavAgent", properties: { Speed: 2.5 } } }] }`. Null takes it off. The origin of the node must be at the feet.
- The agent moves the character controller, gravity included, turns it and keeps clear of other agents. Do not call `move()` on that controller as well. For a jump or a knockback set `agent.enabled = false`, move it in the script, and turn it on again: it goes on from there.
- Without a controller the node glides over the nav mesh, which is cheaper: fit for crowds in the distance and scenes without physics. `Radius` and `Height` are its size then.
- `Forward`: the side of the model that is its front, `+z` by default. Change it when the character walks sideways or backwards.
- `Speed` 3.5 is a jog, 1.4 a walk. `TurnSpeed` in degrees per second. `Avoidance`: `low` for large crowds.
- The player, moved by its own script, gets a `NavAgent` with `MovesNode` false, so that others walk around it.

```ts
import type { SceneNode } from '@zephyr3d/scene';
import { RuntimeScript } from '@zephyr3d/scene';
import { Vector3 } from '@zephyr3d/base';

const PLACES = [new Vector3(5, 0, 0), new Vector3(-5, 0, 0)];
const SIGHT = 6;

/** Goes from place to place, and after the player while that is near */
export default class extends RuntimeScript<SceneNode> {
  private node: SceneNode | null = null;
  private next = 0;
  private isChasing = false;
  onAttached(host: SceneNode) {
    this.node = host;
  }
  onUpdate() {
    const agent = this.node?.navAgent;
    if (!agent) return;
    const player = this.node!.scene?.findNodeByName('Player');
    const wasChasing = this.isChasing;
    this.isChasing =
      !!player && Vector3.distance(player.getWorldPosition(), this.node!.getWorldPosition()) < SIGHT;
    if (this.isChasing) {
      // Sent again to where it is going already, it just goes on
      void agent.moveTo(player!, { stopDistance: 0.5 });
    } else if (wasChasing || !agent.isMoving) {
      void agent.moveTo(PLACES[this.next]);
      this.next = (this.next + 1) % PLACES.length;
    }
  }
}
```
- `moveTo(goal, { stopDistance, partial })` takes a position or a node, which it follows as that moves. It returns a promise that never rejects: `reached`; `unreachable` (it went as near as it can, or stayed with `partial: false`); `blocked` (no progress for about five seconds, such as around a goal others have taken); `interrupted` (sent elsewhere, stopped, or it or its goal is gone).
- In a sequence with `await`, end it on `interrupted`: `if ((await agent.moveTo(door)) === 'interrupted') return;`. The same as an event: `agent.on('moveend', (result) => ...)`.
- `agent.stop()`, `agent.isMoving`, `agent.velocity` (its length chooses between idle, walk and run animations), `agent.path`.

## Asking for ways in scripts
`scene.navigation` has `findPath(from, to)` (`points`, `length`, `complete`, `links`), `findNearestPoint(p)`, `raycast(a, b)` (how far one can walk straight; it tells nothing about sight) and `findRandomPoint(center, radius)`, such as for the next place to roam to. All return null off the nav mesh, and `scene.navigation` is null where the library is not loaded. A path is expensive next to the rest: not every frame for every character.

## Ground that costs more, or is closed
- A `NavAreaVolume` (`node_create`) is a box that turns with its node. The ground in it, one agent radius around it included, counts `Cost` times its length when ways are compared: mud 3, a road 0.5. With `Walkable` false nobody walks there. Its `Size` must reach into the ground; where boxes overlap, the higher cost counts, and closed above all.
- It is built into the nav mesh: `nav_build` after every change. For what opens and closes during the game use a `NavLink`.
- `Area`, such as `water`, names the kind of ground, so that single characters can count it otherwise: `agent.areaCosts = { water: 1, lava: Infinity }` in a script (`Infinity` keeps off), `AreaCosts` of the `NavAgent`, `area_costs` of `nav_query` (null keeps off). At most 14 names for ground and links together.
- Costs choose between ways, such as a ford and a bridge. They do not shape the line across open ground: there a character may cut a corner of the expensive part, and does not follow a cheap path exactly.

## Levels that change while the game runs
- `Dynamic` of the `NavMeshVolume`: the running game takes in what is added, removed, moved, shown or hidden on the ground, a few frames later, by workers in the background. Characters whose way is closed go around by themselves. For what players build and tear down, collapsing bridges, levels made by a script. Leave it off where nothing changes.
- What moves does not count until it has stood still for half a second. Things with a dynamic or kinematic body (crates, boulders, vehicles) never count unless their `Walkability` is `obstacle`; characters never do, they avoid each other anyway.
- With `Source` `meshes`, everything visible counts: set the model of a player who has neither a `CharacterController` nor a `NavAgent` to `ignored`, or the ground under it is closed wherever it stands.
- Without a nav mesh, all of it is made when the game starts, such as for rooms put together at random. Otherwise run `nav_build` all the same: the game then starts with it and only builds what differs.
- `scene.navigation.whenBuilt()` resolves once it is up to date. Await it after making a level, before asking for places in it: `await navigation.whenBuilt(); const spot = navigation.findRandomPoint(entrance, 20);`. Give several characters a spot each: those put inside each other are pushed apart at first.
- A character on its way takes a shorter one that has opened only when it looks for a way again: call `agent.stop()` and `moveTo` once more where that matters.
- For a door use a `NavLink` instead: it costs nothing to open and shut, and characters wait for it.

## Jumps, ladders and doors
- A `NavLink` joins two places between which nobody can walk: `Start` and `End`, on the ground, in the space of its node. `Motion`: `walk` (a door), `jump` (an arc, `JumpHeight` above the higher end), `climb` (up a ladder, then onto the ledge). `TwoWay` false for a drop one can not get back up.
- Links need no `nav_build` and work at once, also when a script moves them, turns them off or adds them. Both ends must be within twice the agent radius of the nav mesh, on the same floor, and no further apart than one tile (128 voxels, 12.8 m by default). `unconnected_links` of `nav_build` lists those that are not.
- A door: leave the doorway closed for the nav mesh (a static collider, or a `NavAreaVolume` with `Walkable` false across it), put a link through it, and set `Enabled` false while it is locked. A door left open to the nav mesh is walked through even when it is shut.
- Agents cross by themselves. To open the door first, or to play an animation of your own:

```ts
link.on('linkstart', (crossing) => {
  // It stands in front of the link until this is done, then walks through
  crossing.waitFor(openDoor());
});
agent.on('linkstart', (crossing) => {
  // The script carries it from crossing.start to crossing.end instead, then sends it on
  crossing.takeOver();
  void vault(agent.node, crossing).then(() => crossing.finish());
});
```
- `Capacity` 1 for a ladder or anything else as narrow: one at a time, whichever way; the others stand in line clear of its ends. 0, the default, lets any number on it.
- When a character does not get across (knocked off, something in the way, no key), call `crossing.fail()` instead of `finish()`, also without `takeOver()`: it looks for another way from where it is and leaves this link aside for 5 seconds, or as many as passed. Never leave a crossing taken over without either: the character, and those in line, would wait forever.
- A lift: a link between the two floors with `Capacity` 1. In `linkstart` take over, wait for the lift, walk the character onto it with `character.move`, wait until it is up (the lift takes the character along), walk it off, then `finish()`.
- Both the link and the agent tell of `linkstart` and `linkend`. `agent.crossing` is the link it is on, for animations: `agent.crossing?.link.motion === 'climb'`. A character stopped or sent elsewhere on a link gets to its end first.
- On a link a character collides with nothing: put the ends where nothing is in between.

## When a path is wrong
- `path.complete` false: compare the end of `points` with the target. The gap there is too narrow, the step too high, the slope too steep, or the parts have no ground between them and need a `NavLink`. `notes` names links that are not connected.
- A path through an object: it has no static collider, or the nav mesh is out of date (`outdated_volumes`). Something that appears or falls there while the game runs needs `Dynamic` on the volume, with a rigid body also `Walkability` `obstacle`.
- The character stops at a corner: its controller is wider than `AgentRadius`.
- It does not move at all: no script calls `moveTo`, its feet are off the nav mesh (`nav_query { from: <its id> }`), or it is hidden.
- No ground at all: the box of the volume does not reach the floor, or the floor has no collider.

## Verify in a play session
- `play_start`, `play_step { seconds: 5 }`, then `play_query` the character: it must get nearer to its target around the obstacles, and `errors` stay empty.
- `play_walk_to { node: "Player", to: "Door" }` walks a character through the running game, around obstacles, until it is there, also one without a `NavAgent`. Use it to get the player to what is to be tested (doors, triggers, pickups, enemies that see it) instead of steering with keys; test the controls themselves with `play_input`. `result` and `note` tell when it did not get there.
