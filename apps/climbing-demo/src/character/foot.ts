import { Vector3 } from '@zephyr3d/base';
import type { AnimationRootMotionMode, PlayAnimationOptions } from '@zephyr3d/scene';
import type { ClimbFit, FootAnimator } from '../climb/climb_animation';
import { clipFactsText } from '../climb/climb_animation';
import type { ClipChannel } from '../climb/clip_channel';
import type { Walker } from '../walker';
import type { FootClip, FootClips } from './character';

/** Off the ground without a jump, longer than this is a fall rather than a step down, seconds */
const AIR_GRACE = 0.15;
/** A jump stays a jump this long even if the capsule has not left the ground, seconds */
const MIN_AIR = 0.1;
/** Landing faster than this plays the landing clip, m/s */
const LAND_SPEED = 2;
/** Cross fade into the landing clip, seconds */
const LAND_FADE = 0.08;
/** Walking on, the landing clip plays this long before walking takes over, seconds */
const LAND_MOVING_HOLD = 0.15;

/**
 * Plays the clips on foot for what the walker does: walking or standing, and jumping, falling and
 * landing.
 */
export class FootAnimation implements FootAnimator {
  readonly clips: FootClips;
  /** Speed of the walk clip's own movement, m/s */
  readonly walkSpeed: number;
  private readonly _walker: Walker;
  private readonly _channel: ClipChannel;
  private readonly _fit: ClimbFit;
  private readonly _offset: Vector3;
  private _walking: boolean;
  /** Jumps seen of the walker's count */
  private _jumps: number;
  /** Jumping or falling */
  private _inAir: boolean;
  /** Time off the ground, seconds */
  private _airTime: number;
  /** Downward speed on the last step in the air, m/s */
  private _fallSpeed: number;
  /** Time the landing clip has played, seconds */
  private _landTime: number;

  /** @param fit - Its cross fade is used between the clips */
  constructor(walker: Walker, channel: ClipChannel, clips: FootClips, fit: ClimbFit) {
    this.clips = clips;
    this._walker = walker;
    this._channel = channel;
    this._fit = fit;
    this._offset = new Vector3();
    this._walking = false;
    this._jumps = walker.jumps;
    this._inAir = false;
    this._airTime = 0;
    this._fallSpeed = 0;
    this._landTime = 0;
    const walk = clips.clips.walk;
    const distance = Math.hypot(walk.total.x, walk.total.z);
    this.walkSpeed = distance > 1e-3 && walk.duration > 0 ? distance / walk.duration : 1.5;
  }
  /** In the air, the feet of the jump or the fall where the capsule's bottom is */
  get offset() {
    const { ankleHeight, airFeet } = this.clips;
    this._offset.setXYZ(
      0,
      this._inAir ? ankleHeight - (this._channel.current?.name === 'jump' ? airFeet.jump : airFeet.fall) : 0,
      0
    );
    return this._offset;
  }
  update(dt: number, onFoot: boolean) {
    const walker = this._walker;
    const jumped = walker.jumps !== this._jumps;
    this._jumps = walker.jumps;
    if (!onFoot) {
      this._inAir = false;
      this._airTime = 0;
      return;
    }
    const { clips, takeoff, touchdown } = this.clips;
    const fade = this._fit.fade;
    const channel = this._channel;
    // A clip played once cross fades out this long before its end
    const ending = (name: FootClip) => channel.current!.playback.time >= clips[name].duration - fade;
    if (jumped) {
      // From where its feet leave the ground, as the capsule has just left it
      this._inAir = true;
      this._airTime = 0;
      this._walking = false;
      this.play('jump', { repeat: 1, rootMotion: 'xyz', range: { start: takeoff } }, fade);
      return;
    }
    if (!walker.climber.controller.isGrounded) {
      this._airTime += dt;
      this._fallSpeed = Math.max(0, -walker.verticalSpeed);
      this._walking = false;
      // Off an edge rather than down a step
      if (this._airTime > AIR_GRACE) {
        this._inAir = true;
      }
      if (this._inAir && !(channel.isPlaying('jump') && !ending('jump'))) {
        this.loop('fall', 'xyz', 1);
      }
      return;
    }
    if (this._inAir && this._airTime < MIN_AIR) {
      // Jumped, but the capsule is yet to leave the ground
      this._airTime += dt;
      return;
    }
    if (this._inAir) {
      this._inAir = false;
      if (this._fallSpeed > LAND_SPEED) {
        this.play('land', { repeat: 1, rootMotion: 'none', range: { start: touchdown } }, LAND_FADE);
        this._landTime = 0;
      }
    }
    this._airTime = 0;
    this._fallSpeed = 0;
    if (this._walking ? walker.walkRate < 0.2 : walker.walkRate > 0.4) {
      this._walking = !this._walking;
    }
    if (channel.isPlaying('land')) {
      this._landTime += dt;
      if (!ending('land') && !(this._walking && this._landTime > LAND_MOVING_HOLD)) {
        return;
      }
    }
    if (this._walking) {
      this.loop('walk', 'xz', Math.max(0.3, Math.min(3, walker.walkRate / this.walkSpeed)));
    } else {
      this.loop('idle', 'none', 1);
    }
  }
  /** What was measured of the clips on foot */
  factsText() {
    const { clips, takeoff, touchdown, airFeet } = this.clips;
    const lines = (Object.keys(clips) as FootClip[]).map((name) => clipFactsText(name, clips[name]));
    lines.push(
      `walk ${this.walkSpeed.toFixed(2)} m/s`,
      `jump leaves the ground at ${takeoff.toFixed(2)} of ${clips.jump.duration.toFixed(2)} s, landing reaches it at ${touchdown.toFixed(2)} of ${clips.land.duration.toFixed(2)} s; ankles in the air: jump ${airFeet.jump.toFixed(2)} fall ${airFeet.fall.toFixed(2)}`
    );
    return lines.join('\n');
  }
  private loop(name: FootClip, rootMotion: AnimationRootMotionMode, speedRatio: number) {
    const channel = this._channel;
    if (channel.isPlaying(name)) {
      channel.current!.playback.speedRatio = speedRatio;
      return;
    }
    this.play(name, { repeat: 0, rootMotion, speedRatio }, this._fit.fade);
  }
  private play(name: FootClip, options: PlayAnimationOptions, fade: number) {
    return this._channel.play(name, options, fade);
  }
}
