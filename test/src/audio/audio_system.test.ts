import { MemoryFS } from '@zephyr3d/base';
import type { ResourceManager } from '../../../libs/scene/src';
import { AssetManager } from '../../../libs/scene/src/asset/assetmanager';
import { AudioSystem } from '../../../libs/scene/src/audio/audio_system';
import { AudioClip } from '../../../libs/scene/src/audio/clip';
import type { AudioOptions } from '../../../libs/scene/src/audio/types';
import type { FakeDocument, FakeGain } from './fake_webaudio';
import {
  FakeContext,
  FakeSource,
  clip,
  g,
  install,
  interact,
  lastSource,
  record,
  settle,
  setup,
  uninstall,
  waitFor
} from './fake_webaudio';

afterEach(() => {
  uninstall();
  jest.restoreAllMocks();
});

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
  test('held back tells whether the locked output keeps sounds from being heard', async () => {
    install();
    const { system, vfs } = setup();
    await settle();
    expect([system.state, system.heldBack]).toEqual(['locked', false]);
    // A repeating sound still loading will wait once loaded
    await vfs.writeFile('/loop.ogg', new Uint8Array([0x52, 1]).buffer);
    const loading = system.play('/loop.ogg', { loop: true });
    expect([loading.state, system.heldBack]).toEqual(['pending', true]);
    loading.stop();
    await waitFor(() => loading.state === 'ended');
    expect(system.heldBack).toBe(false);
    // A dropped one-shot, then a waiting loop
    system.play(clip(1));
    expect(system.heldBack).toBe(true);
    system.play(clip(10), { loop: true });
    await interact();
    expect([system.state, system.heldBack]).toEqual(['running', false]);
  });
  test('nothing is held back where autoplay is allowed or there is no output', async () => {
    install();
    FakeContext.autoplay = true;
    const { system } = setup();
    await settle();
    system.play(clip(10), { loop: true });
    expect(system.heldBack).toBe(false);
    const off = setup({ enabled: false }).system;
    off.play(clip(10), { loop: true });
    expect(off.heldBack).toBe(false);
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
