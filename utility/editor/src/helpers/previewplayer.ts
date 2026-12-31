import type { AudioClip, PlayOptions, SoundHandle } from '@zephyr3d/scene';
import { getEngine } from '@zephyr3d/scene';

/** Plays a clip, or a part of it, for the editor to listen to, one at a time */
export class PreviewPlayer {
  private _handle: SoundHandle | null = null;
  /** Start of the played part in the file */
  private _offset = 0;

  /** Whether something plays or is paused */
  get active() {
    return !!this._handle && !this._handle.ended;
  }
  get paused() {
    return this._handle?.state === 'paused';
  }
  /** Where it plays in the file, null when nothing plays */
  get position(): number | null {
    const handle = this._handle;
    return handle && !handle.ended ? this._offset + handle.time : null;
  }
  play(clip: AudioClip, options: PlayOptions = {}) {
    this.stop();
    this._offset = options.offset ?? 0;
    this._handle = getEngine().audio.play(clip, { whenLocked: 'drop', ...options });
  }
  pause() {
    this._handle?.pause();
  }
  resume() {
    this._handle?.resume();
  }
  set loop(loop: boolean) {
    if (this._handle) {
      this._handle.loop = loop;
    }
  }
  stop() {
    this._handle?.stop();
    this._handle = null;
  }
}
