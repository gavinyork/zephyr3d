import { MemoryFS } from '@zephyr3d/base';
import { AssetManager, AssetPreloadTask, FontAsset, ResourceManager } from '../../../libs/scene/src';

function setup() {
  const vfs = new MemoryFS();
  const manager = new AssetManager({ VFS: vfs } as unknown as ResourceManager);
  return { manager, vfs };
}

afterEach(() => {
  jest.restoreAllMocks();
});

test('identical paths in different file systems are independent and path invalidation clears both', async () => {
  const { manager, vfs } = setup();
  const other = new MemoryFS();
  await vfs.writeFile('/file', 'A');
  await other.writeFile('/file', 'B');
  const read = jest.spyOn(other, 'readFile');
  const fetchOther = () => manager.fetchTextData('/file', undefined, undefined, { overrideVFS: other });
  expect(await manager.fetchTextData('/file')).toBe('A');
  expect(await Promise.all([fetchOther(), fetchOther()])).toEqual(['B', 'B']);
  expect(read).toHaveBeenCalledTimes(1);
  expect(manager.invalidateAsset('/file')).toBe(2);
  await fetchOther();
  expect(read).toHaveBeenCalledTimes(2);
});

test('preload lists deduplicate within each VFS', async () => {
  const { manager, vfs } = setup();
  const other = new MemoryFS();
  await vfs.writeFile('/data', 'A');
  await other.writeFile('/data', 'B');
  const request = { type: 'text' as const, url: '/data', options: { overrideVFS: other } };
  const task = new AssetPreloadTask(vfs, manager, [[{ type: 'text', url: '/data' }, request, request]]);
  expect(await task.run()).toMatchObject({ total: 2, completed: 2, failed: 0 });
  expect(manager.invalidateAsset('/data')).toBe(2);
});

test('failed loads can be retried, including null from binary loaders', async () => {
  const { manager, vfs } = setup();
  await expect(manager.fetchTextData('/file')).rejects.toBeDefined();
  await vfs.writeFile('/file', 'ok');
  expect(await manager.fetchTextData('/file')).toBe('ok');
  const bytes = new ArrayBuffer(4);
  jest.spyOn(manager, 'loadBinaryData').mockResolvedValueOnce(null).mockResolvedValueOnce(bytes);
  expect(await manager.fetchBinaryData('/bin')).toBeNull();
  expect(await manager.fetchBinaryData('/bin')).toBe(bytes);
  await vfs.writeFile('/json', 'null');
  expect(await manager.fetchJsonData('/json')).toBeNull();
  await vfs.writeFile('/json', '1');
  expect(await manager.fetchJsonData('/json')).toBeNull();
});

test('a rejected request cannot evict its replacement', async () => {
  const { manager } = setup();
  let fail: (reason: Error) => void;
  const pending = new Promise<string>((_, reject) => {
    fail = reject;
  });
  const load = jest.spyOn(manager, 'loadTextData').mockReturnValueOnce(pending).mockResolvedValue('new');
  const old = manager.fetchTextData('/path');
  manager.invalidateAsset('/path');
  await manager.fetchTextData('/path');
  fail(new Error('old'));
  await expect(old).rejects.toThrow('old');
  expect(await manager.fetchTextData('/path')).toBe('new');
  expect(load).toHaveBeenCalledTimes(2);
});

test('font lookups publish only loaded fonts and ignore late results after release', async () => {
  const { manager } = setup();
  const font = Object.create(FontAsset.prototype);
  jest.spyOn(FontAsset, 'fromBuffer').mockReturnValue(font);
  jest.spyOn(manager, 'loadBinaryData').mockResolvedValue(new ArrayBuffer(4));
  const first = manager.fetchFontAsset('/font');
  expect(manager.getFontAsset('/font')).toBeNull();
  expect(manager.releaseFontAsset('/font')).toBe(true);
  await first;
  expect(manager.getFontAsset('/font')).toBeNull();
  expect(await manager.fetchFontAsset('/font')).toBe(font);
  expect(manager.getFontAsset('/font')).toBe(font);
  expect(manager.releaseFontAsset('/font')).toBe(true);
  expect(manager.getFontAsset('/font')).toBeNull();
});

test('releasing a font by object affects only its source and never a replacement', async () => {
  const vfs = new MemoryFS();
  const other = new MemoryFS();
  const manager = new ResourceManager(vfs);
  await vfs.writeFile('/font', new ArrayBuffer(4));
  await other.writeFile('/font', new ArrayBuffer(4));
  jest.spyOn(FontAsset, 'fromBuffer').mockImplementation(() => Object.create(FontAsset.prototype));
  const options = { overrideVFS: other };
  const original = await manager.fetchFontAsset('/font');
  const alternate = await manager.fetchFontAsset('/font', options);
  expect(alternate).not.toBe(original);
  expect(manager.releaseFontAsset(alternate)).toBe(true);
  expect(manager.getFontAsset('/font')).toBe(original);
  expect(manager.getFontAsset('/font', options)).toBeNull();
  const replacement = await manager.fetchFontAsset('/font', options);
  expect(manager.releaseFontAsset(alternate)).toBe(false);
  expect(manager.getFontAsset('/font', options)).toBe(replacement);
});

test('failed texture requests retry and color space remains part of the key', async () => {
  const { manager } = setup();
  const color = Object.create(null);
  const linear = Object.create(null);
  const load = jest
    .spyOn(manager, 'loadTexture')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(color)
    .mockResolvedValueOnce(linear);
  await expect(manager.fetchTexture('/tex')).rejects.toThrow('offline');
  expect(await manager.fetchTexture('/tex')).toBe(color);
  expect(await manager.fetchTexture('/tex', { linearColorSpace: true })).toBe(linear);
  expect(await manager.fetchTexture('/tex')).toBe(color);
  expect(load).toHaveBeenCalledTimes(3);
  expect(manager.invalidateAsset('/tex')).toBe(2);
});
