import type { Vector3 } from '@zephyr3d/base';
import { Vector4 } from '@zephyr3d/base';
import type { Scene } from '@zephyr3d/scene';
import { LambertMaterial, Mesh, SphereShape } from '@zephyr3d/scene';
import type { Climber, MoveReading } from './climb/climber';

function marker(scene: Scene, r: number, g: number, b: number) {
  const m = new LambertMaterial();
  m.albedoColor = new Vector4(r, g, b, 1);
  const mesh = new Mesh(scene, new SphereShape({ radius: 0.06 }), m);
  mesh.castShadow = false;
  mesh.showState = 'hidden';
  return mesh;
}

function show(mesh: Mesh, at: Vector3 | undefined) {
  mesh.showState = at ? 'visible' : 'hidden';
  if (at) {
    mesh.position.set(at);
  }
}

function ratio(reading: MoveReading) {
  return reading.wanted !== 0
    ? `${reading.moved.toFixed(2)} / ${reading.wanted.toFixed(2)} m (${((reading.moved / reading.wanted) * 100).toFixed(0)}%)`
    : '-';
}

/** Marks the points the last ledge probe touched, and writes the climber's state as text. */
export class ClimbDebug {
  private readonly _wall: Mesh;
  private readonly _top: Mesh;
  private readonly _stand: Mesh;
  private _fps: number;

  constructor(scene: Scene) {
    // Red: wall hit by the forward probe; green: top hit by the downward probe; blue: where the feet stand on top
    this._wall = marker(scene, 1, 0.2, 0.15);
    this._top = marker(scene, 0.2, 1, 0.3);
    this._stand = marker(scene, 0.25, 0.45, 1);
    this._fps = 60;
  }
  update(climber: Climber, frameSeconds: number) {
    show(this._wall, climber.points.wall);
    show(this._top, climber.points.top);
    show(this._stand, climber.points.stand);
    if (frameSeconds > 0) {
      this._fps += (1 / frameSeconds - this._fps) * 0.05;
    }
  }
  text(climber: Climber) {
    const feet = climber.feet();
    return [
      `FPS          ${this._fps.toFixed(0)}`,
      `state        ${climber.state}`,
      `grounded     ${climber.controller.isGrounded}`,
      `feet         (${feet.x.toFixed(2)}, ${feet.y.toFixed(2)}, ${feet.z.toFixed(2)})`,
      `last probes  ${climber.history.length > 0 ? climber.history.join('\n             ') : '-'}`,
      `H1 ladder rise   ${ratio(climber.ladderRise)}`,
      `H2 shimmy along  ${ratio(climber.shimmyAlong)}`,
      `H3 height drift  ${climber.climbDrift.toFixed(3)} m`
    ].join('\n');
  }
}
