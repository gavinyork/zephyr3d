import { MemoryFS, PathRedirects } from '@zephyr3d/base';
import { createManifestSourceResolver } from '../../../libs/scene/src/asset/asset_manifest';
import {
  defaultAudioImportSettings,
  getOpusBitrate,
  normalizeAudioImportSettings,
  readAudioImportSettings,
  writeAudioImportSettings
} from '../../../libs/scene/src/asset/audio_settings';
import { FakeContext, install, settle, setup, uninstall, waitFor } from './fake_webaudio';

afterEach(() => {
  uninstall();
  jest.restoreAllMocks();
});

const bytes = (...values: number[]) => new Uint8Array(values).buffer;

async function build() {
  install();
  FakeContext.autoplay = true;
  const s = setup();
  await settle();
  await s.vfs.writeFile('/assets/a.wav', bytes(0x52, 1), { create: true });
  await s.vfs.writeFile('/assets/a.0123.ogg', bytes(0x52, 2, 2), { create: true });
  await s.vfs.writeFile('/assets/plain.wav', bytes(0x52, 3), { create: true });
  const manifest = { version: 1 as const, textures: {}, audio: { '/assets/a.wav': '/assets/a.0123.ogg' } };
  s.assets.assetSourceResolver = createManifestSourceResolver(s.vfs, manifest);
  const reads: string[] = [];
  const read = s.vfs.readFile.bind(s.vfs);
  jest.spyOn(s.vfs, 'readFile').mockImplementation((path: string, options: any) => {
    reads.push(path);
    return read(path, options);
  });
  return { ...s, manager: s.assets, reads };
}

describe('audio import settings', () => {
  test('files are not compressed unless their .zmeta says so', async () => {
    const vfs = new MemoryFS();
    await vfs.writeFile('/a.wav', bytes(1));
    expect(await readAudioImportSettings(vfs, '/a.wav')).toEqual({
      compression: 'none',
      quality: 'normal',
      channels: 'auto'
    });
    await writeAudioImportSettings(vfs, '/a.wav', { ...defaultAudioImportSettings('opus'), quality: 'high' });
    expect(JSON.parse((await vfs.readFile('/a.wav.zmeta', { encoding: 'utf8' })) as string)).toEqual({
      version: 1,
      audio: { compression: 'opus', quality: 'high', channels: 'auto' }
    });
    expect((await readAudioImportSettings(vfs, '/a.wav')).quality).toBe('high');
  });
  test('invalid settings fall back to the defaults', () => {
    expect(normalizeAudioImportSettings({ compression: 'mp3', quality: 3, channels: 'mono' })).toEqual({
      compression: 'none',
      quality: 'normal',
      channels: 'mono'
    });
    expect(normalizeAudioImportSettings(null)).toEqual(defaultAudioImportSettings());
  });
  test('bit rates go up with quality and channels', () => {
    const rates = (['low', 'normal', 'high'] as const).map((q) => [
      getOpusBitrate(q, 1),
      getOpusBitrate(q, 2)
    ]);
    expect(rates).toEqual([
      [40000, 64000],
      [64000, 96000],
      [80000, 128000]
    ]);
  });
});

describe('compressed copies in builds', () => {
  test('clips are decoded from the shipped file, others from their own', async () => {
    const { manager, reads } = await build();
    const clip = await manager.fetchAudioClip('/assets/a.wav');
    expect(clip?.name).toBe('/assets/a.wav');
    expect(reads).toEqual(['/assets/a.0123.ogg']);
    expect(manager.getAudioClip('/assets/a.wav')).toBe(clip);
    await manager.fetchAudioClip('/assets/plain.wav');
    expect(reads).toEqual(['/assets/a.0123.ogg', '/assets/plain.wav']);
    expect(manager.releaseAudioClip('/assets/a.wav')).toBe(true);
    expect(manager.getAudioClip('/assets/a.wav')).toBeNull();
  });
  test('old paths of moved files find the shipped file too', async () => {
    const { manager, vfs, reads } = await build();
    vfs.redirects = new PathRedirects();
    vfs.redirects.load([['/assets/old.wav', '/assets/a.wav']]);
    expect(await manager.fetchAudioClip('/assets/old.wav')).toBe(
      await manager.fetchAudioClip('/assets/a.wav')
    );
    expect(reads).toEqual(['/assets/a.0123.ogg']);
    expect(await manager.locateAssetSource('/assets/old.wav', 'audio')).toBe('/assets/a.0123.ogg');
  });
  test('a file system given explicitly is read itself', async () => {
    const { manager, vfs, reads } = await build();
    await manager.fetchAudioClip('/assets/a.wav');
    await manager.fetchAudioClip('/assets/a.wav', { overrideVFS: vfs });
    expect(reads).toEqual(['/assets/a.0123.ogg', '/assets/a.wav']);
  });
  test('streamed sounds stream the shipped file', async () => {
    const { system, vfs } = await build();
    const urls: string[] = [];
    jest.spyOn(vfs, 'getURL').mockImplementation((path: string) => {
      urls.push(path);
      return `https://cdn.example.com${path}`;
    });
    const a = system.play('/assets/a.wav', { stream: true });
    const b = system.play('/assets/plain.wav', { stream: true });
    await waitFor(() => a.state === 'playing' && b.state === 'playing');
    expect(urls.sort()).toEqual(['/assets/a.0123.ogg', '/assets/plain.wav']);
  });
  test('resolvers that only give data leave streams to the source', async () => {
    const { manager } = await build();
    manager.assetSourceResolver = async () => null;
    expect(await manager.locateAssetSource('/assets/a.wav', 'audio')).toBe('/assets/a.wav');
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    manager.assetSourceResolver = Object.assign(async () => null, {
      locate: () => Promise.reject(new Error('gone'))
    });
    expect(await manager.locateAssetSource('/assets/a.wav', 'audio')).toBe('/assets/a.wav');
  });
});
