import { MemoryFS } from '@zephyr3d/base';
import type { ResourceManager } from '../../../libs/scene/src';
import { AssetManager } from '../../../libs/scene/src/asset/assetmanager';
import { AudioSystem } from '../../../libs/scene/src/audio/audio_system';
import { AudioClip } from '../../../libs/scene/src/audio/clip';
import type { SoundHandle } from '../../../libs/scene/src/audio/sound';
import type { AudioOptions } from '../../../libs/scene/src/audio/types';

// A Web Audio stand-in: records what is scheduled, its clock is moved by the tests

export class FakeParam {
  value: number;
  calls: [string, ...unknown[]][] = [];
  constructor(value: number) {
    this.value = value;
  }
  cancelScheduledValues(t: number) {
    this.calls.push(['cancel', t]);
  }
  setValueAtTime(v: number, t: number) {
    this.value = v;
    this.calls.push(['set', v, t]);
  }
  linearRampToValueAtTime(v: number, t: number) {
    this.value = v;
    this.calls.push(['ramp', v, t]);
  }
  setValueCurveAtTime(values: Float32Array, t: number, d: number) {
    this.value = values[values.length - 1];
    this.calls.push(['curve', values, t, d]);
  }
  setTargetAtTime(v: number, t: number, timeConstant: number) {
    this.value = v;
    this.calls.push(['target', v, t, timeConstant]);
  }
}

export class FakeNode {
  connections: unknown[] = [];
  connect(dest: unknown) {
    this.connections.push(dest);
    return dest;
  }
  disconnect() {
    this.connections = [];
  }
}

export class FakeGain extends FakeNode {
  gain = new FakeParam(1);
  channelCount = 2;
  channelCountMode = 'max';
}

export class FakePanner extends FakeNode {
  static all: FakePanner[] = [];
  panningModel = 'equalpower';
  distanceModel = 'inverse';
  rolloffFactor = 1;
  refDistance = 1;
  maxDistance = 10000;
  coneInnerAngle = 360;
  coneOuterAngle = 360;
  channelCount = 2;
  channelCountMode = 'clamped-max';
  positionX = new FakeParam(0);
  positionY = new FakeParam(0);
  positionZ = new FakeParam(0);
  constructor() {
    super();
    FakePanner.all.push(this);
  }
  /** Direction it places the sound in */
  get direction() {
    return [this.positionX.value, this.positionY.value, this.positionZ.value];
  }
}

export class FakeFilter extends FakeNode {
  static all: FakeFilter[] = [];
  type = 'lowpass';
  frequency = new FakeParam(350);
  Q = new FakeParam(1);
  constructor() {
    super();
    FakeFilter.all.push(this);
  }
}

export class FakeSource extends FakeNode {
  static all: FakeSource[] = [];
  buffer: unknown = null;
  loop = false;
  loopStart = 0;
  loopEnd = 0;
  playbackRate = new FakeParam(1);
  onended: null | (() => void) = null;
  started: null | { when: number; offset: number; duration?: number } = null;
  stoppedAt: number | null = null;
  constructor() {
    super();
    FakeSource.all.push(this);
  }
  start(when = 0, offset = 0, duration?: number) {
    this.started = duration === undefined ? { when, offset } : { when, offset, duration };
  }
  stop(when = 0) {
    this.stoppedAt = when;
  }
  /** What the browser does once the source stopped */
  end() {
    this.onended?.();
  }
}

export function fakeBuffer(duration: number, sampleRate = 48000) {
  const length = Math.round(duration * sampleRate);
  return { duration, length, sampleRate, numberOfChannels: 2 } as unknown as AudioBuffer;
}

export class FakeContext {
  static instances: FakeContext[] = [];
  /** Whether resume() succeeds outside an interaction, as after autoplay was allowed */
  static autoplay = false;
  /** Whether the page is being interacted with */
  static activation = false;
  state: 'suspended' | 'running' | 'closed' = 'suspended';
  currentTime = 0;
  sampleRate = 48000;
  destination = new FakeNode();
  onstatechange: null | (() => void) = null;
  decoded: ArrayBuffer[] = [];
  options: unknown;
  constructor(options: unknown) {
    this.options = options;
    FakeContext.instances.push(this);
  }
  createGain() {
    return new FakeGain();
  }
  createBufferSource() {
    return new FakeSource();
  }
  createPanner() {
    return new FakePanner();
  }
  createBiquadFilter() {
    return new FakeFilter();
  }
  createMediaElementSource(element: FakeAudio) {
    const node = new FakeNode() as FakeNode & { context: FakeContext; element: FakeAudio };
    node.context = this;
    node.element = element;
    element.sourceNode = node;
    return node;
  }
  createBuffer(_channels: number, length: number, sampleRate: number) {
    return fakeBuffer(length / sampleRate, sampleRate);
  }
  async decodeAudioData(data: ArrayBuffer) {
    this.decoded.push(data);
    const bytes = new Uint8Array(data);
    if (bytes[0] !== 0x52) {
      throw new Error('unknown format');
    }
    return fakeBuffer(bytes.length);
  }
  async resume() {
    if (this.state === 'suspended' && (FakeContext.autoplay || FakeContext.activation)) {
      this.setState('running');
    }
  }
  async suspend() {
    if (this.state === 'running') {
      this.setState('suspended');
    }
  }
  async close() {
    this.setState('closed');
  }
  setState(state: 'suspended' | 'running' | 'closed') {
    this.state = state;
    this.onstatechange?.();
  }
}

/** A media element: plays when asked unless told to refuse, its position is moved by the tests */
export class FakeAudio extends EventTarget {
  static all: FakeAudio[] = [];
  /** Name of the error play() fails with, null to play */
  static refuse: string | null = null;
  crossOrigin: string | null = null;
  preload = '';
  loop = false;
  paused = true;
  currentTime = 0;
  duration = NaN;
  playbackRate = 1;
  preservesPitch = true;
  error: { message: string } | null = null;
  src = '';
  plays = 0;
  loads = 0;
  /** The audio graph node made for it */
  sourceNode: FakeNode | null = null;
  /** The gain the node plays into */
  get gain() {
    return (this.sourceNode?.connections[0] as FakeGain | undefined) ?? null;
  }
  constructor() {
    super();
    FakeAudio.all.push(this);
  }
  play() {
    this.plays++;
    if (FakeAudio.refuse) {
      const err = new Error('refused');
      err.name = FakeAudio.refuse;
      return Promise.reject(err);
    }
    this.paused = false;
    this.dispatchEvent(new Event('playing'));
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  load() {
    this.loads++;
  }
  removeAttribute(name: string) {
    if (name === 'src') {
      this.src = '';
    }
  }
  /** The file's start was read */
  loaded(duration: number) {
    this.duration = duration;
    this.dispatchEvent(new Event('durationchange'));
    this.dispatchEvent(new Event('canplay'));
  }
  fire(type: string) {
    this.dispatchEvent(new Event(type));
  }
}

export class FakeDocument extends EventTarget {
  hidden = false;
}

export const g = globalThis as Record<string, unknown>;

export function install() {
  FakeContext.instances = [];
  FakeContext.autoplay = false;
  FakeContext.activation = false;
  FakeSource.all = [];
  FakePanner.all = [];
  FakeFilter.all = [];
  FakeAudio.all = [];
  FakeAudio.refuse = null;
  g.AudioContext = FakeContext;
  g.Audio = FakeAudio;
  g.window = new EventTarget();
  g.document = new FakeDocument();
}

export function uninstall() {
  delete g.AudioContext;
  delete g.window;
  delete g.document;
  delete g.Audio;
}

export function setup(options?: AudioOptions, defer = false) {
  const vfs = new MemoryFS();
  const assets = new AssetManager({ VFS: vfs } as unknown as ResourceManager);
  const system = new AudioSystem(() => assets);
  system._configure(options, defer);
  system._init();
  return { system, assets, vfs, context: () => FakeContext.instances[0] };
}

export function clip(duration: number) {
  return new AudioClip(fakeBuffer(duration), 'test');
}

/** Lets promises settle */
export async function settle() {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
}

/** Waits for loading, which takes more than a few promise turns */
export async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 100 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(condition()).toBe(true);
}

/** A user interaction anywhere on the page */
export async function interact(type = 'pointerdown') {
  FakeContext.activation = true;
  (g.window as EventTarget).dispatchEvent(new Event(type));
  FakeContext.activation = false;
  await settle();
}

export function record(handle: SoundHandle) {
  const events: string[] = [];
  for (const type of ['ready', 'buffering', 'play', 'pause', 'resume', 'loop', 'marker', 'ended'] as const) {
    handle.on(type, (...args: unknown[]) => {
      events.push(args.length ? `${type}:${args.join(',')}` : type);
    });
  }
  return events;
}

export function lastSource() {
  return FakeSource.all[FakeSource.all.length - 1];
}
