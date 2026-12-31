---
name: physics
description: Rigid bodies, colliders, triggers, character controllers and scene physics settings through MCP, the scripts that drive them, and checking the result in a step-mode play session; read before adding or debugging physics.
---

# Physics

## Basics
- The editor viewport never simulates: nodes stay where you put them. Physics runs only in a play session (`play_start`) or Preview, which load the saved scene file.
- Physics is data on a node, its `Physics` property: a Body slot (a rigid body or a character controller, never both), Colliders, Joint, Vehicle, Wheel.
- 1 unit = 1 metre, gravity (0, -9.81, 0), mass in kg (default 1). Only mass ratios matter. Keep sizes realistic; tiny or huge objects simulate badly.
- Tools (toolset `physics`, run with call_tool): `physics_list_presets`, `node_set_physics`, `node_get_physics`, `node_remove_physics`.
- Guides (docs_read_guide): `editor/physics.md`, `physics-intro.md`, `physics-colliders.md`, `physics-scripting.md`, `physics-character.md`, `physics-joints.md`, `physics-vehicle.md`.

## Workflow
1. `scene_outline` for node ids, transforms and world bounds.
2. `node_set_physics { node_id, preset, ...overrides }` per node (undoable).
3. Check what was fitted: `node_get_properties { id, properties: ["Physics"] }` returns every field; `node_get_physics` returns the components and body motion type.
4. Scene settings and scripts if needed.
5. Verify in a play session (last section).

## Presets
- `static_collider`: box fitted around the node and all its children, no body, never moves. Floors, walls, buildings.
- `dynamic_body`: falls and gets pushed; adds a fitted box unless the node or a descendant already has a collider.
- `kinematic_body`: the same with a kinematic body: moves only when its node is moved (script, animation) and pushes dynamic bodies aside.
- `trigger_zone`: fitted box with `isTrigger`: reports what enters and leaves, blocks nothing.
- `character`: character controller, a capsule standing on the node origin, its height from the origin to the top of the bounds. Moved only by a script. If the origin is mid-body (world bounds min y below the node position), the capsule covers only the top half: put the controller on an empty parent at the feet (`node_create`, then `node_set_parent` the mesh under it).
- `vehicle_chassis` then `wheel` on nodes below it (front wheels steer, rear wheels drive); see `physics-vehicle.md`.
- `hinge_joint`: links the nearest body on or above the node to the world, or to `connectedBodyId` (persistent id of the other node). Pivot at the node origin, axis local Y by default; see `physics-joints.md`.

Presets add to what the node has and replace only the slot they fill: a second `static_collider` adds a second box. To redo a node, call `node_remove_physics` first.

## Overrides (same call)
- `body`: `motionType` (dynamic | kinematic | static), `mass`, `linearDamping`, `angularDamping`, `gravityScale`, `ccd` (small fast bodies), `canSleep`, `lockTranslationX/Y/Z`, `lockRotationX/Y/Z`, `initialLinearVelocity` [x,y,z] m/s, `initialAngularVelocity` rad/s.
- `collider`: `shape` (box, sphere, capsule, cylinder, mesh, convex, terrain), `size` [x,y,z], `radius`, `height`, `offset` [x,y,z], `friction` (0.5), `restitution` (0), `isTrigger`, `layer` (0-15), `meshLod`, `terrainResolution`. Applies to every collider the node ends up with.
- `character`: `height` (1.8), `radius` (0.3), `stepHeight` (0.3), `slopeLimit` (45 deg), `slideSlope` (30 deg), `snapToGround` (0.2), `skinWidth` (0.02), `pushBodies`, `characterMass` (70), `layer`.
- `vehicle`, `wheel`, `joint` (`type`, `axis`, `limitsEnabled`, `lowerLimit`, `upperLimit`).
- camelCase or snake_case names, vectors as arrays. An unknown name, or a group the preset does not produce (e.g. `body` with `static_collider`), returns err and changes nothing.

```json
{ "node_id": "<ball>", "preset": "dynamic_body", "body": { "mass": 2 },
  "collider": { "shape": "sphere", "restitution": 0.6 } }
```

## Collider fitting and scale
- The fitted box is the bounds of the node and its subtree in the node's local space: `size` = extent, `offset` = centre. A flat mesh (plane) gets a 0.01 thick box; give a ground plane a thicker `size` and an `offset` that puts it below the surface, or use a flattened box mesh.
- `shape` without sizes is refitted to that box: a sphere spans its largest side; capsule and cylinder stand along local Y (height = box height, radius = half the wider of X and Z).
- `mesh` and `convex` use the triangles of the node itself, which must be a Mesh; on a group or prefab root the call fails and lists the meshes below to apply it to. `mesh` has no volume, so static only; use `convex` (hull, hollows filled) on moving bodies. Skinned or morphing meshes can be neither. `terrain` goes on a ClipmapTerrain (`static_collider` + `collider.shape: "terrain"`) and is always static.
- Sizes are local and scale with the node's world scale: box, mesh and convex exactly per axis; a sphere by the largest axis; capsule and cylinder radius by the larger of X and Z.
- Colliders on child nodes without a body of their own join the nearest body above (compound shapes).
- A body turns about its node origin; with the origin at a model's base it tumbles wrongly. Keep the origin near the middle of dynamic objects.
- `static_collider` on a group also wraps its children: put it on the ground or wall node itself, or props start inside it.
- Hidden nodes take no part in the simulation.

## Editing after the preset
```json
{ "id": "<node>", "properties": [{ "property_name": "Physics", "value": { "properties": {
  "Body": { "properties": { "Mass": 20, "LinearDamping": 0.5 } },
  "Colliders": { "index": 0, "properties": { "Friction": 0.9, "Layer": 2 } } } } }] }
```
- Call `node_set_properties` with this. Field names are PascalCase: RigidBody `MotionType`, `Mass`, `GravityScale`, `CCD`, `InitialLinearVelocity`, `LockRotationX`...; Collider `Shape`, `Size`, `Radius`, `Height`, `Offset`, `Friction`, `Restitution`, `IsTrigger`, `Layer`; CharacterController `Height`, `Radius`, `StepHeight`, `SlopeLimit`...
- Setting `Shape` this way does not refit sizes. To change shape, remove and reapply with `collider.shape`.

## Scene settings
- `scene_set_properties { properties: [{ property_name: "Physics", value: { properties: { Gravity: [0, -9.81, 0], StepRate: 60 } } }] }`; `null` restores defaults.
- Fields: `Gravity`, `StepRate` (steps per second, 10-240), `MaxSubSteps`, `Interpolation`, `WaitForCollidersOnStart` (holds the start until mesh, convex and terrain colliders are built).
- Collision layers: `LayerMatrix` is 16 comma-separated bitmasks (65535 = collides with all). Bit b of mask a lets layers a and b collide, and a pair collides if either mask has the bit, so clear both. `LayerNames` is a JSON array of 16 strings.

## Scripts
Write and attach with `script_write_source` and `node_attach_script`; check with `script_diagnostics`.
- `onFixedUpdate(dt)` runs before every physics step: apply forces and move characters there. `onLateUpdate` sees this frame's simulated poses.
- Dynamic body, `host.physics.body`: `applyForce`, `applyImpulse`, `applyTorque`, `applyTorqueImpulse`, `setLinearVelocity`, `getLinearVelocity`, `setAngularVelocity`, `wakeUp()`.
- Kinematic body: move the node (`host.position.setXYZ(...)`); never forces or velocities.
- Character, `host.physics.character.move(displacement)`: world-space movement for this step. It applies no gravity: keep a vertical speed yourself and use -1 m/s while `isGrounded`, so it stays on the ground. Do not set the node position except to teleport; turn it about Y only.
- Lifts, turntables, rafts: a kinematic body whose node a script moves. Characters on it go along and turn with it without any code; do not parent them to it. In a jump add `controller.groundVelocity`, or the platform moves away from under them.
- Events, `host.physics.on(name, ev => ...)`: `collisionenter`/`collisionstay`/`collisionexit`, `triggerenter`/`triggerexit`; `ev.otherNode`, `ev.impulse`, `ev.normal`. Raised on the node with the body or character (or holding static colliders), not on child collider nodes. Kinematic-static and character-static contacts raise no collision events.
- Queries: `host.scene.physicsWorld.raycast(origin, dir, maxDistance, { layerMask, exclude: host.physics })` returns `{ node, point, normal, distance }` or null, as of the last step.

```ts
import type { SceneNode, CharacterController } from '@zephyr3d/scene';
import { RuntimeScript, getInput } from '@zephyr3d/scene';
import { Vector3 } from '@zephyr3d/base';

export default class extends RuntimeScript<SceneNode> {
  private cc: CharacterController | null = null;
  private vy = 0;
  onAttached(host: SceneNode) {
    this.cc = host.physics?.character ?? null;
  }
  onFixedUpdate(dt: number) {
    if (!this.cc) return;
    const input = getInput();
    const x = (input.isKeyDown('KeyD') ? 1 : 0) - (input.isKeyDown('KeyA') ? 1 : 0);
    const z = (input.isKeyDown('KeyS') ? 1 : 0) - (input.isKeyDown('KeyW') ? 1 : 0);
    this.vy = this.cc.isGrounded ? (input.isKeyDown('Space') ? 5 : -1) : this.vy - 9.81 * dt;
    this.cc.move(new Vector3(x * 4 * dt, this.vy * dt, z * 4 * dt));
  }
}
```

## Verify in a play session
1. `play_start { mode: "step" }`: plays the current scene, saving it first if changed (it needs a scene file). Check the startup errors.
2. `play_query { nodes: ["Ball"] }` and note `world_position`.
3. `play_step { seconds: 1 }`, then `play_query` again. Free fall from rest covers about 4.9 m in 1 s; a body that landed stops changing over further steps. A static or untouched kinematic node must not move.
4. Characters: `play_input { events: [{ type: "key_down", code: "KeyW" }] }`, step, query, then `key_up`.
5. `play_logs { level: "warning" }` for collider build errors, mesh-on-dynamic-body warnings and script exceptions with stacks.
6. Fix in the editor and `play_start` again (it restarts from the file). `play_stop` when done.
- With mesh, convex or terrain colliders and `WaitForCollidersOnStart`, the simulation starts only once they are built; step longer before deciding nothing moves.
