# Character Controller

Player characters are rarely dynamic bodies: those get knocked over, slide on slopes and bounce off walls, and feel hard to control. `CharacterController` works differently: **you say where it should go, and it works out how far it can** - sliding along walls, walking up steps and gentle slopes, staying on the ground going down - and moves the node there.

<div class="showcase" case="tut-80"></div>

---

## A Minimal Example

The controller goes in the node's `character` slot (`node.physics.character`) and brings its own capsule collider; no `RigidBody` or `Collider` is needed. The capsule's bottom sits on the node's origin, so a character model with its origin at the feet fits as is:

<<< @/../src/tut-80/main.js#controller

Call `move` once per simulation step:

<<< @/../src/tut-80/main.js#move

`move(displacement)` takes the world space movement wanted for this step, works out the corrected result at once, moves the node, and returns:

- `movement`: how far it actually moved, not counting how far a platform took it;
- `grounded` / `groundNormal` / `groundVelocity`: whether it stands on something, which way that faces, and how fast it goes;
- `collisions`: what the move ran into (`collider`, `node`, `point`, `normal`).

The latest result is also available as `controller.isGrounded`, `controller.groundNormal` and `controller.groundVelocity`.

---

## Gravity and Jumping Are Yours

The controller does not apply gravity (as with Unity's `CharacterController.Move`). Jumps, double jumps and air control are game logic; the usual way is to keep a vertical speed yourself:

```js
if (controller.isGrounded) {
  vy = jumpPressed ? jumpSpeed : -1;
} else {
  vy -= 9.81 * dt;
}
controller.move(new Vector3(vx * dt, vy * dt, vz * dt));
```

**Keep a small downward speed while grounded (-1 above)** rather than 0: the controller only snaps to the ground, and slides down slopes that are too steep, when it is moving down. How large it is makes no difference on slopes it can stand on: it walks those at full speed, up, down and along.

---

## Lifts, Turntables and Rafts

What moves takes along the characters that stand on it, and turns them with it. There is nothing to write for that. A platform is a node with a kinematic rigid body, and a script just moves the node:

<<< @/../src/tut-80/main.js#platforms

Nodes with a collider and no rigid body take characters along as well, and so do dynamic bodies such as crates and vehicles. Characters walk on all of them as on any ground, and also go along in steps in which `move` is not called.

- Once off the platform, a character does not keep its speed by itself. Add `controller.groundVelocity` to a jump, or the platform moves away from under it. The example does so in the `move` code above.
- Where a wall or a ceiling is in the way, the character stays there and the platform goes on under it.
- If a script sets which way the character looks, that counts.
- A character that stands on the head of another is not taken along.

---

## Tuning

| Property | Default | Effect |
| --- | --- | --- |
| `height`, `radius` | 1.8, 0.3 | Capsule total height and radius |
| `skinWidth` | 0.02 | Gap kept from obstacles. Too small and it gets stuck in corners, too large and it hovers visibly |
| `slopeLimit` | 45° | Steepest slope it walks up |
| `slideSlope` | 30° | Steeper than this, it cannot stand and slides down |
| `stepHeight`, `stepMinWidth` | 0.3, 0.2 | Highest step it walks up, and the narrowest step top; `stepHeight` 0 turns stepping off |
| `snapToGround` | 0.2 | Largest drop it follows down slopes and steps; 0 turns it off |
| `pushBodies` | true | Shoves dynamic bodies it walks into |
| `characterMass` | 70 | Mass used for shoving them |
| `layer` | 0 | Collision layer |

In the example the 0.25 m steps can be walked up; the 0.5 m ledge is higher than `stepHeight` and has to be jumped; the red 55° ramp is steeper than `slopeLimit`, so it cannot be climbed, and standing on it slides you down.

---

## Notes

- **Move in the fixed step** (`world.on('fixedupdate')` or a script's `onFixedUpdate`) to make walking speed independent of the frame rate and results reproducible. Moving by frame time in `onUpdate` works too, but varies slightly with the frame rate.
- `move` sees the world as the last simulation step left it, like queries; several calls within one step each start from the latest position.
- The character's node receives `triggerenter` on its `node.physics` when it walks into a trigger. It raises no `collisionenter` against static objects (kinematic and static bodies have no contact events between them); what it ran into is in the result of `move`.
- The capsule turns with its node: turn the node about the vertical axis only, tilting it tilts the capsule.
- Setting the node's position teleports the character (respawning, portals): it is there at once, whether set in `onUpdate` or `onFixedUpdate`, having collided with nothing on the way; making sure it does not land in a wall is up to you (an `overlap` query tells). Walk it with `move` as usual.
- A character that overlaps another one, or that a door or lift moved by a script has run into, is taken out of it by its next calls of `move`, also those that move it nowhere. One for which `move` is never called stays where it is.
- After a teleport, `isGrounded` and `groundNormal` keep what the last `move` found until the next one.
- Setting `node.physics` to `null` disposes the old `NodePhysics` along with its character controller, which cannot be reused afterwards; create a new one to enable it again.

---

## Walking Relative to the Camera, Getting In and Out of a Car

The example below combines the character controller, the built-in follow camera (see [Camera Collision](en/physics-camera.md)) and input action maps: walking is turned to the camera's heading, pressing F next to the car gets in, and getting out creates a new character controller.

<<< @/../src/tut-87/main.js#input

<div class="showcase" case="tut-87"></div>
