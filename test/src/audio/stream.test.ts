import { HttpFS, MemoryFS, PathRedirects } from '@zephyr3d/base';
import type { FakeDocument } from './fake_webaudio';
import {
  FakeAudio,
  FakeContext,
  g,
  install,
  interact,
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

async function running() {
  install();
  FakeContext.autoplay = true;
  const s = setup();
  await settle();
  await s.vfs.writeFile('/a.ogg', new Uint8Array([0x52, 1, 2, 3]).buffer);
  await s.vfs.writeFile('/b.ogg', new Uint8Array([0x52, 4, 5, 6]).buffer);
  return s;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('file URLs', () => {
  test('files served over HTTP have a URL, redirects and mounts followed; others have none', () => {
    g.window = { location: { href: 'https://site.example/app/index.html' } };
    const root = new MemoryFS();
    root.mount('/remote', new HttpFS('https://cdn.example.com/game/'));
    expect(root.getURL('/remote/music/a b.ogg')).toBe('https://cdn.example.com/game/music/a%20b.ogg');
    expect(root.getURL('/local.ogg')).toBeNull();
    expect(root.getURL('https://other.example/x.ogg')).toBe('https://other.example/x.ogg');
    expect(root.getURL('blob:abc')).toBe('blob:abc');
    root.redirects = new PathRedirects();
    root.redirects.load([['/old.ogg', '/remote/music/a.ogg']]);
    expect(root.getURL('/old.ogg')).toBe('https://cdn.example.com/game/music/a.ogg');
    expect(new HttpFS('./assets/').getURL('/x.ogg')).toBe('https://site.example/app/assets/x.ogg');
  });
});

describe('streaming', () => {
  test('a streamed sound plays a media element from an object URL and reports its progress', async () => {
    const { system } = await running();
    const handle = system.play('/a.ogg', { stream: true, loop: true, markers: [{ name: 'a', time: 1 }] });
    const events = record(handle);
    await waitFor(() => handle.state === 'playing');
    const el = FakeAudio.all[0];
    expect(handle.streaming).toBe(true);
    expect(handle.clip).toBeNull();
    expect(el.src.startsWith('blob:')).toBe(true);
    expect(el.crossOrigin).toBe('anonymous');
    expect([el.loop, el.plays, el.preservesPitch]).toEqual([true, 1, false]);
    // The fade in starts once the element plays
    expect(el.gain!.gain.value).toBe(1);
    el.loaded(4);
    expect(handle.duration).toBe(4);
    el.currentTime = 1.5;
    system._update();
    // Back at the start: it repeated
    el.currentTime = 0.5;
    system._update();
    expect(events).toEqual(['play', 'ready', 'marker:a,1', 'loop:1']);
    expect(handle.time).toBe(0.5);
    handle.pitch = 100;
    expect(el.playbackRate).toBe(16);
  });
  test('stopping fades out, then the element goes back to the pool and the URL is revoked', async () => {
    const { system, context } = await running();
    const revoke = jest.spyOn(URL, 'revokeObjectURL');
    const handle = system.play('/a.ogg', { stream: true });
    await waitFor(() => handle.state === 'playing');
    const el = FakeAudio.all[0];
    const url = el.src;
    context().currentTime = 2;
    handle.stop({ fadeOut: 1 });
    system._update();
    expect(handle.state).toBe('stopping');
    context().currentTime = 3.01;
    system._update();
    expect(handle.endReason).toBe('stopped');
    expect([el.src, el.paused]).toEqual(['', true]);
    await settle();
    expect(revoke).toHaveBeenCalledWith(url);
    const again = system.play('/a.ogg', { stream: true });
    await waitFor(() => again.state === 'playing');
    expect(FakeAudio.all.length).toBe(1);
  });
  test('sounds streaming the same file share its object URL', async () => {
    const { system } = await running();
    const create = jest.spyOn(URL, 'createObjectURL');
    const revoke = jest.spyOn(URL, 'revokeObjectURL');
    const a = system.play('/a.ogg', { stream: true });
    const b = system.play('/a.ogg', { stream: true });
    await waitFor(() => a.state === 'playing' && b.state === 'playing');
    expect(create).toHaveBeenCalledTimes(1);
    a._dispose();
    await settle();
    expect(revoke).not.toHaveBeenCalled();
    b._dispose();
    await settle();
    expect(revoke).toHaveBeenCalledTimes(1);
  });
  test('a sound ends when its element does, and on errors', async () => {
    const { system } = await running();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const a = system.play('/a.ogg', { stream: true });
    await waitFor(() => a.state === 'playing');
    FakeAudio.all[0].fire('ended');
    expect(a.endReason).toBe('finished');
    const b = system.play('/b.ogg', { stream: true });
    await waitFor(() => b.state === 'playing');
    const el = FakeAudio.all[0];
    el.error = { message: 'bad format' };
    el.fire('error');
    expect(b.endReason).toBe('error');
    const missing = system.play('/missing.ogg', { stream: true });
    await waitFor(() => missing.state === 'ended');
    expect(missing.endReason).toBe('error');
    expect(warn).toHaveBeenCalledTimes(2);
  });
  test('parts of files, WebM files and loaded clips are decoded instead', async () => {
    const { system, vfs } = await running();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await vfs.writeFile('/c.webm', new Uint8Array([0x52, 1]).buffer);
    expect(system.play('/a.ogg', { stream: true, offset: 1 }).streaming).toBe(false);
    expect(system.play('/c.webm', { stream: true }).streaming).toBe(false);
    await system.loadClip('/b.ogg');
    expect(system.play('/b.ogg', { stream: true }).streaming).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
  });
  test('pausing pauses the element after the fade, resuming plays it on', async () => {
    const { system, context } = await running();
    const handle = system.play('/a.ogg', { stream: true });
    await waitFor(() => handle.state === 'playing');
    const el = FakeAudio.all[0];
    el.currentTime = 2;
    context().currentTime = 1;
    handle.pause();
    expect(handle.time).toBe(2);
    expect(el.paused).toBe(false);
    await sleep(60);
    expect(el.paused).toBe(true);
    handle.resume();
    expect([handle.state, el.paused, el.plays]).toEqual(['playing', false, 2]);
    // Resumed before the fade out is over: the element never stops
    handle.pause();
    handle.resume();
    await sleep(60);
    expect([el.paused, el.plays]).toEqual([false, 2]);
    expect(el.gain!.gain.value).toBe(1);
  });
  test('streamed sounds wait for the output, and pause with it while the page is hidden', async () => {
    install();
    const { system, vfs } = setup();
    await vfs.writeFile('/a.ogg', new Uint8Array([0x52, 1]).buffer);
    const handle = system.play('/a.ogg', { stream: true, loop: true });
    await waitFor(() => FakeAudio.all.length > 0 && FakeAudio.all[0].src !== '');
    const el = FakeAudio.all[0];
    expect(el.plays).toBe(0);
    await interact();
    expect([handle.state, el.plays]).toEqual(['playing', 1]);
    const doc = g.document as FakeDocument;
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect([handle.state, el.paused]).toEqual(['playing', true]);
    doc.hidden = false;
    FakeContext.autoplay = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect([el.paused, el.plays]).toEqual([false, 2]);
  });
  test('an element the browser refuses to play plays on the next interaction', async () => {
    const { system } = await running();
    const blocked = jest.fn();
    system.on('blocked', blocked);
    FakeAudio.refuse = 'NotAllowedError';
    const handle = system.play('/a.ogg', { stream: true });
    await waitFor(() => FakeAudio.all.length > 0 && FakeAudio.all[0].plays === 1);
    await settle();
    system._update();
    expect(blocked).toHaveBeenCalledTimes(1);
    const el = FakeAudio.all[0];
    expect(el.paused).toBe(true);
    FakeAudio.refuse = null;
    await interact();
    expect([handle.state, el.paused, el.plays]).toEqual(['playing', false, 2]);
  });
  test('buffering is reported, and playing on after it', async () => {
    const { system } = await running();
    const handle = system.play('/a.ogg', { stream: true });
    const events = record(handle);
    await waitFor(() => handle.state === 'playing');
    const el = FakeAudio.all[0];
    el.fire('waiting');
    el.fire('waiting');
    el.fire('playing');
    system._update();
    expect(events).toEqual(['play', 'buffering', 'ready']);
  });
});

describe('music', () => {
  test('a new track crossfades with the playing one at equal power', async () => {
    const { system, context } = await running();
    const music = system.music;
    const a = music.play('/a.ogg');
    await waitFor(() => a.state === 'playing');
    const elA = FakeAudio.all[0];
    expect([a.streaming, a.loop, a.bus.name]).toEqual([true, true, 'Music']);
    const changes: unknown[] = [];
    music.on('trackchange', (track) => void changes.push(track));
    system._update();
    expect(changes).toEqual([a]);
    context().currentTime = 5;
    const b = music.play('/b.ogg', { crossfade: 2 });
    await waitFor(() => b.state === 'playing');
    const elB = FakeAudio.all[1];
    expect(a.state).toBe('stopping');
    const out = elA.gain!.gain.calls.at(-1)!;
    const fadeIn = elB.gain!.gain.calls.at(-1)!;
    expect([out[0], out[2], out[3], fadeIn[0], fadeIn[2], fadeIn[3]]).toEqual(['curve', 5, 2, 'curve', 5, 2]);
    const outValues = out[1] as Float32Array;
    const inValues = fadeIn[1] as Float32Array;
    const mid = outValues.length >> 1;
    expect(outValues[0]).toBeCloseTo(1, 5);
    expect(outValues[outValues.length - 1]).toBe(0);
    expect(outValues[mid] ** 2 + inValues[mid] ** 2).toBeCloseTo(1, 2);
    system._update();
    expect(changes).toEqual([a]);
    context().currentTime = 7.01;
    system._update();
    expect(a.endReason).toBe('stopped');
    expect(changes).toEqual([a, b]);
    expect(music.current).toBe(b);
  });
  test('asking for the playing track keeps it, stopping ends it', async () => {
    const { system } = await running();
    const music = system.music;
    const a = music.play('/a.ogg', { stream: false });
    await waitFor(() => a.state === 'playing');
    expect(a.streaming).toBe(false);
    expect(music.play('/a.ogg')).toBe(a);
    music.pause();
    expect(a.state).toBe('paused');
    expect(music.play('/a.ogg')).toBe(a);
    expect(a.state).toBe('playing');
    music.stop({ fadeOut: 1 });
    expect(a.state).toBe('stopping');
    expect(music.current).toBeNull();
  });
});
