
# Skeletal Animation

In skeletal animation, each vertex of a model is influenced by one or more **joints (bones)** that define how the mesh deforms and moves. This technique is primarily used for animating characters, creatures, and other articulated objects.

Skeletal animations are usually loaded from models or animation assets. Once loaded, an `AnimationSet` can play and blend them, generate masked clips, or retarget compatible humanoid animations between rigs.

## Example

```javascript
// Load a model that contains skeletal animation.
const model = await getEngine().resourceManager.instantiatePrefab(
  scene.rootNode,
  '/assets/CesiumMan.zprefab'
);

const animationNames = model.animationSet.getAnimationNames();

// Play the first animation included in the model
model.animationSet.playAnimation(animationNames[0], {
  // Number of loops; use 0 for infinite looping (default is 0)
  repeat: 0,
  // Playback speed multiplier; higher = faster, negative = reverse playback (default is 1)
  speedRatio: 1,
  // Weight for animation blending (default is 1)
  weight: 1,
  // Duration for fade-in effect, in seconds; set to 0 for instant start.
  // Often used with stopAnimation()'s fadeOut parameter for seamless cross-fading.
  fadeIn: 0
});

// ...

// Stop playback of the animation
model.animationSet.stopAnimation(animationNames[0]);
```

<div class="showcase" case="tut-24"></div>

## AnimationMask

`AnimationMask` creates a new `AnimationClip` from an existing skeletal clip and keeps only the tracks that affect selected joints. The generated clip is a normal animation clip, so it can be played with `playAnimation()` and blended with other clips. A common use case is splitting a full-body animation into upper-body, lower-body, or one-side limb clips, such as running with the legs while the upper body plays an aiming or waving animation.

Use `AnimationSet.createSkeletalMaskedAnimation(sourceName, targetName, options)` to create a masked clip:

```javascript
// Split a full-body clip into upper-body and lower-body clips.
model.animationSet.createSkeletalMaskedAnimation('walk', 'walk_upper', {
  type: 'humanoid',
  preset: 'upperBody'
});

model.animationSet.createSkeletalMaskedAnimation('walk', 'walk_lower', {
  type: 'humanoid',
  preset: 'lowerBody'
});

// Complementary masks can play together without affecting unrelated body parts.
model.animationSet.playAnimation('walk_upper');
model.animationSet.playAnimation('walk_lower');
```

Humanoid rigs can use semantic masks:

- `preset` supports `fullBody`, `upperBody`, `lowerBody`, `head`, `arms`, `leftArm`, `rightArm`, `legs`, `leftLeg`, and `rightLeg`.
- `includeBody` / `excludeBody` add or remove joints by `HumanoidBodyRig` semantic names.
- `includeLeftHand`, `includeRightHand`, `excludeLeftHand`, and `excludeRightHand` control hand joints by semantic names.
- `includeDescendants` controls whether selected or excluded joints also affect all descendants. Humanoid semantic masks default to `true`.

```javascript
import { HumanoidBodyRig } from '@zephyr3d/scene';

// Keep only the left arm and its descendants, without root motion.
model.animationSet.createSkeletalMaskedAnimation('attack', 'attack_left_arm', {
  type: 'humanoid',
  includeBody: [HumanoidBodyRig.LeftUpperArm],
  includeDescendants: true,
  rootMotion: 'exclude'
});
```

Non-humanoid rigs can use joint-name masks:

```javascript
// Select Spine and its descendants, but remove the LeftHand branch.
model.animationSet.createSkeletalMaskedAnimation('full_body', 'upper_without_left_hand', {
  type: 'joints',
  include: ['Spine'],
  exclude: ['LeftHand'],
  includeDescendants: true
});
```

`rootMotion` controls how root translation tracks are copied. Valid values are `include`, `exclude`, and `only`. When omitted, `fullBody` and `lowerBody` humanoid masks include root motion by default, while other masks exclude it. `unsupportedTracks` can be `skip` or `error`, controlling whether non-node-transform tracks are skipped or fail clip creation.

## Skeletal Animation Retargeting

Skeletal animation retargeting copies a humanoid animation from one character to another. Zephyr3D uses `AnimationSet.copyHumanoidAnimationFrom()` for this. It matches joints through `HumanoidBodyRig` / `HumanoidHandRig` semantic mappings instead of joint names, so source and destination skeletons may use different bone names.

Requirements:

- Both the source and destination rigs need `humanoidJointMapping`.
- The source clip must resolve to exactly one rig.
- The destination `AnimationSet` must not already contain an animation with the target name.
- Unmapped joints are skipped. Non-root joint translation tracks are skipped by default to keep the destination skeleton proportions.

```javascript
// sourceModel provides the motion; targetModel is the character that will play it.
const retargeted = targetModel.animationSet.copyHumanoidAnimationFrom(
  sourceModel.animationSet,
  'walk',
  'walk_retargeted',
  {
    // Default is scaled, which scales root motion by the target leg length.
    rootMotion: 'scaled',
    // Locking Y keeps the target bind-pose height for root motion.
    lockRootMotionAxes: { y: true }
  }
);

if (retargeted) {
  targetModel.animationSet.playAnimation('walk_retargeted', {
    fadeIn: 0.2
  });
}
```

`rootMotion` supports these modes:

- `scaled`: default mode. Retargets root motion and scales it to the destination rig size.
- `copy`: retargets root motion without scaling translation.
- `locked`: writes a constant destination bind-pose root translation.
- `none`: does not generate a root translation track.

`rootMotionScale` can be `legLength`, `none`, or a number. `lockRootMotionAxes` can lock any of `x`, `y`, and `z`. If an asset really needs non-root joint translation tracks, set `jointTranslations: 'preserve'`.

<div class="showcase" case="tut-55"></div>

## Root Motion

Many actions carry their movement in the animation: the body moves forward when vaulting, and up when climbing onto a ledge. Played as is, that movement only shows on the skeleton; the character's node and its character controller stay put, and the body snaps back when the action ends. Set `rootMotion` when playing, and the root joint's movement is taken out of the pose and handed to you to move the character with:

```javascript
const animSet = model.animationSet;
animSet.play('climb_up', { repeat: 1, rootMotion: 'xyz' });

// Each physics step, move the character controller by what was taken out
const delta = new Vector3();
scene.physicsWorld.on('fixedupdate', () => {
  controller.move(animSet.consumeRootMotion(delta));
});
```

- `'xyz'`: all of it; the root joint stays where the clip's first frame puts it. Suits one-off actions such as vaulting and climbing up.
- `'xz'`: only the movement across the ground (world X and Z); bobbing up and down stays in the pose, and gravity is still yours. Suits walking and running.
- `'none'`: the default; nothing is taken out.

The root joint is the rig's root joint when the clip has a translation track for it, otherwise the humanoid hips, as in Mixamo animations.

`consumeRootMotion()` returns the world space movement taken out since the last call, and starts over. Unread movement keeps adding up, so call it regularly while root motion is on, and drop what you don't need. The movement is worked out when the `AnimationSet` updates, before the frame's physics steps, so read it in the fixed update and pass it to `move()`: a frame's movement is then made in that frame's first physics step.

When several clips play at once, root motion is blended with the weights their poses are blended with. A clip without root motion that drives the same joint takes part with no movement, so root motion fades in and out with cross fades.

Two more methods:

- `animSet.extractRootMotion(name, startTime, endTime)`: a clip's root motion between two of its times, put into world space through the current world transform of the root joint's parent. Use it to work out where an action ends up, or its average speed, in advance.
- `playback.previousTime`: the time before the last update; with `playback.time`, the part of the clip played this frame.

Notes:

- This `rootMotion` is not the option of the same name for masks and retargeting: those decide which tracks are copied, this decides whether the movement is taken out when playing. When retargeting, do not set `rootMotion` to `none` or `locked`, or there is no movement left to take.
- Playbacks with root motion do not take the baked pose path of `gpuAnimation`.
- Only translation is taken out, not rotation.

### Warping to a Target

The movement in an action is made for one setting: a climb-up clip climbs onto a ledge of one height, a vault clip takes off from one distance. `RootMotionWarp` warps the root motion over a window of the clip so that the character arrives exactly at a given position when the window ends, and the same clip climbs onto ledges of other heights and vaults walls at other distances:

```javascript
const playback = animSet.play('climb_up', { repeat: 1, rootMotion: 'xyz' });
// Aim at the target from 0.2 to 1.1 s into the clip; at 1.1 s the character stands on the ledge
const warp = new RootMotionWarp(playback, 0.2, 1.1, ledgeTop);
warp.ignoreVertical = false;

const delta = new Vector3();
scene.physicsWorld.on('fixedupdate', () => {
  animSet.consumeRootMotion(delta);
  warp.process(delta, character.getWorldPosition());
  controller.move(delta);
});
```

Within the window, the movement the clip has left until the window's end is stretched along its way and sheared toward the target: the path keeps its shape and ends at the target. If the clip itself stays in place in the window, the character moves to the target in a straight line, easing in and out. Movement before the window passes through as is, and after it the clip carries on.

- The target is where the character's position (the point root motion moves, usually at the feet) should be when the window ends, in world space. Change `warp.target` within the window and the rest of it aims at the new target.
- `ignoreVertical` defaults to true: the warp aims across the ground only, at the target's spot at the character's own height, which flattens any rise or fall of the clip within the window. That suits movement on the ground; set it to false for climbing up or dropping down, to reach the target's height.
- `maxSpeedClampRatio` limits the warped movement to that many times the clip's speed, 0 (the default) for no limit. A target much farther than the clip goes is then reached late rather than with a lunge.
- The warp bends the path the clip actually takes within the window. A clip that sways in place (such as an idle whose root motion comes from the hips) played with root motion has its sway stretched toward the target, pulling the character back and forth. Play actions that stay in place with `rootMotion: 'none'`: the warp then counts the clip as staying in place, and moves the character straight to the target.
- Pass every movement read with `consumeRootMotion()` to `process()`; it works out its part of the warp from the clip times played since the last call. It takes effect from the first read after the playback passed the window's start, and replaces the root motion of all playbacks while in effect. It ends once past the window's end, or when the playback stops or goes back in time (looping back to the start, seeking back), and passes movement through after that. `warp.state` tells whether it is `waiting`, `active` or `ended`.
- Only translation is warped; turning is up to the script.
