import { MemoryFS, PathRedirects } from '@zephyr3d/base';

const text = { encoding: 'utf8', create: true } as const;

async function project(files: string[], save?: (r: PathRedirects) => Promise<void>) {
  const vfs = new MemoryFS();
  for (const path of files) {
    const dir = vfs.dirname(path);
    if (!(await vfs.exists(dir))) {
      await vfs.makeDirectory(dir, true);
    }
    await vfs.writeFile(path, path, text);
  }
  vfs.redirects = new PathRedirects({
    root: '/assets',
    excluded: ['/assets/@builtins'],
    sidecarSuffixes: ['.zmeta'],
    save
  });
  return vfs;
}
const read = (vfs: MemoryFS, path: string) => vfs.readFile(path, { encoding: 'utf8' });
const refused = (task: Promise<unknown>) => expect(task).rejects.toMatchObject({ code: 'EREDIRECT' });

describe('path redirects', () => {
  test('an old path reads the moved file, directly after any number of moves', async () => {
    const vfs = await project(['/assets/a.png']);
    await vfs.move('/assets/a.png', '/assets/b.png');
    await vfs.move('/assets/b.png', '/assets/c.png');
    expect(vfs.redirects!.entries()).toEqual([
      ['/assets/a.png', '/assets/c.png'],
      ['/assets/b.png', '/assets/c.png']
    ]);
    expect(await read(vfs, '/assets/a.png')).toBe('/assets/a.png');
    expect(await vfs.exists('/assets/b.png')).toBe(true);
    expect((await vfs.stat('/assets/a.png')).isFile).toBe(true);
    expect((await vfs.readDirectory('/assets')).map((e) => e.name)).toEqual(['c.png']);
  });

  test('a file can move back to its old path', async () => {
    const vfs = await project(['/assets/a.png']);
    await vfs.move('/assets/a.png', '/assets/b.png');
    await vfs.move('/assets/b.png', '/assets/a.png');
    expect(vfs.redirects!.entries()).toEqual([['/assets/b.png', '/assets/a.png']]);
    expect(await read(vfs, '/assets/b.png')).toBe('/assets/a.png');
  });

  test('a directory redirects its files and leaves its name free', async () => {
    const vfs = await project(['/assets/old/a.png', '/assets/old/sub/b.png', '/assets/old2/c.png']);
    await vfs.move('/assets/old', '/assets/new');
    await vfs.move('/assets/new/a.png', '/assets/a.png');
    expect(vfs.redirects!.entries()).toEqual([
      ['/assets/new/a.png', '/assets/a.png'],
      ['/assets/old/a.png', '/assets/a.png'],
      ['/assets/old/sub/b.png', '/assets/new/sub/b.png']
    ]);
    await vfs.makeDirectory('/assets/old');
    await vfs.writeFile('/assets/old/other.png', 'other', text);
    await refused(vfs.writeFile('/assets/old/a.png', 'x', text));
    expect(await read(vfs, '/assets/old2/c.png')).toBe('/assets/old2/c.png');
  });

  test('a directory can move back, but not onto the old path of another file', async () => {
    const vfs = await project(['/assets/a/x.png', '/assets/b/x.png']);
    await vfs.move('/assets/a', '/assets/c');
    await refused(vfs.move('/assets/b', '/assets/a'));
    expect(await read(vfs, '/assets/b/x.png')).toBe('/assets/b/x.png');
    await vfs.move('/assets/c', '/assets/a');
    expect(vfs.redirects!.entries()).toEqual([['/assets/c/x.png', '/assets/a/x.png']]);
  });

  test('nothing is created or deleted at an old path', async () => {
    const vfs = await project(['/assets/a.png', '/assets/z.png']);
    await vfs.move('/assets/a.png', '/assets/b.png');
    await refused(vfs.writeFile('/assets/a.png', 'x', text));
    await refused(vfs.makeDirectory('/assets/a.png'));
    await refused(vfs.deleteFile('/assets/a.png'));
    await refused(vfs.copyFile('/assets/z.png', '/assets/a.png', { overwrite: true }));
    await refused(vfs.move('/assets/z.png', '/assets/a.png', { overwrite: true }));
    await refused(vfs.move('/assets/a.png', '/assets/y.png'));
    expect(await read(vfs, '/assets/b.png')).toBe('/assets/a.png');
    expect(await read(vfs, '/assets/z.png')).toBe('/assets/z.png');
  });

  test('deleting files forgets the redirects leading to them', async () => {
    const vfs = await project(['/assets/a.png', '/assets/d/b.png']);
    await vfs.move('/assets/a.png', '/assets/c.png');
    await vfs.move('/assets/d', '/assets/e');
    await vfs.deleteFile('/assets/c.png');
    expect(vfs.redirects!.size).toBe(1);
    await vfs.deleteDirectory('/assets/e', true);
    expect(vfs.redirects!.size).toBe(0);
    await vfs.writeFile('/assets/a.png', 'new', text);
    expect(await read(vfs, '/assets/a.png')).toBe('new');
  });

  test('hidden, excluded and outside files leave none; sidecars follow their file', async () => {
    const vfs = await project([
      '/assets/a.png',
      '/assets/a.png.zmeta',
      '/assets/.sdf/x',
      '/libs/l.js',
      '/assets/@builtins/m'
    ]);
    await vfs.move('/assets/.sdf/x', '/assets/.sdf/y');
    await vfs.move('/libs/l.js', '/libs/m.js');
    await vfs.move('/assets/@builtins/m', '/assets/@builtins/n');
    expect(vfs.redirects!.size).toBe(0);
    // Before the file: afterwards the path of the sidecar redirects too
    await vfs.move('/assets/a.png.zmeta', '/assets/b.png.zmeta');
    await vfs.move('/assets/a.png', '/assets/b.png');
    expect(vfs.redirects!.entries()).toEqual([['/assets/a.png', '/assets/b.png']]);
    expect(await read(vfs, '/assets/a.png.zmeta')).toBe('/assets/a.png.zmeta');
  });

  test('a move that cannot be recorded is undone', async () => {
    let fail = false;
    const vfs = await project(['/assets/a.png'], async () => {
      if (fail) {
        throw new Error('disk full');
      }
    });
    fail = true;
    await expect(vfs.move('/assets/a.png', '/assets/b.png')).rejects.toThrow('disk full');
    expect((await vfs.readDirectory('/assets')).map((e) => e.name)).toEqual(['a.png']);
    expect(vfs.redirects!.size).toBe(0);
    fail = false;
    await vfs.move('/assets/a.png', '/assets/b.png');
    expect(vfs.redirects!.size).toBe(1);
  });

  test('text form round trips, flattens chains and drops loops', () => {
    const redirects = new PathRedirects();
    redirects.load([
      ['/b', '/c'],
      ['/a', '/b'],
      ['/x', '/y'],
      ['/y', '/x'],
      ['/s', '/s']
    ]);
    expect(redirects.entries()).toEqual([
      ['/a', '/c'],
      ['/b', '/c']
    ]);
    const again = new PathRedirects();
    again.load(PathRedirects.parse(redirects.stringify()));
    expect(again.entries()).toEqual(redirects.entries());
    expect(PathRedirects.parse(new PathRedirects().stringify())).toEqual([]);
    for (const bad of ['', '[]', '{"version":2,"redirects":{}}', '{"version":1,"redirects":{"/a":1}}']) {
      expect(() => PathRedirects.parse(bad)).toThrow();
    }
  });

  test('URLs are left alone', async () => {
    const vfs = await project([]);
    expect(vfs.resolvePath('https://x.org/a b.png')).toBe('https://x.org/a b.png');
    expect(vfs.resolvePath('data:text/plain,hi')).toBe('data:text/plain,hi');
  });
});
