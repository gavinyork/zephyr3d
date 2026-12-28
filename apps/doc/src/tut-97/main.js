import { MemoryFS, Vector3, Vector4 } from '@zephyr3d/base';
import {
  Scene,
  Application,
  OrbitCameraController,
  PerspectiveCamera,
  DirectionalLight,
  Mesh,
  PlaneShape,
  SphereShape,
  PBRMetallicRoughnessMaterial,
  getInput,
  getEngine
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

const myApp = new Application({
  backend: (await backendWebGPU.supported()) ? backendWebGPU : backendWebGL2,
  canvas: document.querySelector('#my-canvas')
});

// #region synth
// The sounds of this example are synthesized into WAV files, so that it needs
// no downloads. A game loads its own files the same way, by path.
const RATE = 44100;

function encodeWav(samples) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const text = (offset, s) => [...s].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 32767, true);
  }
  return buffer;
}

/** Adds a tone into `out`, fading out completely by its end so that nothing spills over */
function addTone(out, start, length, freqAt, gain, shape = Math.sin) {
  const first = Math.round(start * RATE);
  const count = Math.round(length * RATE);
  let phase = 0;
  for (let i = 0; i < count && first + i < out.length; i++) {
    const t = i / RATE;
    phase += (2 * Math.PI * freqAt(t / length)) / RATE;
    const attack = Math.min(1, t / 0.004);
    const decay = Math.pow(1 - i / count, 3);
    out[first + i] += shape(phase) * gain * attack * decay;
  }
}

const square = (p) => (Math.sin(p) >= 0 ? 0.6 : -0.6);
const note = (n) => 440 * Math.pow(2, (n - 69) / 12);

// Music at 120 bpm: a bar of intro, then three bars that repeat. Every note
// dies away within its eighth, so the end of the loop meets its start cleanly.
const BEAT = 0.5;
const INTRO = 4 * BEAT;
const MUSIC_LENGTH = INTRO + 12 * BEAT;
function makeMusic() {
  const out = new Float32Array(Math.round(MUSIC_LENGTH * RATE));
  // Intro: a rising arpeggio
  [57, 60, 64, 69, 72, 76, 81, 84].forEach((n, i) => addTone(out, i * 0.25, 0.25, () => note(n), 0.18));
  const chords = [
    [57, 60, 64, 67],
    [53, 57, 60, 65],
    [55, 59, 62, 67]
  ];
  for (let bar = 0; bar < 3; bar++) {
    const t0 = INTRO + bar * 4 * BEAT;
    const chord = chords[bar];
    for (let i = 0; i < 8; i++) {
      addTone(out, t0 + i * 0.25, 0.25, () => note(chord[i % 4] + 12), 0.14);
    }
    for (let b = 0; b < 4; b++) {
      // Kick on every beat, bass on the first of the bar
      addTone(out, t0 + b * BEAT, 0.22, (x) => 130 - 80 * x, 0.55);
      if (b === 0) {
        addTone(out, t0, 4 * BEAT, () => note(chord[0] - 12), 0.25);
      }
    }
  }
  return out;
}
// Markers on each beat of the repeating part, reported while it plays
const MUSIC_MARKERS = [];
for (let i = 0; i < 12; i++) {
  MUSIC_MARKERS.push({ name: i % 4 === 0 ? 'bar' : 'beat', time: INTRO + i * BEAT });
}

function makeBlip() {
  const out = new Float32Array(Math.round(0.12 * RATE));
  addTone(out, 0, 0.12, () => 880, 0.4);
  return out;
}

// Four effects in one file, half a second apart: played as regions of it
const REGIONS = [
  { offset: 0, duration: 0.4 },
  { offset: 0.5, duration: 0.4 },
  { offset: 1, duration: 0.4 },
  { offset: 1.5, duration: 0.4 }
];
function makeSprite() {
  const out = new Float32Array(2 * RATE);
  addTone(out, 0, 0.08, () => 988, 0.3, square);
  addTone(out, 0.08, 0.32, () => 1319, 0.3, square);
  addTone(out, 0.5, 0.4, (x) => 1400 - 1200 * x, 0.3, square);
  addTone(out, 1, 0.4, (x) => 300 + 500 * x, 0.3, square);
  const first = 1.5 * RATE;
  let brown = 0;
  for (let i = 0; i < 0.4 * RATE; i++) {
    brown = (brown + 0.08 * (Math.random() * 2 - 1)) / 1.02;
    out[first + i] = brown * 3 * Math.pow(1 - i / (0.4 * RATE), 2);
  }
  return out;
}

// Wind: brown noise swelling every three seconds. Its end is crossfaded into
// its start so the loop has no seam.
function makeAmbient() {
  const length = 6 * RATE;
  const fade = RATE;
  const noise = new Float32Array(length + fade);
  let brown = 0;
  for (let i = 0; i < noise.length; i++) {
    brown = (brown + 0.02 * (Math.random() * 2 - 1)) / 1.02;
    noise[i] = brown * 3.5;
  }
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    let v = noise[i];
    if (i < fade) {
      const a = i / fade;
      v = noise[i] * Math.sqrt(a) + noise[length + i] * Math.sqrt(1 - a);
    }
    out[i] = v * (0.6 + 0.4 * Math.sin((2 * Math.PI * i) / (3 * RATE)));
  }
  return out;
}

const sounds = new MemoryFS();
await sounds.writeFile('/music.wav', encodeWav(makeMusic()));
await sounds.writeFile('/blip.wav', encodeWav(makeBlip()));
await sounds.writeFile('/sprite.wav', encodeWav(makeSprite()));
await sounds.writeFile('/ambient.wav', encodeWav(makeAmbient()));
// #endregion synth

myApp.ready().then(async function () {
  getEngine().VFS.mount('/sounds', sounds);
  const audio = getEngine().audio;

  const scene = new Scene();
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(1, 2, 1), Vector3.zero(), Vector3.axisPY());
  const ground = new PBRMetallicRoughnessMaterial();
  ground.albedoColor = new Vector4(0.3, 0.3, 0.32, 1);
  ground.metallic = 0;
  ground.roughness = 0.9;
  new Mesh(scene, new PlaneShape({ size: 40 }), ground);
  const ballMaterial = new PBRMetallicRoughnessMaterial();
  ballMaterial.metallic = 0;
  ballMaterial.roughness = 0.4;
  const ball = new Mesh(scene, new SphereShape({ radius: 1 }), ballMaterial);
  ball.position.setXYZ(0, 1.5, 0);
  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 200);
  camera.lookAt(new Vector3(0, 3, 8), new Vector3(0, 1.2, 0), Vector3.axisPY());
  camera.controller = new OrbitCameraController({ center: new Vector3(0, 1.2, 0) });
  scene.mainCamera = camera;
  getInput().use(camera.handleEvent, camera);

  // #region log
  const logLines = [];
  function log(text) {
    logLines.push(`${audio.currentTime.toFixed(2).padStart(7)}  ${text}`);
    if (logLines.length > 18) {
      logLines.shift();
    }
    document.querySelector('#log').textContent = logLines.join('\n');
  }
  function watch(handle, label, quiet = []) {
    for (const type of ['ready', 'play', 'pause', 'resume', 'loop', 'marker', 'ended']) {
      if (!quiet.includes(type)) {
        handle.on(type, (...args) => log(`${label} ${type}${args.length ? ' ' + args.join(' ') : ''}`));
      }
    }
  }
  audio.on('statechange', (state) => log(`audio ${state}`));
  audio.on('unlocked', () => log('audio unlocked'));
  audio.on('blocked', () => log('audio blocked: waiting for the user'));
  // #endregion log

  // Clips are decoded before they play: load them ahead so they start at once
  await audio.preload(['/sounds/blip.wav', '/sounds/sprite.wav', '/sounds/ambient.wav']);

  // #region music
  const curveSelect = document.querySelector('#curve-select');
  const fadeRange = document.querySelector('#fade-range');
  const pitchRange = document.querySelector('#pitch-range');
  const loopCheck = document.querySelector('#loop-check');
  let musicPath = '/sounds/music.wav';
  let music = null;
  let pulse = 0;
  let flash = 0;
  function playMusic() {
    music?.stop({ fadeOut: Number(fadeRange.value), curve: curveSelect.value });
    const own = musicPath !== '/sounds/music.wav';
    // Repeating sounds asked for before the user interacted wait and start then
    music = audio.play(musicPath, {
      bus: 'Music',
      loop: loopCheck.checked,
      loopStart: own ? 0 : INTRO,
      pitch: Number(pitchRange.value),
      fadeIn: Number(fadeRange.value),
      fadeInCurve: curveSelect.value,
      priority: 10,
      markers: own ? [] : MUSIC_MARKERS
    });
    watch(music, 'music', ['marker']);
    music.on('marker', (name) => {
      pulse = 1;
      if (name === 'bar') {
        flash = 1;
      }
    });
  }
  document.querySelector('#music-play').addEventListener('click', playMusic);
  document.querySelector('#music-pause').addEventListener('click', () => {
    if (music?.state === 'paused') {
      music.resume();
    } else {
      music?.pause();
    }
  });
  document.querySelector('#music-stop').addEventListener('click', () => {
    music?.stop({ fadeOut: Number(fadeRange.value), curve: curveSelect.value });
  });
  pitchRange.addEventListener('input', () => {
    if (music) {
      music.pitch = Number(pitchRange.value);
    }
  });
  loopCheck.addEventListener('change', () => {
    if (music) {
      music.loop = loopCheck.checked;
    }
  });
  let ownFiles = 0;
  document.querySelector('#file-input').addEventListener('change', async (ev) => {
    const file = ev.target.files[0];
    if (!file) {
      return;
    }
    const dot = file.name.lastIndexOf('.');
    const path = `/own-${++ownFiles}${dot >= 0 ? file.name.slice(dot).toLowerCase() : ''}`;
    await sounds.writeFile(path, await file.arrayBuffer());
    musicPath = `/sounds${path}`;
    log(`loading ${file.name}`);
    playMusic();
  });
  // #endregion music

  // #region effects
  const sfxPitch = () => 0.8 + Math.random() * 0.45;
  document.querySelector('#blip').addEventListener('click', () => {
    audio.play('/sounds/blip.wav', { pitch: sfxPitch() });
  });
  // More sounds than voices: the oldest effects give way, the music never does
  document.querySelector('#burst').addEventListener('click', async () => {
    const t = audio.currentTime;
    const handles = [];
    for (let i = 0; i < 48; i++) {
      handles.push(
        audio.play('/sounds/sprite.wav', {
          ...REGIONS[3],
          pitch: sfxPitch(),
          when: t + i * 0.01,
          volume: 0.3
        })
      );
    }
    const reasons = await Promise.all(handles.map((h) => h.ended));
    const count = (r) => reasons.filter((x) => x === r).length;
    log(`burst: ${count('finished')} finished, ${count('stolen')} stolen, ${count('rejected')} rejected`);
  });
  for (const button of document.querySelectorAll('[data-region]')) {
    button.addEventListener('click', () => {
      audio.play('/sounds/sprite.wav', REGIONS[Number(button.dataset.region)]);
    });
  }
  let ambient = null;
  document.querySelector('#ambient').addEventListener('click', () => {
    if (ambient && ambient.state !== 'stopping') {
      ambient.stop({ fadeOut: 2, curve: 'logarithmic' });
      ambient = null;
    } else {
      ambient = audio.play('/sounds/ambient.wav', { bus: 'Ambient', loop: true, fadeIn: 2, priority: 5 });
      watch(ambient, 'ambient', ['loop']);
    }
  });
  // #endregion effects

  // #region buses
  const busesDiv = document.querySelector('#buses');
  for (const bus of audio.buses) {
    const row = document.createElement('label');
    row.innerHTML = `<span>${bus.name}</span><input type="range" min="-40" max="6" step="1" value="0" /><span class="value">0 dB</span><input type="checkbox" title="Mute" />`;
    const [range, value, mute] = [row.children[1], row.children[2], row.children[3]];
    range.addEventListener('input', () => {
      bus.volumeDb = Number(range.value) <= -40 ? -Infinity : Number(range.value);
      value.textContent = Number(range.value) <= -40 ? '-∞' : `${range.value} dB`;
    });
    mute.addEventListener('change', () => {
      bus.muted = mute.checked;
    });
    busesDiv.appendChild(row);
  }
  // #endregion buses

  const fadeValue = document.querySelector('#fade-value');
  const pitchValue = document.querySelector('#pitch-value');
  const status = document.querySelector('#status');
  const hint = document.querySelector('#hint');
  myApp.on('tick', (dt) => {
    fadeValue.textContent = `${Number(fadeRange.value).toFixed(1)} s`;
    pitchValue.textContent = Number(pitchRange.value).toFixed(2);
    const time = music ? `${music.time.toFixed(2)} / ${music.duration.toFixed(2)} s  ${music.state}` : '-';
    status.textContent = `State   ${audio.state}\nVoices  ${audio.playingCount} / ${audio.maxVoices}\nMusic   ${time}`;
    hint.hidden = audio.state !== 'locked' && audio.state !== 'interrupted';
    // The ball beats with the markers of the music
    pulse *= Math.exp(-dt * 0.008);
    flash *= Math.exp(-dt * 0.004);
    ball.scale.setXYZ(1 + 0.25 * pulse, 1 + 0.25 * pulse, 1 + 0.25 * pulse);
    ballMaterial.albedoColor = new Vector4(0.3 + 0.7 * flash, 0.4, 0.9 - 0.5 * flash, 1);
  });

  // Asked before the user interacted: starts on the first click or key press
  playMusic();

  getEngine().setRenderable(scene, 0);
  myApp.run();
});
