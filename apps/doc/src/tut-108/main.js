import { MemoryFS, Quaternion, Vector3, Vector4 } from '@zephyr3d/base';
import {
  Scene,
  Application,
  OrbitCameraController,
  PerspectiveCamera,
  DirectionalLight,
  Mesh,
  PlaneShape,
  SphereShape,
  BoxShape,
  PBRMetallicRoughnessMaterial,
  SoundEmitter,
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

const note = (n) => 440 * Math.pow(2, (n - 69) / 12);
// Rich in high harmonics, so that muffling is easy to hear
const bright = (p) =>
  Math.sin(p) * 0.6 + Math.sin(2 * p) * 0.25 + Math.sin(3 * p) * 0.15 + Math.sin(5 * p) * 0.1;
const square = (p) => (Math.sin(p) >= 0 ? 0.5 : -0.5);

// A tune of four bars that repeats
function makeRadio() {
  const beat = 0.3;
  const tune = [72, 76, 79, 76, 74, 77, 81, 77, 72, 76, 79, 84, 83, 79, 74, 71];
  const out = new Float32Array(Math.round(tune.length * beat * RATE));
  tune.forEach((n, i) => {
    addTone(out, i * beat, beat, () => note(n), 0.3, bright);
    if (i % 4 === 0) {
      addTone(out, i * beat, 4 * beat, () => note(n - 24), 0.3, bright);
    }
  });
  return out;
}

// Hi-hats and an arpeggio: the hi-hats are the first to go when muffled
function makeSpeaker() {
  const beat = 0.25;
  const out = new Float32Array(Math.round(8 * beat * RATE));
  for (let i = 0; i < 8; i++) {
    const first = Math.round(i * beat * RATE);
    const count = Math.round(0.06 * RATE);
    for (let j = 0; j < count; j++) {
      out[first + j] += (Math.random() * 2 - 1) * 0.4 * Math.pow(1 - j / count, 4);
    }
    addTone(out, i * beat, beat, () => note([64, 67, 71, 76][i % 4] + 12), 0.2, square);
  }
  return out;
}

// An engine: a buzz of 90 Hz throbbing 15 times a second, both a whole number
// of times in the second the loop lasts, so it has no seam
function makeEngine() {
  const out = new Float32Array(RATE);
  for (let i = 0; i < out.length; i++) {
    const p = (2 * Math.PI * 90 * i) / RATE;
    let v = 0;
    for (let k = 1; k <= 24; k++) {
      v += Math.sin(k * p) / k;
    }
    out[i] = v * 0.22 * (0.75 + 0.25 * Math.sin((2 * Math.PI * 15 * i) / RATE));
  }
  return out;
}

// Water: noise, which repeats without a seam
function makeFountain() {
  const out = new Float32Array(3 * RATE);
  for (let i = 0; i < out.length; i++) {
    out[i] = (Math.random() * 2 - 1) * 0.3 * (0.8 + 0.2 * Math.sin((2 * Math.PI * i) / (0.5 * RATE)));
  }
  return out;
}

function makePing() {
  const out = new Float32Array(Math.round(0.25 * RATE));
  addTone(out, 0, 0.25, () => 1568, 0.5, bright);
  return out;
}

const sounds = new MemoryFS();
await sounds.writeFile('/radio.wav', encodeWav(makeRadio()));
await sounds.writeFile('/speaker.wav', encodeWav(makeSpeaker()));
await sounds.writeFile('/engine.wav', encodeWav(makeEngine()));
await sounds.writeFile('/fountain.wav', encodeWav(makeFountain()));
await sounds.writeFile('/ping.wav', encodeWav(makePing()));
// #endregion synth

myApp.ready().then(async function () {
  getEngine().VFS.mount('/sounds', sounds);
  const audio = getEngine().audio;
  await audio.preload(['/sounds/ping.wav']);

  // #region scene
  function material(r, g, b) {
    const m = new PBRMetallicRoughnessMaterial();
    m.albedoColor = new Vector4(r, g, b, 1);
    m.metallic = 0;
    m.roughness = 0.7;
    return m;
  }
  const scene = new Scene();
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(1, 2, 1), Vector3.zero(), Vector3.axisPY());
  new Mesh(scene, new PlaneShape({ size: 160 }), material(0.3, 0.32, 0.3));
  const player = new Mesh(scene, new SphereShape({ radius: 0.4 }), material(1, 0.55, 0.1));
  player.position.setXYZ(0, 0.4, 12);
  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 500);
  camera.lookAt(new Vector3(0, 5, 22), new Vector3(0, 1, 12), Vector3.axisPY());
  const orbit = new OrbitCameraController({ center: new Vector3(0, 1, 12) });
  camera.controller = orbit;
  scene.mainCamera = camera;
  getInput().use(camera.handleEvent, camera);
  // #endregion scene

  // #region emitters
  // Sounds placed in the scene: each plays from where its node is, here the
  // mesh it is a child of. The listener is the main camera by default.
  function emitter(parent, sound, attenuation) {
    const node = new SoundEmitter(scene);
    node.parent = parent;
    node.sound = sound;
    node.loop = true;
    // Full volume within the radius, fading out over the falloff distance beyond
    node.setAttenuation(attenuation);
    // Repeating sounds asked for before the user interacted start on the first click
    return node;
  }

  const radioMesh = new Mesh(
    scene,
    new BoxShape({ sizeX: 1, sizeY: 0.7, sizeZ: 0.5 }),
    material(0.2, 0.8, 0.3)
  );
  radioMesh.position.setXYZ(-8, 0.35, 0);
  const radio = emitter(radioMesh, '/sounds/radio.wav', { radius: 1, falloffDistance: 40 });

  // A loudspeaker: loud in front (its -Z axis, where the black cone is), quiet
  // and muffled behind
  const speakerMesh = new Mesh(
    scene,
    new BoxShape({ sizeX: 1, sizeY: 1.6, sizeZ: 0.8 }),
    material(0.9, 0.9, 0.9)
  );
  speakerMesh.position.setXYZ(8, 0.8, 0);
  const cone = new Mesh(scene, new SphereShape({ radius: 0.3 }), material(0.05, 0.05, 0.05));
  cone.parent = speakerMesh;
  cone.position.setXYZ(0, 0.2, -0.35);
  const speaker = emitter(speakerMesh, '/sounds/speaker.wav', { radius: 1, falloffDistance: 40 });
  speaker.directional = true;
  speaker.setDirectivity({ innerAngle: 60, outerAngle: 200, outerVolume: 0.2, outerLowpass: 800 });

  // A car driving round, its engine bent in pitch as it passes
  const car = new Mesh(scene, new BoxShape({ sizeX: 1.8, sizeY: 1, sizeZ: 4 }), material(0.85, 0.15, 0.1));
  const engine = emitter(car, '/sounds/engine.wav', { radius: 2, falloffDistance: 50 });
  engine.doppler = 1;
  const track = { x: 0, z: -16, radius: 14, speed: 20 };
  let carAngle = 0;

  // Far away and heard within 3 + 15 m only: out of range it stops, using no
  // voice, and starts again once back in range
  const fountainMesh = new Mesh(scene, new SphereShape({ radius: 1.5 }), material(0.2, 0.45, 1));
  fountainMesh.position.setXYZ(0, 1.5, -60);
  const fountain = emitter(fountainMesh, '/sounds/fountain.wav', { radius: 3, falloffDistance: 15 });

  const emitters = { Radio: radio, Speaker: speaker, Car: engine, Fountain: fountain };
  // #endregion emitters

  // #region log
  const logLines = [];
  function log(text) {
    logLines.push(`${audio.currentTime.toFixed(2).padStart(7)}  ${text}`);
    if (logLines.length > 14) {
      logLines.shift();
    }
    document.querySelector('#log').textContent = logLines.join('\n');
  }
  audio.on('statechange', (state) => log(`audio ${state}`));
  audio.on('blocked', () => log('audio blocked: waiting for the user'));
  for (const [name, node] of Object.entries(emitters)) {
    node.on('soundplay', () => log(`${name} plays`));
    node.on('soundended', (_sound, reason) => log(`${name} ended: ${reason}`));
  }
  // #endregion log

  // #region listener
  // Third person: distances are measured from the player, so sounds near it
  // are as loud as they would be to it, while directions follow the camera
  document.querySelector('#third-check').addEventListener('change', (ev) => {
    audio.listener.attenuationTarget = ev.target.checked ? player : null;
  });
  document.querySelector('#panning-select').addEventListener('change', (ev) => {
    for (const node of Object.values(emitters)) {
      node.panning = ev.target.value;
    }
  });
  const spots = [new Vector3(0, 0.4, 12), new Vector3(0, 0.4, -46)];
  let spot = 0;
  document.querySelector('#teleport').addEventListener('click', () => {
    spot = 1 - spot;
    player.position.set(spots[spot]);
    // The listener jumped: its speed counts as zero, so the car does not swoop
    // in pitch. Jumps faster than 300 m/s count as cuts by themselves.
    audio.listener.notifyCut();
  });
  // #endregion listener

  // #region settings
  document.querySelector('#air-check').addEventListener('change', (ev) => {
    radio.setAttenuation({
      airAbsorption: ev.target.checked,
      airAbsorptionDistanceMin: 4,
      airAbsorptionDistanceMax: 30,
      airAbsorptionFrequencyMax: 1200
    });
  });
  // Up close the radio loses its direction and seems to come from all round
  // (measured from the camera: zoom in to hear it)
  document.querySelector('#surround-check').addEventListener('change', (ev) => {
    radio.setAttenuation({
      nonSpatializedRadiusStart: ev.target.checked ? 4 : 0,
      nonSpatializedRadiusEnd: ev.target.checked ? 1.5 : 0
    });
  });
  document.querySelector('#directional-check').addEventListener('change', (ev) => {
    speaker.directional = ev.target.checked;
  });
  const facingRange = document.querySelector('#facing-range');
  const spinCheck = document.querySelector('#spin-check');
  const dopplerRange = document.querySelector('#doppler-range');
  dopplerRange.addEventListener('input', () => {
    engine.doppler = Number(dopplerRange.value);
  });
  const driveCheck = document.querySelector('#drive-check');
  document.querySelector('#virtual-select').addEventListener('change', (ev) => {
    fountain.virtualization = ev.target.value;
  });
  // #endregion settings

  // #region pings
  // At most 4 pings at once: the farthest give way to nearer ones
  audio.defineConcurrency('pings', { maxCount: 4, rule: 'stopFarthestThenOldest' });
  function pingAround(radius) {
    const a = Math.random() * Math.PI * 2;
    const r = Math.random() * radius;
    const p = player.position;
    return audio.play('/sounds/ping.wav', {
      position: new Vector3(p.x + Math.cos(a) * r, 1, p.z + Math.sin(a) * r),
      attenuation: { radius: 1, falloffDistance: 20 },
      pitch: 0.8 + Math.random() * 0.5,
      concurrency: 'pings'
    });
  }
  document.querySelector('#ping').addEventListener('click', () => pingAround(8));
  document.querySelector('#storm').addEventListener('click', async () => {
    const handles = [];
    for (let i = 0; i < 24; i++) {
      handles.push(pingAround(30));
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const reasons = await Promise.all(handles.map((h) => h.ended));
    const count = (r) => reasons.filter((x) => x === r).length;
    log(
      `storm: ${count('finished')} finished, ${count('stolen')} stolen, ${count('rejected')} rejected, ${count('inaudible')} out of range`
    );
  });
  // #endregion pings

  // #region tick
  const keys = new Set();
  window.addEventListener('keydown', (ev) => keys.add(ev.code));
  window.addEventListener('keyup', (ev) => keys.delete(ev.code));
  window.addEventListener('blur', () => keys.clear());
  const status = document.querySelector('#status');
  const hint = document.querySelector('#hint');
  let fountainVirtual = false;
  myApp.on('tick', (dt) => {
    const s = dt * 0.001;
    // WASD moves the player along the ground, relative to the camera
    const m = camera.worldMatrix;
    let fx = -m[8];
    let fz = -m[10];
    const fl = Math.hypot(fx, fz) || 1;
    fx /= fl;
    fz /= fl;
    let mx = 0;
    let mz = 0;
    if (keys.has('KeyW')) {
      mx += fx;
      mz += fz;
    }
    if (keys.has('KeyS')) {
      mx -= fx;
      mz -= fz;
    }
    if (keys.has('KeyA')) {
      mx += fz;
      mz -= fx;
    }
    if (keys.has('KeyD')) {
      mx -= fz;
      mz += fx;
    }
    const p = player.position;
    const ml = Math.hypot(mx, mz);
    if (ml > 0) {
      const step = ((keys.has('ShiftLeft') ? 24 : 8) * s) / ml;
      player.position.setXYZ(p.x + mx * step, 0.4, p.z + mz * step);
    }
    // The camera orbits the player
    orbit.center = new Vector3(p.x, 1, p.z);

    if (driveCheck.checked) {
      carAngle += (track.speed / track.radius) * s;
    }
    car.position.setXYZ(
      track.x + Math.cos(carAngle) * track.radius,
      0.5,
      track.z + Math.sin(carAngle) * track.radius
    );
    car.rotation = Quaternion.fromAxisAngle(Vector3.axisPY(), Math.PI - carAngle);

    if (spinCheck.checked) {
      facingRange.value = String(((Number(facingRange.value) + 40 * s + 180) % 360) - 180);
    }
    speakerMesh.rotation = Quaternion.fromAxisAngle(
      Vector3.axisPY(),
      (Number(facingRange.value) * Math.PI) / 180
    );
    document.querySelector('#facing-value').textContent = `${Math.round(Number(facingRange.value))}°`;
    document.querySelector('#doppler-value').textContent = Number(dopplerRange.value).toFixed(1);

    const virtual = !!fountain.currentSound?.virtual;
    if (virtual !== fountainVirtual) {
      fountainVirtual = virtual;
      log(virtual ? 'Fountain out of range: stopped' : 'Fountain in range: playing');
    }
    const from = audio.listener.attenuationPosition;
    const lines = [`State     ${audio.state}`, `Voices    ${audio.playingCount} / ${audio.maxVoices}`];
    for (const [name, node] of Object.entries(emitters)) {
      const sound = node.currentSound;
      const where = sound?.position;
      const distance = where ? `${Vector3.distance(where, from).toFixed(1).padStart(6)} m` : '';
      const state = !sound ? '-' : sound.virtual ? 'out of range' : sound.state;
      lines.push(`${name.padEnd(9)} ${state.padEnd(13)}${distance}`);
    }
    status.textContent = lines.join('\n');
    hint.hidden = audio.state !== 'locked' && audio.state !== 'interrupted';
  });
  // #endregion tick

  getEngine().setRenderable(scene, 0);
  myApp.run();
});
