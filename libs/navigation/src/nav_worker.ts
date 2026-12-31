import { instantiateRecast } from './recast_loader';
import type { TileInput, TileOutput } from './tile_builder';
import { buildTile } from './tile_builder';

/** What a worker is told: first the module, then a tile at a time. @internal */
export type NavWorkerRequest =
  | { type: 'init'; module: WebAssembly.Module }
  | { type: 'tile'; input: TileInput };

/** What it answers to a tile. @internal */
export type NavWorkerResponse =
  | { type: 'tile'; output: TileOutput | null }
  | { type: 'error'; message: string };

// Type checked against the DOM library, in which `self` is a window
const scope = self as unknown as {
  onmessage: (e: MessageEvent<NavWorkerRequest>) => void;
  postMessage(message: NavWorkerResponse, transfer?: Transferable[]): void;
};

let ready: Promise<void> | null = null;

scope.onmessage = async (e) => {
  const request = e.data;
  if (request.type === 'init') {
    ready = instantiateRecast(request.module);
    // Reported with the first tile
    ready.catch(() => {});
    return;
  }
  try {
    await ready;
    const output = buildTile(request.input);
    scope.postMessage({ type: 'tile', output }, output ? [output.data.buffer] : []);
  } catch (err) {
    scope.postMessage({ type: 'error', message: err instanceof Error ? err.message : `${err}` });
  }
};
