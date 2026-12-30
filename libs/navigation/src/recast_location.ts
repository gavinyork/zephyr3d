/**
 * URLs of what is loaded only when needed, beside this module in `dist`.
 *
 * @remarks
 * Kept in their own module because `import.meta` does not compile in the CommonJS test build, which
 * stubs this file out.
 *
 * @internal
 */
export const RECAST_WASM_URL = new URL(
  /* @vite-ignore */ './recast/recast-navigation.wasm.wasm',
  import.meta.url
).href;

/** The script of the workers that build nav meshes. @internal */
export const NAV_WORKER_URL = new URL(/* @vite-ignore */ './recast/nav_worker.js', import.meta.url).href;
