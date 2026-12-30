---
name: navigation
description: Nav meshes and pathfinding through MCP - the box characters find their way in, building it, checking that places can be reached, and scripts that walk along a path; read before making enemies, companions or crowds move around obstacles.
---

# Navigation

## Basics
- A `NavMeshVolume` node is a box and the size of one kind of character. `nav_build` works out where such characters can walk inside it and keeps that, the nav mesh, in a `.znav` file. In the game, scripts ask `scene.navigation` for paths on it.
- Nothing moves by itself: a script walks the character along the path (example below). Play sessions and builds load the navigation library when the project uses it; scripts need no setup.
- The nav mesh does not follow changes of the scene. Run `nav_build` again after moving, adding or removing anything on the ground, then `scene_save`.
- Tools (toolset `navigation`, run with call_tool): `nav_build`, `nav_query`.

## Workflow
1. Give the ground and the obstacles colliders that do not move (`node_set_physics`, preset `static_collider`; skill `physics`), which the characters need anyway. In a scene without physics set `Source` of the volume to `meshes`: then every visible mesh and terrain counts.
2. `scene_save` once, so the scene has a file.
3. `node_create { class: "NavMeshVolume", name: "Nav Mesh" }`, then `node_set_properties`: `Size` [x, y, z], centred on the node, from below the lowest floor to above the highest one the characters stand on.
4. Agent properties: `AgentRadius` (0.3) and `AgentHeight` (1.8) as those of the character controller, `StepHeight` (0.3) and `MaxSlope` (45) no more than its `stepHeight` and `slopeLimit`, or paths lead where it can not climb.
5. `nav_build`. Look at `area` and `warnings`: an area far smaller than the floor means a missing collider, a box that is too small, or a passage that is closed.
6. `nav_query { from, to }` between the places that matter: `path.complete` must be true. `from` and `to` are positions or node ids.
7. `scene_save`. `editor_screenshot` with the volume selected shows the nav mesh: green, orange once it is out of date.

## What counts as ground
- Not part of it: nodes with a dynamic or kinematic body and what hangs on them, characters, triggers, hidden nodes. Doors and lifts that move are therefore open ground.
- `Walkability` of any node, for it and all below it: `ignored` leaves it out (grass, small props), `unwalkable` keeps it as an obstacle nobody stands on (tables, water basins), `walkable` ends either for a part.
- Characters keep `AgentRadius` away from walls and ledges, so a passage must be wider than twice the radius, by about one voxel more (`VoxelSize`, a third of the radius by default).
- Boxes, spheres, capsules, cylinders and convex colliders are solid. Mesh colliders are hollow: a closed room has ground inside that no path leads to.
- Characters of very different sizes need a volume each. A query takes `agent_radius` (`agentRadius` in scripts) to choose among them.

## Finding places
- `nav_query { from: <player id>, radius: 15, count: 6 }`: random places that can be reached from there, for patrol points, spawns and pickups.
- `nav_query { from: [x, y, z] }`: the nearest point one can stand on, to place something on the ground where characters get to.
- Null `start` or `end`: more than twice the radius sideways, or one and a half times the height up or down, from the nav mesh; `search_extent` looks further.

## Walking along a path
```ts
import type { SceneNode, CharacterController } from '@zephyr3d/scene';
import { RuntimeScript } from '@zephyr3d/scene';
import { Vector3 } from '@zephyr3d/base';

const SPEED = 3;

export default class extends RuntimeScript<SceneNode> {
  private node: SceneNode | null = null;
  private cc: CharacterController | null = null;
  private corners: Vector3[] = [];
  private vy = 0;
  onAttached(host: SceneNode) {
    this.node = host;
    this.cc = host.physics?.character ?? null;
  }
  /** Sets out for a place; false when no way leads there, then it goes as near as it can */
  walkTo(target: Vector3) {
    const path = this.node?.scene?.navigation?.findPath(this.node.getWorldPosition(), target);
    this.corners = path ? path.points.slice(1) : [];
    return !!path?.complete;
  }
  onFixedUpdate(dt: number) {
    if (!this.node || !this.cc) return;
    const at = this.node.getWorldPosition();
    const step = new Vector3();
    while (this.corners.length > 0) {
      step.setXYZ(this.corners[0].x - at.x, 0, this.corners[0].z - at.z);
      if (step.magnitude > 0.05) break;
      this.corners.shift();
      step.setXYZ(0, 0, 0);
    }
    const left = step.magnitude;
    if (left > 0) step.scaleBy(Math.min(SPEED * dt, left) / left);
    this.vy = this.cc.isGrounded ? -1 : this.vy - 9.81 * dt;
    this.cc.move(new Vector3(step.x, this.vy * dt, step.z));
  }
}
```
- Look for a new path when the target has moved by a metre or so, or every half second, not every frame.
- The origin of the character must be at its feet, or no more than one and a half times its height above the ground.
- Others: `findNearestPoint(p)`, `raycast(a, b)` (how far one can walk straight; it tells nothing about sight), `findRandomPoint(center, radius)`. All return null off the nav mesh, and `scene.navigation` is null where the library is not loaded.

## When a path is wrong
- `path.complete` false: compare the end of `points` with the target. The gap there is too narrow, the step too high, the slope too steep, or the parts have no ground between them.
- A path through an object: it has no static collider, or the nav mesh is out of date (`outdated_volumes`).
- The character stops at a corner: its controller is wider than `AgentRadius`.
- No ground at all: the box of the volume does not reach the floor, or the floor has no collider.

## Verify in a play session
`play_start`, `play_step { seconds: 5 }`, then `play_query` the character: it must get nearer to its target around the obstacles, and `errors` stay empty.
