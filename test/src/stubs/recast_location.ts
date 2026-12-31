// Jest runs the engine sources as CommonJS, where `import.meta` does not exist.
// Stands in for libs/navigation/src/recast_location.ts; tests give initNavigation() the module instead.
export const RECAST_WASM_URL = 'http://localhost/recast/recast-navigation.wasm.wasm';
export const NAV_WORKER_URL = 'http://localhost/recast/nav_worker.js';
