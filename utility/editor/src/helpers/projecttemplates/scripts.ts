/**
 * Scripts the project templates write into new projects. They are the project's own from then on,
 * so they are written to be read and changed: plain engine API, comments on what to change.
 */

export const THIRD_PERSON_PLAYER_SCRIPT = `import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { Camera, SceneNode } from '@zephyr3d/scene';
import {
  FollowCameraController,
  getApp,
  getInput,
  InputActionMap,
  RuntimeScript,
  scriptProp
} from '@zephyr3d/scene';

/**
 * Third-person player. Attach it to a node with a character controller (Physics > Character);
 * it moves the node and makes the scene's main camera follow it.
 *
 * Keyboard and mouse: click to capture the mouse, WASD or the arrow keys walk, Shift runs,
 * Space jumps, the mouse turns the camera and the wheel zooms. Gamepad: left stick walks,
 * LB runs, A jumps, right stick turns the camera, D-pad zooms.
 */
export default class extends RuntimeScript<SceneNode> {
  @scriptProp({ type: 'float', label: 'Walk Speed', description: 'Meters per second when walking', default: 3, minValue: 0 })
  walkSpeed = 3;

  @scriptProp({ type: 'float', label: 'Run Speed', description: 'Meters per second while run is held', default: 6, minValue: 0 })
  runSpeed = 6;

  @scriptProp({ type: 'float', label: 'Jump Speed', description: 'Higher values jump higher', default: 5, minValue: 0 })
  jumpSpeed = 5;

  @scriptProp({ type: 'float', label: 'Gravity', description: 'Higher values fall faster and jump lower', default: 9.81, minValue: 0 })
  gravity = 9.81;

  @scriptProp({ type: 'float', label: 'Turn Speed', description: 'How quickly the character turns to face where it walks', default: 10, minValue: 0 })
  turnSpeed = 10;

  @scriptProp({ type: 'float', label: 'Camera Distance', description: 'How far behind the character the camera stays', default: 4.5, minValue: 1 })
  cameraDistance = 4.5;

  @scriptProp({ type: 'float', label: 'Fall Limit', description: 'Falling below this height puts the character back where it started', default: -20 })
  fallLimit = -20;

  private host: SceneNode = null;
  private camera: Camera = null;
  private follow: FollowCameraController = null;
  private hint: HTMLElement = null;
  private readonly actions = new InputActionMap('third-person', {
    move: {
      type: 'vector2',
      bindings: [
        { keys2d: { up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD' } },
        { keys2d: { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' } },
        { pad: 'LS' }
      ]
    },
    run: { type: 'button', bindings: [{ key: 'ShiftLeft' }, { key: 'ShiftRight' }, { pad: 'LB' }] },
    jump: { type: 'button', bindings: [{ key: 'Space' }, { pad: 'A' }] },
    look: {
      type: 'vector2',
      unbounded: true,
      bindings: [
        { pointer: 'delta', scale: 0.003 },
        { pad: 'RS', scale: 2.5, perSecond: true }
      ]
    },
    zoom: {
      type: 'axis',
      unbounded: true,
      bindings: [
        { wheel: 'y', scale: 0.001 },
        { pad: 'DPadDown', scale: 1.5, perSecond: true },
        { pad: 'DPadUp', scale: -1.5, perSecond: true }
      ]
    }
  });
  private verticalSpeed = 0;
  private jumpRequested = false;
  private facing = 0;
  private readonly start = new Vector3();
  private readonly onPointerDown = () => {
    // Mouse look needs the pointer captured, which needs a click
    if (!getInput().pointerLocked) {
      void getInput().requestPointerLock();
    }
  };

  onAttached(host: SceneNode) {
    this.host = host;
    this.start.set(host.position);
    // The character's model faces +Z: start facing the way the node is turned
    const forward = host.worldMatrix.transformVectorAffine(new Vector3(0, 0, 1), new Vector3());
    this.facing = Math.atan2(forward.x, forward.z);
    getInput().addActionMap(this.actions);
    getApp().on('pointerdown', this.onPointerDown);
    this.camera = host.scene?.mainCamera ?? null;
    if (this.camera) {
      this.follow = new FollowCameraController(host, {
        mode: 'free',
        pivotOffset: new Vector3(0, 1.5, 0),
        armLength: this.cameraDistance,
        positionLag: 12,
        minPitch: -0.6
      });
      // Start behind the character
      this.follow.yaw = this.facing + Math.PI;
      this.camera.controller = this.follow;
    }
    this.hint = showHint('Click to capture the mouse - WASD walk, Shift run, Space jump, mouse look, wheel zoom');
  }

  onUpdate() {
    if (this.follow) {
      const look = this.actions.vector2('look');
      this.follow.addLookInput(look.x, look.y);
      this.follow.addZoomInput(this.actions.value('zoom'));
    }
    // Kept until the next physics step, which may come in a later frame
    this.jumpRequested ||= this.actions.pressed('jump');
    if (this.hint) {
      this.hint.style.opacity = getInput().pointerLocked ? '0' : '1';
    }
  }

  onFixedUpdate(dt: number) {
    const character = this.host?.physics?.character;
    if (!character) {
      return;
    }
    // Walk relative to the direction the camera looks
    const move = this.actions.vector2('move');
    const yaw = this.follow ? this.follow.yaw : this.facing + Math.PI;
    const sin = Math.sin(yaw);
    const cos = Math.cos(yaw);
    const x = move.x * cos - move.y * sin;
    const z = -move.x * sin - move.y * cos;
    const speed = this.actions.isDown('run') ? this.runSpeed : this.walkSpeed;
    if (character.isGrounded) {
      // A small downward speed keeps the character pressed to the ground
      this.verticalSpeed = this.jumpRequested ? this.jumpSpeed : -1;
    } else {
      this.verticalSpeed -= this.gravity * dt;
    }
    this.jumpRequested = false;
    character.move(new Vector3(x * speed * dt, this.verticalSpeed * dt, z * speed * dt));
    // Turn to face where it walks
    if (x * x + z * z > 1e-4) {
      let delta = Math.atan2(x, z) - this.facing;
      delta = Math.atan2(Math.sin(delta), Math.cos(delta));
      const step = this.turnSpeed * dt;
      this.facing += Math.max(-step, Math.min(step, delta));
      this.host.rotation = Quaternion.fromAxisAngle(Vector3.axisPY(), this.facing);
    }
    if (this.host.position.y < this.fallLimit) {
      this.host.position.set(this.start);
      this.verticalSpeed = 0;
    }
  }

  onDetached() {
    getApp().off('pointerdown', this.onPointerDown);
    getInput().removeActionMap(this.actions);
    getInput().exitPointerLock();
    if (this.camera && this.camera.controller === this.follow) {
      this.camera.controller = null;
    }
    this.hint?.remove();
    this.hint = null;
    this.follow = null;
    this.camera = null;
    this.host = null;
  }
}

/** A line of help in the corner of the page, faded out while the mouse is captured */
function showHint(text: string) {
  if (typeof document === 'undefined') {
    return null;
  }
  const hint = document.createElement('div');
  hint.textContent = text;
  hint.style.cssText =
    'position:fixed;left:12px;bottom:12px;padding:6px 10px;border-radius:4px;background:rgba(0,0,0,0.5);' +
    'color:#fff;font:13px system-ui,sans-serif;pointer-events:none;z-index:5;transition:opacity 0.3s';
  document.body.appendChild(hint);
  return hint;
}
`;

export const FIRST_PERSON_PLAYER_SCRIPT = `import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { Camera, SceneNode } from '@zephyr3d/scene';
import { getApp, getInput, InputActionMap, RuntimeScript, scriptProp } from '@zephyr3d/scene';

/**
 * First-person player. Attach it to a node with a character controller (Physics > Character);
 * it moves the node and puts the scene's main camera at its eyes.
 *
 * Keyboard and mouse: click to capture the mouse, WASD or the arrow keys walk, Shift runs,
 * Space jumps, the mouse looks around, the left button pushes what is in front of you.
 * Gamepad: left stick walks, LB runs, A jumps, right stick looks, RT pushes.
 */
export default class extends RuntimeScript<SceneNode> {
  @scriptProp({ type: 'float', label: 'Walk Speed', description: 'Meters per second when walking', default: 3.5, minValue: 0 })
  walkSpeed = 3.5;

  @scriptProp({ type: 'float', label: 'Run Speed', description: 'Meters per second while run is held', default: 6.5, minValue: 0 })
  runSpeed = 6.5;

  @scriptProp({ type: 'float', label: 'Jump Speed', description: 'Higher values jump higher', default: 5, minValue: 0 })
  jumpSpeed = 5;

  @scriptProp({ type: 'float', label: 'Gravity', description: 'Higher values fall faster and jump lower', default: 9.81, minValue: 0 })
  gravity = 9.81;

  @scriptProp({ type: 'float', label: 'Eye Height', description: 'Height of the view above the feet', default: 1.6, minValue: 0 })
  eyeHeight = 1.6;

  @scriptProp({ type: 'float', label: 'Mouse Sensitivity', description: 'How far the view turns for a mouse movement', default: 0.0025, minValue: 0 })
  mouseSensitivity = 0.0025;

  @scriptProp({ type: 'float', label: 'Push Strength', description: 'How hard a click pushes the object in front of you', default: 12, minValue: 0 })
  pushStrength = 12;

  @scriptProp({ type: 'float', label: 'Reach', description: 'How far away an object can be pushed, in meters', default: 4, minValue: 0 })
  reach = 4;

  @scriptProp({ type: 'float', label: 'Fall Limit', description: 'Falling below this height puts the player back where it started', default: -20 })
  fallLimit = -20;

  private host: SceneNode = null;
  private camera: Camera = null;
  private hint: HTMLElement = null;
  private crosshair: HTMLElement = null;
  private readonly actions = new InputActionMap('first-person', {
    move: {
      type: 'vector2',
      bindings: [
        { keys2d: { up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD' } },
        { keys2d: { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' } },
        { pad: 'LS' }
      ]
    },
    run: { type: 'button', bindings: [{ key: 'ShiftLeft' }, { key: 'ShiftRight' }, { pad: 'LB' }] },
    jump: { type: 'button', bindings: [{ key: 'Space' }, { pad: 'A' }] },
    push: { type: 'button', bindings: [{ mouse: 0 }, { pad: 'RT' }] },
    // In radians; bound in onAttached, once the mouse sensitivity is known
    look: { type: 'vector2', unbounded: true, bindings: [] }
  });
  private yaw = 0;
  private pitch = 0;
  private verticalSpeed = 0;
  private jumpRequested = false;
  private pushRequested = false;
  private readonly start = new Vector3();
  private readonly onPointerDown = () => {
    // Mouse look needs the pointer captured, which needs a click
    if (!getInput().pointerLocked) {
      void getInput().requestPointerLock();
    }
  };

  onAttached(host: SceneNode) {
    this.host = host;
    this.start.set(host.position);
    // Start looking the way the node is turned; a camera looks along its -Z
    const forward = host.worldMatrix.transformVectorAffine(new Vector3(0, 0, -1), new Vector3());
    this.yaw = Math.atan2(-forward.x, -forward.z);
    this.pitch = 0;
    this.actions.setBindings('look', [
      { pointer: 'delta', scale: this.mouseSensitivity },
      { pad: 'RS', scale: 2.5, perSecond: true }
    ]);
    getInput().addActionMap(this.actions);
    getApp().on('pointerdown', this.onPointerDown);
    this.camera = host.scene?.mainCamera ?? null;
    if (this.camera) {
      // This script places the camera itself
      this.camera.controller = null;
    }
    this.hint = showOverlay(
      'position:fixed;left:12px;bottom:12px;padding:6px 10px;border-radius:4px;background:rgba(0,0,0,0.5);' +
        'color:#fff;font:13px system-ui,sans-serif;pointer-events:none;z-index:5;transition:opacity 0.3s',
      'Click to capture the mouse - WASD walk, Shift run, Space jump, mouse look, click to push'
    );
    this.crosshair = showOverlay(
      'position:fixed;left:50%;top:50%;width:6px;height:6px;margin:-3px 0 0 -3px;border-radius:50%;' +
        'background:rgba(255,255,255,0.8);box-shadow:0 0 2px rgba(0,0,0,0.8);pointer-events:none;z-index:5',
      ''
    );
  }

  onUpdate() {
    const look = this.actions.vector2('look');
    // Moving the mouse right turns right, up looks up
    this.yaw -= look.x;
    this.pitch = Math.max(-1.5, Math.min(1.5, this.pitch + look.y));
    this.jumpRequested ||= this.actions.pressed('jump');
    // A click that captures the mouse does not push
    this.pushRequested ||=
      this.actions.pressed('push') && (getInput().lastDevice === 'gamepad' || getInput().pointerLocked);
    if (this.hint) {
      this.hint.style.opacity = getInput().pointerLocked ? '0' : '1';
    }
  }

  onFixedUpdate(dt: number) {
    const character = this.host?.physics?.character;
    if (!character) {
      return;
    }
    // Walk relative to the direction you look
    const move = this.actions.vector2('move');
    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    const x = move.x * cos - move.y * sin;
    const z = -move.x * sin - move.y * cos;
    const speed = this.actions.isDown('run') ? this.runSpeed : this.walkSpeed;
    if (character.isGrounded) {
      // A small downward speed keeps the player pressed to the ground
      this.verticalSpeed = this.jumpRequested ? this.jumpSpeed : -1;
    } else {
      this.verticalSpeed -= this.gravity * dt;
    }
    this.jumpRequested = false;
    character.move(new Vector3(x * speed * dt, this.verticalSpeed * dt, z * speed * dt));
    // The body turns with the view; its capsule is round, so this only matters to child nodes
    this.host.rotation = Quaternion.fromAxisAngle(Vector3.axisPY(), this.yaw);
    if (this.pushRequested) {
      this.pushRequested = false;
      this.push();
    }
    if (this.host.position.y < this.fallLimit) {
      this.host.position.set(this.start);
      this.verticalSpeed = 0;
    }
  }

  onLateUpdate() {
    if (!this.camera || !this.host) {
      return;
    }
    // After physics has stepped, so the view follows the body as drawn this frame
    const feet = this.host.getWorldPosition();
    this.camera.position.setXYZ(feet.x, feet.y + this.eyeHeight, feet.z);
    this.camera.rotation = Quaternion.multiply(
      Quaternion.fromAxisAngle(Vector3.axisPY(), this.yaw),
      Quaternion.fromAxisAngle(Vector3.axisPX(), this.pitch)
    );
  }

  onDetached() {
    getApp().off('pointerdown', this.onPointerDown);
    getInput().removeActionMap(this.actions);
    getInput().exitPointerLock();
    this.hint?.remove();
    this.crosshair?.remove();
    this.hint = null;
    this.crosshair = null;
    this.camera = null;
    this.host = null;
  }

  /** Pushes the dynamic body the view points at, within reach */
  private push() {
    const world = this.host.scene?.physicsWorld;
    if (!world) {
      return;
    }
    const feet = this.host.getWorldPosition();
    const eye = new Vector3(feet.x, feet.y + this.eyeHeight, feet.z);
    const cosPitch = Math.cos(this.pitch);
    const direction = new Vector3(
      -Math.sin(this.yaw) * cosPitch,
      Math.sin(this.pitch),
      -Math.cos(this.yaw) * cosPitch
    );
    const hit = world.raycast(eye, direction, this.reach, { exclude: this.host.physics });
    if (hit?.body && hit.body.motionType === 'dynamic') {
      hit.body.applyImpulse(Vector3.scale(direction, this.pushStrength, new Vector3()));
    }
  }
}

/** An element over the page, without the mouse reaching it */
function showOverlay(style: string, text: string) {
  if (typeof document === 'undefined') {
    return null;
  }
  const element = document.createElement('div');
  element.textContent = text;
  element.style.cssText = style;
  document.body.appendChild(element);
  return element;
}
`;

export const ORBIT_VIEWER_SCRIPT = `import { Vector3 } from '@zephyr3d/base';
import type { Camera } from '@zephyr3d/scene';
import { getInput, InputActionMap, RuntimeScript, scriptProp } from '@zephyr3d/scene';

/**
 * Orbit viewer for presenting a model. Attach it to the scene's camera: dragging with the left
 * mouse button turns the view around the target, the wheel zooms, and after a few seconds
 * without input the view turns slowly on its own. Gamepad: right stick turns, D-pad zooms.
 *
 * The view starts from where the camera is placed in the editor.
 */
export default class extends RuntimeScript<Camera> {
  @scriptProp({ type: 'vec3', label: 'Target', description: 'The point the view turns around and looks at', default: [0, 1, 0] })
  target: number[] = [0, 1, 0];

  @scriptProp({ type: 'float', label: 'Min Distance', description: 'How close the wheel can zoom in', default: 1.5, minValue: 0.1 })
  minDistance = 1.5;

  @scriptProp({ type: 'float', label: 'Max Distance', description: 'How far the wheel can zoom out', default: 10, minValue: 0.1 })
  maxDistance = 10;

  @scriptProp({ type: 'float', label: 'Lowest Angle', description: 'How far below the target the view can go, in degrees', default: -5 })
  minPitch = -5;

  @scriptProp({ type: 'float', label: 'Highest Angle', description: 'How far above the target the view can go, in degrees', default: 75 })
  maxPitch = 75;

  @scriptProp({ type: 'float', label: 'Drag Speed', description: 'How far the view turns for a mouse drag', default: 0.006, minValue: 0 })
  dragSpeed = 0.006;

  @scriptProp({ type: 'float', label: 'Auto Turn Speed', description: 'How fast the view turns on its own, in degrees per second; 0 to stop it', default: 8 })
  autoTurnSpeed = 8;

  @scriptProp({ type: 'float', label: 'Auto Turn Delay', description: 'Seconds without input before the view turns on its own', default: 4, minValue: 0 })
  autoTurnDelay = 4;

  private camera: Camera = null;
  private readonly actions = new InputActionMap('orbit-viewer', {
    drag: { type: 'button', bindings: [{ mouse: 0 }] },
    pointer: { type: 'vector2', unbounded: true, bindings: [{ pointer: 'delta' }] },
    stick: { type: 'vector2', bindings: [{ pad: 'RS' }] },
    zoom: {
      type: 'axis',
      unbounded: true,
      bindings: [
        { wheel: 'y', scale: 0.001 },
        { pad: 'DPadDown', scale: 1, perSecond: true },
        { pad: 'DPadUp', scale: -1, perSecond: true }
      ]
    }
  });
  private yaw = 0;
  private pitch = 0;
  private distance = 5;
  private idle = 0;

  onAttached(camera: Camera) {
    this.camera = camera;
    // This script places the camera itself
    camera.controller = null;
    // Start from where the camera is
    const eye = camera.getWorldPosition();
    const offset = Vector3.sub(eye, this.targetPoint(), new Vector3());
    this.distance = Math.max(this.minDistance, Math.min(this.maxDistance, offset.magnitude || this.maxDistance));
    this.yaw = Math.atan2(offset.x, offset.z);
    this.pitch = Math.asin(Math.max(-1, Math.min(1, offset.y / (offset.magnitude || 1))));
    getInput().addActionMap(this.actions);
    this.place();
  }

  onUpdate(dt: number) {
    let input = false;
    if (this.actions.isDown('drag')) {
      const pointer = this.actions.vector2('pointer');
      // As if turning the model by hand: dragging right turns it right, dragging down tips its top toward you
      this.yaw -= pointer.x * this.dragSpeed;
      this.pitch -= pointer.y * this.dragSpeed;
      input ||= pointer.x !== 0 || pointer.y !== 0;
    }
    const stick = this.actions.vector2('stick');
    if (stick.x !== 0 || stick.y !== 0) {
      this.yaw -= stick.x * 2 * dt;
      this.pitch -= stick.y * 2 * dt;
      input = true;
    }
    const zoom = this.actions.value('zoom');
    if (zoom !== 0) {
      this.distance *= Math.exp(zoom);
      input = true;
    }
    this.idle = input ? 0 : this.idle + dt;
    if (this.idle > this.autoTurnDelay) {
      this.yaw += ((this.autoTurnSpeed * Math.PI) / 180) * dt;
    }
    this.place();
  }

  onDetached() {
    getInput().removeActionMap(this.actions);
    this.camera = null;
  }

  private targetPoint() {
    const t = this.target ?? [0, 0, 0];
    return new Vector3(t[0] ?? 0, t[1] ?? 0, t[2] ?? 0);
  }

  private place() {
    if (!this.camera) {
      return;
    }
    const toRad = Math.PI / 180;
    this.pitch = Math.max(this.minPitch * toRad, Math.min(this.maxPitch * toRad, this.pitch));
    this.distance = Math.max(this.minDistance, Math.min(this.maxDistance, this.distance));
    const target = this.targetPoint();
    const cosPitch = Math.cos(this.pitch);
    const eye = new Vector3(
      target.x + Math.sin(this.yaw) * cosPitch * this.distance,
      target.y + Math.sin(this.pitch) * this.distance,
      target.z + Math.cos(this.yaw) * cosPitch * this.distance
    );
    this.camera.lookAt(eye, target, Vector3.axisPY());
  }
}
`;

export const TURNTABLE_SCRIPT = `import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { SceneNode } from '@zephyr3d/scene';
import { RuntimeScript, scriptProp } from '@zephyr3d/scene';

/** Turns its node slowly about the vertical axis, as on a turntable. */
export default class extends RuntimeScript<SceneNode> {
  @scriptProp({ type: 'float', label: 'Speed', description: 'Degrees per second; negative turns the other way', default: 20 })
  speed = 20;

  private host: SceneNode = null;
  private readonly base = new Quaternion();
  private angle = 0;

  onAttached(host: SceneNode) {
    this.host = host;
    // Turns on top of the rotation the node was given in the editor
    this.base.set(host.rotation);
    this.angle = 0;
  }

  onUpdate(dt: number) {
    if (!this.host) {
      return;
    }
    this.angle += ((this.speed * Math.PI) / 180) * dt;
    this.host.rotation = Quaternion.multiply(
      Quaternion.fromAxisAngle(Vector3.axisPY(), this.angle),
      this.base
    );
  }

  onDetached() {
    this.host = null;
  }
}
`;
