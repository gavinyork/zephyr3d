// Minifies the JavaScript of a build (Build Project with "Minify JavaScript") with terser, off
// the main thread: the engine modules alone are several megabytes.
import { minify } from 'terser';

export interface JSMinifyRequest {
  id: number;
  code: string;
}

export interface JSMinifyResponse {
  type: 'result' | 'error';
  id: number;
  code?: string;
  message?: string;
}

self.onmessage = async (e: MessageEvent<JSMinifyRequest>) => {
  const { id, code } = e.data;
  try {
    const result = await minify(code, {
      // Only ES modules are minified (see isMinifiableScript), whose top level is their own
      module: true,
      ecma: 2020,
      compress: true,
      mangle: true,
      // Class names stay: they show in error messages and may be looked up by name
      keep_classnames: true,
      // Licence comments (/*! ... */, @license, @preserve) stay; the rest, source maps included, go
      format: { comments: 'some' }
    });
    self.postMessage({ type: 'result', id, code: result.code ?? '' } satisfies JSMinifyResponse);
  } catch (err) {
    self.postMessage({
      type: 'error',
      id,
      message: err instanceof Error ? err.message : String(err)
    } satisfies JSMinifyResponse);
  }
};
