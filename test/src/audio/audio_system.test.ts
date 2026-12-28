import { MemoryFS } from '@zephyr3d/base';
import type { ResourceManager } from '../../../libs/scene/src';
import { AssetManager } from '../../../libs/scene/src/asset/assetmanager';
import { AudioSystem } from '../../../libs/scene/src/audio/audio_system';
import { AudioClip } from '../../../libs/scene/src/audio/clip';
import type { SoundHandle } from '../../../libs/scene/src/audio/sound';
import type { AudioOptions } from '../../../libs/scene/src/audio/types';

// A Web Audio stand-in: records what is scheduled, its clock is moved by the tests

class FakeParam {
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
}

class FakeNode {
  connections: unknown[] = [];
  connect(dest: unknown) {
    this.connections.push(dest);
    return dest;
  }
  disconnect() {
    this.connections = [];
  }
}

class FakeGain extends FakeNode {
  gain = new FakeParam(1);
}

class FakeSource extends FakeNode {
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

function fakeBuffer(duration: number, sampleRate = 48000) {
  const length = Math.round(duration * sampleRate);
  return { duration, length, sampleRate, numberOfChannels: 2 } as unknown as AudioBuffer;
}

class FakeContext {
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

class FakeDocument extends EventTarget {
  hidden = false;
}

const g = globalThis as Record<string, unknown>;

function install() {
  FakeContext.instances = [];
  FakeContext.autoplay = false;
  FakeContext.activation = false;
  FakeSource.all = [];
  g.AudioContext = FakeContext;
  g.window = new EventTarget();
  g.document = new FakeDocument();
}

afterEach(() => {
  delete g.AudioContext;
  delete g.window;
  delete g.document;
  jest.restoreAllMocks();
});

function setup(options?: AudioOptions, defer = false) {
  const vfs = new MemoryFS();
  const assets = new AssetManager({ VFS: vfs } as unknown as ResourceManager);
  const system = new AudioSystem(() => assets);
  system._configure(options, defer);
  system._init();
  return { system, assets, vfs, context: () => FakeContext.instances[0] };
}

function clip(duration: number) {
  return new AudioClip(fakeBuffer(duration), 'test');
}

/** Lets promises settle */
async function settle() {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
}

/** Waits for loading, which takes more than a few promise turns */
async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 100 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(condition()).toBe(true);
}

/** A user interaction anywhere on the page */
async function interact(type = 'pointerdown') {
  FakeContext.activation = true;
  (g.window as EventTarget).dispatchEvent(new Event(type));
  FakeContext.activation = false;
  await settle();
}

function record(handle: SoundHandle) {
  const events: string[] = [];
  for (const type of ['ready', 'play', 'pause', 'resume', 'loop', 'marker', 'ended'] as const) {
    handle.on(type, (...args: unknown[]) => {
      events.push(args.length ? `${type}:${args.join(',')}` : type);
    });
  }
  return events;
}

function lastSource() {
  return FakeSource.all[FakeSource.all.length - 1];
}

describe('without audio output', () => {
  test('a missing Web Audio leaves the system unavailable, sounds end at once', async () => {
    const vfs = new MemoryFS();
    const assets = new AssetManager({ VFS: vfs } as unknown as ResourceManager);
    const system = new AudioSystem(() => assets);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    system._init();
    expect(system.available).toBe(false);
    const handle = system.play(clip(1));
    const events = record(handle);
    system._update();
    expect(handle.state).toBe('ended');
    expect(events).toEqual(['ended:unavailable']);
    expect(await system.loadClip('/a.ogg')).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    // Settings are kept all the same
    system.bus('Music')!.volume = 0.5;
    expect(system.bus('Music')!.volume).toBe(0.5);
  });
  test('turned off, no context is created', () => {
    install();
    const { system } = setup({ enabled: false });
    expect(system.state).toBe('unavailable');
    expect(FakeContext.instances.length).toBe(0);
    expect(system.play(clip(1)).endReason).toBe('unavailable');
  });
});

describe('unlocking', () => {
  test('one-shots asked to play while locked are dropped, repeating sounds wait', async () => {
    install();
    const { system } = setup();
    const systemEvents: string[] = [];
    system.on('blocked', () => void systemEvents.push('blocked'));
    system.on('unlocked', () => void systemEvents.push('unlocked'));
    system.on('statechange', (s) => void systemEvents.push(`state:${s}`));
    await settle();
    expect(system.state).toBe('locked');
    const shot = system.play(clip(1));
    const shot2 = system.play(clip(1));
    const music = system.play(clip(10), { loop: true, bus: 'Music' });
    const shotEvents = record(shot);
    const musicEvents = record(music);
    system._update();
    expect(shot.endReason).toBe('blocked');
    expect(shot2.endReason).toBe('blocked');
    expect(shotEvents).toEqual(['ready', 'ended:blocked']);
    expect(music.state).toBe('pending');
    expect(systemEvents).toEqual(['blocked']);
    await interact();
    expect(system.state).toBe('running');
    expect(music.state).toBe('playing');
    system._update();
    expect(musicEvents).toEqual(['ready', 'play']);
    expect(systemEvents).toEqual(['blocked', 'state:running', 'unlocked']);
    expect(lastSource().loop).toBe(true);
  });
  test('the unlock listeners go once the output runs', async () => {
    install();
    const { system } = setup();
    const remove = jest.spyOn(g.window as EventTarget, 'removeEventListener');
    await interact('keydown');
    expect(system.state).toBe('running');
    expect(remove).toHaveBeenCalled();
    // A silent source was started inside the interaction
    expect(FakeSource.all.length).toBe(1);
    expect(FakeSource.all[0].started).not.toBeNull();
  });
  test('the output runs at once where autoplay is allowed', async () => {
    install();
    FakeContext.autoplay = true;
    const { system } = setup();
    await settle();
    expect(system.state).toBe('running');
    expect(system.play(clip(1)).state).toBe('playing');
  });
  test('the editor starts its output only when something plays', async () => {
    install();
    const { system } = setup(undefined, true);
    expect(FakeContext.instances.length).toBe(0);
    system.play(clip(1));
    expect(FakeContext.instances.length).toBe(1);
  });
  test('waiting sounds may start as far in as they would have been', async () => {
    install();
    const { system } = setup();
    const now = jest.spyOn(performance, 'now').mockReturnValue(1000);
    const music = system.play(clip(10), { loop: true, syncToTimeline: true });
    now.mockReturnValue(4500);
    await interact();
    expect(music.state).toBe('playing');
    expect(lastSource().started!.offset).toBeCloseTo(3.5, 6);
  });
});

describe('playing', () => {
  async function running(options?: AudioOptions) {
    install();
    FakeContext.autoplay = true;
    const s = setup(options);
    await settle();
    return s;
  }
  test('events are reported in the frame update, the end promise after them', async () => {
    const { system } = await running();
    const handle = system.play(clip(2));
    const events = record(handle);
    let resolved = '';
    handle.ended.then((r) => {
      resolved = r;
    });
    expect(events).toEqual([]);
    system._update();
    expect(events).toEqual(['ready', 'play']);
    lastSource().end();
    expect(handle.state).toBe('ended');
    await settle();
    expect(resolved).toBe('');
    system._update();
    expect(events).toEqual(['ready', 'play', 'ended:finished']);
    await settle();
    expect(resolved).toBe('finished');
    expect(system.sounds.length).toBe(0);
    expect(system.playingCount).toBe(0);
  });
  test('a part of a clip plays from its offset for its length', async () => {
    const { system } = await running();
    system.play(clip(10), { offset: 2, duration: 3 });
    expect(lastSource().started).toEqual({ when: 0, offset: 2, duration: 3 });
    system.play(clip(10), { offset: 2, duration: 6, loop: true, loopStart: 1, loopEnd: 4 });
    const src = lastSource();
    expect(src.started).toEqual({ when: 0, offset: 2 });
    expect([src.loopStart, src.loopEnd]).toEqual([3, 6]);
  });
  test('markers and loops are reported as playback passes them', async () => {
    const { system, context } = await running();
    const handle = system.play(clip(10), {
      loop: true,
      loopStart: 2,
      loopEnd: 4,
      markers: [
        { name: 'start', time: 0 },
        { name: 'hit', time: 3 }
      ]
    });
    const events = record(handle);
    system._update();
    expect(events).toEqual(['ready', 'play', 'marker:start,0']);
    context().currentTime = 3.5;
    system._update();
    expect(events.slice(3)).toEqual(['marker:hit,3']);
    context().currentTime = 5.5;
    system._update();
    expect(events.slice(4)).toEqual(['marker:hit,3', 'loop:1']);
  });
  test('stopping fades out, then ends when the source stops', async () => {
    const { system, context } = await running();
    const handle = system.play(clip(10), { volume: 0.8 });
    context().currentTime = 1;
    handle.stop({ fadeOut: 0.5 });
    expect(handle.state).toBe('stopping');
    expect(lastSource().stoppedAt).toBe(1.5);
    lastSource().end();
    expect(handle.endReason).toBe('stopped');
  });
  test('pausing and resuming go on from the same place', async () => {
    const { system, context } = await running();
    const handle = system.play(clip(10));
    const events = record(handle);
    context().currentTime = 2;
    handle.pause();
    expect(handle.state).toBe('paused');
    expect(handle.time).toBeCloseTo(2, 6);
    const first = lastSource();
    expect(first.stoppedAt).toBeCloseTo(2.005, 6);
    context().currentTime = 7;
    handle.resume();
    expect(lastSource()).not.toBe(first);
    expect(lastSource().started).toEqual({ when: 7, offset: 2, duration: 8 });
    // The old source ending does not end the sound
    first.end();
    expect(handle.state).toBe('playing');
    system._update();
    expect(events).toEqual(['ready', 'play', 'pause', 'resume']);
  });
  test('the least important or oldest sound gives way when too many play', async () => {
    const { system } = await running({ maxVoices: 2 });
    const a = system.play(clip(10), { priority: 1 });
    const b = system.play(clip(10), { priority: 0 });
    const c = system.play(clip(10), { priority: 1 });
    expect(b.state).toBe('stopping');
    system._update();
    FakeSource.all[1].end();
    expect(b.endReason).toBe('stolen');
    expect(system.playingCount).toBe(2);
    const d = system.play(clip(10), { priority: 1 });
    expect(a.state).toBe('stopping');
    expect(c.state).toBe('playing');
    expect(d.state).toBe('playing');
    // All playing are more important
    const e = system.play(clip(10), { priority: 0 });
    expect(e.endReason).toBe('rejected');
  });
  test('bus volumes, mutes and stops reach the sounds under them', async () => {
    const { system } = await running();
    const music = system.bus('Music')!;
    const node = music._node as unknown as FakeGain;
    music.volumeDb = -6;
    expect(node.gain.value).toBeCloseTo(0.501, 3);
    music.muted = true;
    expect(node.gain.value).toBe(0);
    expect(music.volumeDb).toBeCloseTo(-6, 6);
    const sub = system.createBus('Stingers', 'Music');
    const stinger = system.play(clip(5), { bus: 'Stingers' });
    const shot = system.play(clip(5));
    system.stopAll({ bus: music });
    expect(stinger.state).toBe('stopping');
    expect(shot.state).toBe('playing');
    expect(sub.isUnder(system.master)).toBe(true);
  });
  test('pitch changes keep the position', async () => {
    const { system, context } = await running();
    const handle = system.play(clip(10));
    context().currentTime = 2;
    handle.pitch = 2;
    context().currentTime = 3;
    expect(handle.time).toBeCloseTo(4, 6);
    expect(handle.endTime).toBeCloseTo(6, 6);
  });
  test('hiding the page suspends the output, showing it resumes', async () => {
    const { system } = await running();
    const doc = g.document as FakeDocument;
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(system.state).toBe('suspended');
    doc.hidden = false;
    FakeContext.autoplay = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(system.state).toBe('running');
  });
});

describe('loading', () => {
  async function running() {
    install();
    FakeContext.autoplay = true;
    const s = setup();
    await settle();
    return s;
  }
  test('clips decode once from a copy of the file and stay cached until released', async () => {
    const { system, vfs, context } = await running();
    await vfs.writeFile('/a.ogg', new Uint8Array([0x52, 1, 2, 3]).buffer);
    const [a, b] = await Promise.all([system.loadClip('/a.ogg'), system.loadClip('/a.ogg')]);
    expect(a).toBeInstanceOf(AudioClip);
    expect(a).toBe(b);
    expect(a!.duration).toBe(4);
    expect(context().decoded.length).toBe(1);
    expect(system.getLoadedClip('/a.ogg')).toBe(a);
    // Decoding takes the buffer it is given over: the file system keeps its own
    expect(new Uint8Array((await vfs.readFile('/a.ogg', { encoding: 'binary' })) as ArrayBuffer).length).toBe(
      4
    );
    expect(system.releaseClip('/a.ogg')).toBe(true);
    expect(system.getLoadedClip('/a.ogg')).toBeNull();
  });
  test('files that cannot be read or decoded give null and are not cached', async () => {
    const { system, vfs } = await running();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    await vfs.writeFile('/bad.ogg', new Uint8Array([0, 1]).buffer);
    expect(await system.loadClip('/bad.ogg')).toBeNull();
    expect(await system.loadClip('/missing.ogg')).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    const handle = system.play('/bad.ogg');
    await waitFor(() => handle.state === 'ended');
    expect(handle.endReason).toBe('error');
  });
  test('a sound played by path starts once its clip is loaded', async () => {
    const { system, vfs } = await running();
    await vfs.writeFile('/b.ogg', new Uint8Array([0x52, 1]).buffer);
    const handle = system.play('/b.ogg', { loop: true });
    expect(handle.state).toBe('pending');
    await waitFor(() => handle.state === 'playing');
    expect(handle.clip).toBe(system.getLoadedClip('/b.ogg'));
  });
});
