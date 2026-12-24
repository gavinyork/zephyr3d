/**
 * texture_generate: writes a PNG texture computed by a script once per pixel, in a worker
 */
import { getEngine } from '@zephyr3d/scene';
import { PathUtils } from '@zephyr3d/base';
import { ProjectService } from '../core/services/project';
import type { TextureFieldMessage, TextureFieldResult } from '../workers/texture_field';

const MAX_TEXTURE_SIZE = 4096;
const PREVIEW_SIZE = 256;

function runTextureWorker(message: TextureFieldMessage, timeoutMs: number): Promise<TextureFieldResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../workers/texture_field.ts', import.meta.url), { type: 'module' });
    const timer = window.setTimeout(() => {
      worker.terminate();
      reject(new Error(`Texture generation timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const finish = () => {
      window.clearTimeout(timer);
      worker.terminate();
    };
    worker.onmessage = (event: MessageEvent<any>) => {
      const msg = event.data;
      if (msg?.type === 'success') {
        finish();
        resolve(msg);
      } else if (msg?.type === 'error') {
        finish();
        reject(new Error(String(msg.error)));
      }
    };
    worker.onerror = (event) => {
      finish();
      reject(new Error(event.message || 'Texture generation worker failed'));
    };
    worker.postMessage(message);
  });
}

function toBase64(data: ArrayBuffer) {
  const bytes = new Uint8Array(data);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

export async function generateTexture(params: any) {
  if (!(await ProjectService.getCurrentProjectInfo())) {
    return { err: 'No project is currently opened; create or open a project first' };
  }
  const vfs = ProjectService.VFS;
  const path = typeof params?.path === 'string' ? vfs.normalizePath(params.path.trim()) : '';
  if (!path.startsWith('/assets/') || !path.toLowerCase().endsWith('.png')) {
    return { err: '`path` must be a .png file under /assets, e.g. /assets/textures/rock.png' };
  }
  if (path.startsWith('/assets/@builtins/')) {
    return { err: 'Built-in assets cannot be written' };
  }
  const source = typeof params?.source === 'string' ? params.source : '';
  if (!source.trim()) {
    return { err: '`source` must define function pixel(p, api, input)' };
  }
  const entry = typeof params?.entry === 'string' && params.entry.trim() ? params.entry.trim() : 'pixel';
  const size = (value: unknown, name: string) => {
    const n = value === undefined ? 512 : Number(value);
    return Number.isInteger(n) && n >= 1 && n <= MAX_TEXTURE_SIZE
      ? n
      : `\`${name}\` must be a whole number from 1 to ${MAX_TEXTURE_SIZE}`;
  };
  const width = size(params?.width, 'width');
  const height = size(params?.height, 'height');
  if (typeof width === 'string' || typeof height === 'string') {
    return { err: typeof width === 'string' ? width : height };
  }
  const output = params?.output ?? 'color';
  if (output !== 'color' && output !== 'normal') {
    return { err: '`output` must be color or normal' };
  }
  const normalDepth = params?.normal_depth === undefined ? 0.02 : Number(params.normal_depth);
  if (!Number.isFinite(normalDepth) || normalDepth <= 0) {
    return { err: '`normal_depth` must be a positive number' };
  }
  const existed = await vfs.exists(path);
  if (existed && params?.overwrite !== true) {
    return { err: `${path} exists; pass overwrite: true to replace it` };
  }
  const timeoutMs = Math.max(1000, Math.min(600000, Number(params?.timeout_ms) || 120000));
  let result: TextureFieldResult;
  try {
    result = await runTextureWorker(
      {
        type: 'texture',
        source,
        entry,
        input: params?.input ?? null,
        width,
        height,
        output,
        normalDepth,
        tileable: params?.tileable === true,
        previewSize: params?.preview === false ? 0 : PREVIEW_SIZE,
        deadlineAt: Date.now() + timeoutMs
      },
      timeoutMs + 1000
    );
  } catch (err) {
    return { err: `Texture generation failed: ${err instanceof Error ? err.message : err}` };
  }
  const dir = PathUtils.dirname(path);
  if (!(await vfs.exists(dir))) {
    await vfs.makeDirectory(dir, true);
  }
  await vfs.writeFile(path, result.png, { encoding: 'binary', create: true });
  // Loads of the path from now on read the new pixels
  getEngine().resourceManager.assetManager.invalidateAsset(path);
  return {
    path,
    width,
    height,
    output,
    bytes: result.png.byteLength,
    replaced: existed,
    value_range: result.min.map((min, i) => [round3(min), round3(result.max[i])]),
    ...(result.preview
      ? {
          preview_size: [result.previewWidth, result.previewHeight],
          data_url: `data:image/png;base64,${toBase64(result.preview)}`
        }
      : {}),
    err: null
  };
}
