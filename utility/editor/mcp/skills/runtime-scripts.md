---
name: runtime-scripts
description: Write TypeScript RuntimeScript classes, attach them to nodes or the scene with per-attachment config, type-check them, and verify their behaviour in a stepped play session; read before any gameplay or scripting task.
---

# Runtime scripts and play testing

Tools are in the `script` and `play` toolsets; run them with `call_tool`. The full lifecycle guide is `docs_read_guide { path: "editor/scripting.md" }`; physics scripting is `physics-scripting.md`.

## Workflow
1. `script_get_context { target: "node", node_id }` (or `target: "scene"`): returns the host, its `attachments`, `recommended_script_directory` (`/assets/scripts`), the lifecycle names and `script_template_source`, the template new scripts start from.
2. `script_write_source { path: "/assets/scripts/mover.ts", content }`: creates parent folders; `overwrite` defaults to true.
3. `script_diagnostics { path }`: TypeScript syntax and type check. Fix until `summary.error_count` is 0. This is the only type check: at runtime scripts are only transpiled, so type errors never show up in play.
4. `node_attach_script { node_id, script_path, config }` or `scene_attach_script { script_path, config }`. The file must exist first.
5. `play_start`, then `play_input` / `play_step` / `play_query` / `play_logs`, then `play_stop`.

Other tools: `script_read_source { path }`; `script_list_attachments { target, node_id }` returns `[{ index, script_path, language, config }]`; `script_detach { target, node_id }` plus one of `index`, `script_path` or `all: true`.

## Files and attachments
- Scripts are `.ts` (or `.js`) files under `/assets`, never under `/assets/@builtins`. Attachments name the full path with its extension, e.g. `/assets/scripts/mover.ts`.
- `target` defaults to `selected`: the editor selection, the scene when nothing or the root is selected, an error when several nodes are. Pass `target: "node"` with `node_id`, or `target: "scene"`, explicitly. Get node ids from `scene_outline` or `node_find`.
- Modes: `replace_same_path` (default) updates the attachment with that path and keeps its config when `config` is omitted; `append` adds another instance (same script, other config); `replace_all` replaces every attachment of the host.
- Each attachment gets its own script instance and config, so one script can drive many nodes.
- Attachments and config live in the scene file. `play_start` saves the current scene when it has unsaved changes; `scene_save` saves it explicitly.

## Script shape
- An ES module whose default export is a class extending `RuntimeScript<Host>` from `@zephyr3d/scene`: `SceneNode` for node attachments, `Scene` for scene attachments. In the template, replace `type HostType = IDisposable` and delete the example fields you do not use (every `@scriptProp` appears in the Inspector).
- Import from `@zephyr3d/scene` and `@zephyr3d/base`, and from other project scripts by relative path (`./utils/math`, extension optional).
- Use field initializers instead of a constructor. A constructor of your own takes no parameters and calls `super()` first.
- Keep the host in a plain field and clear it in `onDetached`. It is the exception to the rule in "Keeping engine objects".

Lifecycle hooks, all optional (times in seconds):
- `onCreated(): void | Promise<void>`: once, after config is applied, before any host. A returned Promise is awaited.
- `onAttached(host): void | Promise<void>`: store the host. A returned Promise is awaited.
- `onUpdate(deltaTime: number, elapsedTime: number)`: every frame. `elapsedTime` is the app clock, not time since attaching. `deltaTime` can be 0 (first frame): never divide by it.
- `onFixedUpdate(fixedDeltaTime: number)`: before each physics step, only when the scene has a physics world; zero or more times per frame. Apply forces here.
- `onLateUpdate(deltaTime: number)`: once per frame after nodes updated and physics wrote poses back; only for hosts in a rendered scene. Use it for follow cameras.
- `onDetached(host)`: host detached or destroyed; drop references, remove input handlers.
- `onDestroy()`: no host left; final cleanup.
An exception in a hook is caught and logged; other scripts keep running.

## Configurable fields
- `@scriptProp({ type, label, description, default, minValue, maxValue, group, enum })` on a field. Types: `bool`, `int`, `float`, `int2`-`int4`, `vec2`-`vec4`, `rgb`, `rgba`, `string`, `asset`, `node`, `object_array` (needs `element`).
- Config values are assigned before `onCreated`. Only decorated fields are read; other keys are ignored silently. A missing key takes the decorator's `default`, so keep `default` equal to the initializer.
- Per attachment: `config: { "speed": 4, "offset": [0, 1, 0] }`. Vector and color values arrive as plain number arrays (convert with `new Vector3(...)`); `asset` is a VFS path; `node` is the node's persistent id: resolve it with `host.scene?.findNodeById(id)` (on a `Scene` host, `findNodeById(id)`).
- `description` is shown as a tooltip: say what changing the value does.

## Keeping engine objects
Nodes, scenes, primitives, materials, textures, models and animation clips are reference counted. What uses one holds it: a mesh its `primitive` and `material`, a material its textures, a parent its children. One whose count falls to 0 is destroyed at the start of the next frame.

**The rule: whatever you keep beyond the current frame, hold with a strong reference, `new DRef(obj)` or `retainObject(obj)` from `@zephyr3d/base`.** A plain variable or field does not hold it. "Beyond the current frame" is any field or closure used by a later `onUpdate`, an event handler or a timer, and also a local variable used after an `await`.

Within one frame nothing has to be held. An object may fall to 0 and be used again before the next frame starts, such as a node that is taken from one parent and added to another.

```ts
private shapes: DRef<Primitive>[] = [];

onAttached(host: Mesh) {
  this.host = host;
  this.shapes = [new DRef<Primitive>(new BoxShape()), new DRef<Primitive>(new SphereShape())];
}
show(i: number) {
  this.host!.primitive = this.shapes[i].get();
}
onDetached() {
  this.shapes.forEach((shape) => shape.dispose());
  this.shapes = [];
  this.host = null;
}
```

Without the `DRef`s, the box is destroyed when the mesh shows the sphere, and showing the box again draws nothing. **There is no error message**: when something that was there before is not drawn, check `disposed` of its primitive, material and textures first. Where this goes wrong:
- Switching `mesh.primitive`, `mesh.material` or a texture between several and back, as for a highlight.
- One shape or material shared by things that come and go, such as bullets or enemies: it is destroyed together with the last of them, and new ones are invisible.
- Something loaded ahead of time. `getEngine().resourceManager` does not hold what it returns; its cache lets go of what nobody uses.
- A node taken out with `remove()` to be put back later, as in a pool, or a scene that is replaced and shown again.

Letting go:
- `ref.dispose()`, or `releaseObject(obj)` once for each `retainObject(obj)`, in `onDetached`. The object itself is destroyed when nothing else holds it.
- Do not call `obj.dispose()` on what you gave to the engine or hold with a reference: it destroys the object for everything that uses it.
- To watch something without keeping it alive, such as an enemy that others may remove, use a `DWeakRef`; its `get()` returns null once the object is destroyed. The host needs neither: the script is detached when the host is destroyed, and holding it with a `DRef` would keep that from happening.

## Input
`getInput()` from `@zephyr3d/scene`, polled in `onUpdate`:
- `isKeyDown(code)` while held; `keyPressed(code)` / `keyReleased(code)` for an edge during the last frame. Codes are `KeyboardEvent.code`: `KeyW`, `Space`, `ArrowUp`, `ShiftLeft`.
- `isMouseDown(button)`, `mousePressed(button)`, `mouseReleased(button)` (0 left, 1 middle, 2 right); `pointerDelta` and `wheelDelta` are `{ x, y }` for the last frame.
- Pointer position comes from events: `getInput().use(handler)` with a handler typed `InputEventHandler`, `(ev, type) => boolean`; for `type === 'pointerdown'` read `ev.offsetX` / `ev.offsetY`. Return false so the event goes on; call `getInput().unuse(handler)` in `onDetached`.
- Rebindable keys and gamepads: `new InputActionMap(name, actions)`, `getInput().addActionMap(map)`, then `map.value(action)` / `map.pressed(action)`; in `onFixedUpdate` use `map.consumePressed(action)`. Bindings are `{ key }`, `{ keys2d }`, `{ mouse }`, `{ pointer: 'delta' }` (also a finger), `{ pointer: 'pinch' }` (two fingers), `{ wheel }` and `{ pad }` (also the sticks and buttons on a touch screen, see the skill `user-interface`).

## Motion that does not depend on frame rate
- Scale every per-frame change by `deltaTime` (`speed * deltaTime`). For smoothing use `t = 1 - Math.exp(-rate * deltaTime)`, not a fixed lerp factor. Physics forces go in `onFixedUpdate`.
- `node.position` and `node.scale` are `Vector3` (`setXYZ`, or `node.moveBy(delta)`); `node.rotation` is a `Quaternion` (`fromEulerAngle(x, y, z)`, radians). Nodes face -Z. Reuse scratch vectors instead of allocating every frame.

## Minimal example
```ts
import { Vector3 } from '@zephyr3d/base';
import type { SceneNode } from '@zephyr3d/scene';
import { RuntimeScript, getInput, scriptProp } from '@zephyr3d/scene';

export default class extends RuntimeScript<SceneNode> {
  @scriptProp({ type: 'float', label: 'Speed', description: 'How fast WASD moves the object, in meters per second', default: 3, minValue: 0 })
  speed = 3;

  private node: SceneNode | null = null;
  private readonly step = new Vector3();

  onAttached(host: SceneNode) {
    this.node = host;
  }

  onUpdate(deltaTime: number) {
    if (!this.node) {
      return;
    }
    const input = getInput();
    const x = (input.isKeyDown('KeyD') ? 1 : 0) - (input.isKeyDown('KeyA') ? 1 : 0);
    const z = (input.isKeyDown('KeyS') ? 1 : 0) - (input.isKeyDown('KeyW') ? 1 : 0);
    this.node.moveBy(this.step.setXYZ(x, 0, z).scaleBy(this.speed * deltaTime));
    if (input.keyPressed('Space')) {
      console.log(`position ${this.node.position.x} ${this.node.position.z}`);
    }
  }

  onDetached() {
    this.node = null;
  }
}
```

## Verify in a play session
- `play_start { mode: "step" }` (the default) opens a play window that runs the scene loaded from its file, with scripts, physics and animation, plus the project's startup script. It plays the current scene (saved first) or the `scene` path; the scene must have a path. It stops a running session first and returns the status after the first frame with `errors`; a startup failure comes back as `err`. Nothing done in play changes the project.
- Step mode renders only on `play_step`, on a fixed clock: `deltaTime` is `fixed_dt_ms` (default 16.667) every frame, so runs repeat exactly. `play_step { frames }` or `{ seconds }` (at most 3600 frames per call), `dt_ms` overrides the frame time for that call, `screenshot: true` returns the last frame. It returns `frame`, `time` and `new_errors` (up to 5, with stacks).
- `play_input { events }` sends events to the canvas before the next frame: `key_down` (held across steps until `key_up`), `key_up`, `key_tap` (down and up: `keyPressed` is true next frame, `isKeyDown` never), `pointer_down` / `pointer_up` / `pointer_move` / `click` with canvas pixels `x`, `y` from the top left and `button`, `wheel` with `delta_x` / `delta_y`; pointer events take `element`, the name of an element of an open user interface, instead of `x`, `y`; `set_value { element, value }` fills a text field or sets a slider or toggle. Keys take `code` (`KeyW`) or `key` (`w`).
- `play_walk_to { node, to }` walks a character to a position or a node around obstacles, in a scene with a nav mesh (skill `navigation`): the way to bring the player to a door, trigger or enemy that is to be tested.
- `play_query { nodes, properties }`: nodes by id or name; returns local `position`, `rotation` (quaternion), `scale`, `world_position`, `world_forward`, `hidden`, and `properties` by `node_get_property_list` names. `ui: true` (or a list of element names) returns the open user interfaces with the text, value, place and focus of their elements; the skill `user-interface` has the details.
- `play_screenshot` (in step mode it renders one more frame), `play_status` (frame, time, error and warning counts, held keys), `play_stop`.
- There is no hot reload: after editing a script or its attachment, call `play_start` again. Send one play request at a time and wait for it.

A typical check: `play_start` and confirm `errors` is empty; `play_query` the node; `play_input` `key_down KeyW`; `play_step { seconds: 1 }`; `play_query` again (moved about `speed` along -Z); `key_up`. To check frame-rate independence, start again and repeat with `play_step { seconds: 1, dt_ms: 33.33 }`: the distance should match.

## Debugging
- `play_logs { since, level, limit }` (`level`: `all`, `warning`, `error`) returns `entries [{ seq, level, message, stack, count, frame }]` and `last_seq`; pass `last_seq` as `since` to read only new entries. `console.log` output lands here. A message repeated in a row is counted, so an error thrown every frame shows once with a growing `count`.
- Messages to look for: `Load module '<path>' failed:` (an import failed, or `onCreated`/`onAttached` threw), `No runtime class exported from '<path>'` (no default export), a warning that the script has no RuntimeScript class as default export, and `Error occured at onUpdate() of module '<path>':` (likewise for `onFixedUpdate`, `onLateUpdate`, `onDestroy`).
- Stacks name the script path, but their line numbers refer to the transpiled bundle, not your `.ts` lines: locate the code by the message and the method names.
- Fix loop: `script_write_source`, `script_diagnostics`, `play_start`, step, `play_logs`.

## Templates and builds
- `project_create { name, template }` starts a game that already plays: `third_person` (a Player node with a character controller and `/assets/scripts/thirdpersonplayer.ts`, which drives the scene camera as a follow camera), `first_person` (`firstpersonplayer.ts` puts the camera at the Player's eyes; a click pushes dynamic bodies) or `showroom` (`orbitviewer.ts` on the Camera, `turntable.ts` on the Turntable node holding Display Model). The scene is `/assets/scenes/main.zscn`, already the startup scene. Read a template's script with `script_read_source` before changing it, and tune it through the attachment `config` first: walking speed, jump, camera distance and so on are script fields.
- A build starts from the startup scene or startup script: `project_get_settings`, then `project_set_settings { startup_scene }` when it is not set.
- `project_build` builds into the project's `dist` folder and runs the build in a hidden window. Report `check.ok`; when it is false, `check.errors`, `check.missing_files` and `check.status` say why (`started` with errors: the engine logged a script or scene it could not load and went on). Fix, then build again. Do not publish the build; that is the user's step.
