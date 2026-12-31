import type { AudioSystem } from '../audio/audio_system';

/**
 * Seconds a sound may be late when the press that makes it also starts the output of the page. Later than that
 * it would not be taken for the sound of that press.
 */
const UNLOCK_TIME = 0.3;

/**
 * Plays a sound of the interface.
 *
 * Browsers only start the output when the user clicks, taps or presses a key, so the first press of all is
 * heard as soon as the output runs. What may not start it, as the mouse moving or a gamepad, is not heard
 * until then, and does not count as a sound that was blocked: games ask for a click when one is.
 *
 * @param path - A sound file or a sound bank
 * @param cue - The part of the sound bank to play, empty for all of it
 * @param isPress - Whether the user pressed something, and did not only move the mouse
 * @internal
 */
export function playUISound(audio: AudioSystem, path: string, cue: string, isPress: boolean) {
  // Nobody would stop one that repeats
  const play = () => void audio.play(path, { cue: cue || undefined, bus: 'UI', loop: false });
  if (audio.state === 'running') {
    play();
  } else if (isPress && audio.state !== 'unavailable') {
    const pressed = performance.now();
    void audio.unlock().then((running) => {
      if (running && performance.now() - pressed < UNLOCK_TIME * 1000) {
        play();
      }
    });
  }
}
