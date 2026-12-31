---
name: audio
description: Add sounds and music to a game: audio files, sound banks (.zsnd) holding many short sounds as named cues, SoundEmitter nodes for sounds that come from a place in the scene, playing sounds and music from scripts, buses, limits on how many play at once, the click browsers want before a page makes sound, and checking what plays in a play session; read before adding any sound.
---

# Sound

## What there is
- **Audio files** under /assets: `.wav`, `.ogg` (Opus or Vorbis), `.mp3`, `.flac`, `.m4a`. Import them with `asset_import_from_url` or copy them in. `audio_get_info` tells their length, rate and channels.
- **Sound banks** (`.zsnd`): one audio file and named parts of it, the cues. Many short sounds used together (footsteps, hits, clicks of the interface) load as one file and start at the exact sample. Music and long ambiences are files of their own.
- **SoundEmitter** nodes play a file or a cue, by themselves when the scene starts (AutoPlay) or when a script calls `play()`. They are 3D by default: the sound comes from the node and fades with distance from the listener, which follows the camera.
- **Controls of user interfaces** have sounds of their own for hovering, pressing, clicking and switching them: set `clickSound` and the like on the buttons of the theme, no script is needed. See the `user-interface` skill.
- **Scripts** play sounds with `getEngine().audio` (below), music with `getEngine().audio.music`.

## Workflow
1. Put the audio files under /assets, such as /assets/sounds.
2. Short sounds used together: `audio_pack_bank { sources: [...], bank: "/assets/sounds/footsteps" }` makes `footsteps.wav` and `footsteps.zsnd` with a cue per file named after it. A recording with many sounds in one file: `audio_get_info { path, find_sounds: true }` lists the parts that are not silent; write a bank with a cue for each (format below).
3. `audio_get_info` on the bank: `invalid_cues` must be 0; fix what `problems` lists.
4. A sound from a place: `node_create { class: "SoundEmitter" }`, then `node_set_properties` with `Sound` (the file or the bank) and `Cue` (for a bank). A sound heard the same everywhere, such as music: set `Spatial` false, or play it from a script.
5. Uncompressed files (`.wav`, `.flac`): `audio_set_compression { paths, compression: "opus" }` before the game is published, or tell the user what it would save (below).
6. Test with `play_start`, `play_step`, then `play_audio_state`: the sounds that play, their `heard_volume` and `distance`. The play window is muted unless `play_start { audible: true }`; nothing else changes.

## Sound bank format
A `.zsnd` file is JSON, written with `asset_write_file`:
```json
{
  "type": "SoundBank",
  "data": {
    "source": "/assets/sounds/footsteps.wav",
    "cues": {
      "grass_1": { "start": 0, "end": 0.42 },
      "engine": { "start": 1.2, "end": 9.8, "loop": true, "loopStart": 0.6, "loopEnd": 8.1, "volume": 0.8, "bus": "SFX" },
      "door": { "start": 10.4, "end": 11.9, "markers": [{ "name": "latch", "time": 0.85 }] }
    }
  }
}
```
- `start` and `end` are seconds in the source; `end` left out plays to the end of the file.
- `loopStart`, `loopEnd` and marker `time` are seconds from the start of the cue, not of the file. With `loop` the cue plays from its start, then repeats the section between them; without them it repeats whole.
- `volume` multiplies the volume it is played at; `bus`, `concurrency` and `priority` are defaults that the emitter or the script may override.
- A cue without a valid `start`, or with `end` before `start`, is left out by the engine; unknown fields are ignored. `audio_get_info` reports both.
- The source may be any audio file. Avoid MP3 for banks and loops: its encoder adds silence at the start that shifts every cue.
- If the user has the bank open in the editor with unsaved changes (`unsaved_changes` in `audio_get_info`), do not write it; tell them.

## SoundEmitter properties
`node_get_property_list` on the emitter lists them all with descriptions. The main ones:
- Playback: `Sound`, `Cue`, `AutoPlay` (default true), `Loop`, `Volume`, `Pitch`, `VolumeRange` and `PitchRange` (a random factor each time it plays, against repetition), `Bus`, `FadeIn`, `Stream` (long files played while they load).
- Space: `Spatial` (3D, default true), `Attenuate`, `DistanceModel`, `Shape` with `Radius` (heard at full volume within it, meters) and `FalloffDistance` (meters beyond it to silence), `Directional` (louder in front of the node, which faces -Z).
- `Priority`, `ConcurrencyGroup` and `Virtualization` for scenes with many sounds.
- A looping emitter out of range plays on unheard (virtual) and is heard again when the listener comes back.

## Smaller downloads
- Files ship as they are unless their import settings ask for compression. `audio_set_compression { paths: [...], compression: "opus" }` has builds ship an Ogg Opus copy, about a tenth of the size of a WAV file. Paths, scenes and scripts stay as they are.
- `quality`: `normal` (96 kbps stereo) suits most sounds, `high` music, `low` speech and noises. `channels: "mono"` for stereo files played as 3D sounds, which are heard in mono anyway.
- The copy is exactly as long as the file: cues, loops and markers stay in place. For a sound bank, give its source, or pack with `audio_pack_bank { compress: true }`.
- MP3 and Ogg Vorbis files are compressed already and lose some quality when compressed again; do it only to files worth making smaller. Ogg Opus files ship as they are.
- In the editor the user can compare a file with its copy in Audio Preview (double-click the file).

## From a script
```ts
import type { SceneNode } from '@zephyr3d/scene';
import { RuntimeScript, getEngine } from '@zephyr3d/scene';

export default class extends RuntimeScript<SceneNode> {
  private node: SceneNode | null = null;

  async onAttached(host: SceneNode) {
    this.node = host;
    // Loaded ahead, so that the first one starts at once
    await getEngine().audio.preload(['/assets/sounds/footsteps.zsnd']);
    getEngine().audio.music.play('/assets/music/theme.ogg', { crossfade: 2 });
  }

  step() {
    // 3D, following the node; a random cue of several against repetition
    const cue = ['grass_1', 'grass_2', 'grass_3'][Math.floor(Math.random() * 3)];
    getEngine().audio.play('/assets/sounds/footsteps.zsnd', { cue, attachTo: this.node!, volume: 0.7 });
  }
}
```
- `play(source, options)` takes a path (file or bank) or a clip and returns a handle: `stop({ fadeOut })`, `pause()`, `resume()`, `setVolume(v, { duration })`, `pitch`, `loop`, `time`, events `play`, `loop`, `marker`, `ended` (`handle.on('ended', (reason) => ...)`).
- Options: `cue`, `volume`, `pitch`, `loop`, `bus`, `fadeIn`, `offset`, `duration`, `loopStart`, `loopEnd`, `position` (a fixed place) or `attachTo` (a node) for 3D, `attenuation`, `priority`, `concurrency`, `stream`, `whenLocked`.
- Music: `audio.music.play(path, { crossfade, loop, loopStart })` crossfades from the track playing; `audio.music.stop({ fadeOut })`.
- Buses: `Master` with `Music`, `SFX` (the default), `Ambient`, `Voice` and `UI` under it. `audio.bus('Music').volume = 0.5`, `.muted = true`, `.fadeTo(v, seconds)`; volume sliders of a settings menu set these.
- At most N of a kind at once (gunshots, footsteps of a crowd): `audio.defineConcurrency('steps', { maxCount: 4, rule: 'stopOldest' })` once, then `concurrency: 'steps'` on the sounds or the cue.
- Paths are VFS paths under /assets, as the files are in the project; a build finds them the same way.

## Browsers and the first click
- Browsers keep a page silent until the player clicks or presses a key. Looping sounds wait and start then; one-shot sounds asked for meanwhile are dropped (`whenLocked: 'defer'` makes one wait too).
- A build asks the player to click before it starts when sounds of the startup scene are kept silent: project setting `audio_unlock_prompt` (`auto` by default, `always`, `never`) of `project_set_settings`. A game with its own title screen that waits for a click can set `never`.
- `getEngine().audio.state` is `locked` until then; the `blocked` event of `getEngine().audio` tells when a sound was kept silent, to show a hint of your own.
- `play_audio_state` shows `state` and `held_back`; in the editor and in play sessions sound may play at once, so check the build in a browser for the click.
