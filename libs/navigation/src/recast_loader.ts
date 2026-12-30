import { createRecastModule, init } from './recast_bundle';

/**
 * Fetches and compiles the Recast WebAssembly module.
 *
 * @internal
 */
export async function fetchRecastModule(url: string): Promise<WebAssembly.Module> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to load the navigation module from ${url}: ${response.status}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  // A missing file often comes back as an HTML page from a single-page-app
  // fallback route, which would otherwise fail with an opaque compile error.
  if (bytes.length < 4 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    throw new Error(`${url} is not a WebAssembly module; check where the navigation module is served from`);
  }
  return WebAssembly.compile(bytes);
}

/**
 * Makes the functions of {@link ./recast_bundle} usable on this thread.
 *
 * @internal
 */
export async function instantiateRecast(module: WebAssembly.Module) {
  // The glue never settles when its hook fails, so the failure is passed on here
  let fail: (err: unknown) => void;
  const failed = new Promise<never>((_, reject) => (fail = reject));
  const create = () =>
    (createRecastModule as unknown as (options: object) => Promise<unknown>)({
      instantiateWasm(
        imports: WebAssembly.Imports,
        done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void
      ) {
        WebAssembly.instantiate(module, imports).then((instance) => done(instance, module), fail);
        return {};
      }
    });
  await Promise.race([failed, init(create as unknown as typeof createRecastModule)]);
}
