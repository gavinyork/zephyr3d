import type { Texture2D } from '@zephyr3d/device';
import type { Nullable } from '@zephyr3d/base';
import { getDevice } from '../../app/api';

/** Edge of the blue-noise tile, in texels. */
export const BLUE_NOISE_SIZE = 64;

let blueNoiseData: Nullable<Uint8Array<ArrayBuffer>> = null;
let blueNoiseTexture: Nullable<Texture2D> = null;

/**
 * A tile of two-dimensional blue noise, {@link BLUE_NOISE_SIZE} texels square and
 * meant to repeat: two independent blue-noise masks in the red and green channels,
 * each holding every value of [0, 1) equally often, with its energy at high spatial
 * frequencies only.
 *
 * @remarks
 * Gives each pixel a random 2D number that differs from its neighbours' as much as
 * possible, so the error it leaves is fine-grained and an image or temporal filter
 * averages it away far faster than that of white noise. Two independent masks rather
 * than one shifted copy, whose two numbers would move together and put every pixel's
 * pair on one line.
 *
 * Generated with Ulichney's void-and-cluster method ("The void-and-cluster method for
 * dither array generation", SPIE 1993) on a torus, once, and uploaded once per device.
 *
 * @internal
 */
export function getBlueNoiseTexture(): Texture2D {
  if (!blueNoiseTexture || blueNoiseTexture.disposed) {
    if (!blueNoiseData) {
      const n = BLUE_NOISE_SIZE * BLUE_NOISE_SIZE;
      const red = voidAndCluster(BLUE_NOISE_SIZE, 0x9e3779b9);
      const green = voidAndCluster(BLUE_NOISE_SIZE, 0x85ebca6b);
      blueNoiseData = new Uint8Array(n * 4);
      for (let i = 0; i < n; i++) {
        blueNoiseData[i * 4] = Math.floor((red[i] * 256) / n);
        blueNoiseData[i * 4 + 1] = Math.floor((green[i] * 256) / n);
        blueNoiseData[i * 4 + 2] = 0;
        blueNoiseData[i * 4 + 3] = 255;
      }
    }
    blueNoiseTexture = getDevice().createTexture2D('rgba8unorm', BLUE_NOISE_SIZE, BLUE_NOISE_SIZE, {
      mipmapping: false
    })!;
    blueNoiseTexture.update(blueNoiseData, 0, 0, BLUE_NOISE_SIZE, BLUE_NOISE_SIZE);
    blueNoiseTexture.name = 'BlueNoise';
  }
  return blueNoiseTexture;
}

/**
 * Ranks the cells of a toroidal square so that the cells of every rank threshold are
 * spread as evenly as possible: the energy of a cell is the sum of a Gaussian over the
 * cells already set, a set cell of highest energy is the tightest cluster and an unset
 * cell of lowest energy the largest void.
 *
 * @param size - Edge of the square.
 * @param seed - Seed of the random initial pattern.
 * @returns The rank of each cell, row by row, each of 0 .. size^2 - 1 once.
 */
function voidAndCluster(size: number, seed: number): Uint16Array {
  const n = size * size;
  const sigma = 1.5;
  const radius = Math.ceil(3 * sigma);
  const kernelSize = 2 * radius + 1;
  const kernel = new Float32Array(kernelSize * kernelSize);
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      kernel[(dy + radius) * kernelSize + dx + radius] = Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma));
    }
  }
  const pattern = new Uint8Array(n);
  const energy = new Float32Array(n);
  const splat = (index: number, sign: number) => {
    const x = index % size;
    const y = (index / size) | 0;
    for (let dy = -radius; dy <= radius; dy++) {
      const row = ((y + dy + size) % size) * size;
      for (let dx = -radius; dx <= radius; dx++) {
        energy[row + ((x + dx + size) % size)] += sign * kernel[(dy + radius) * kernelSize + dx + radius];
      }
    }
  };
  const tightestCluster = () => {
    let best = -1;
    let bestEnergy = -Infinity;
    for (let i = 0; i < n; i++) {
      if (pattern[i] && energy[i] > bestEnergy) {
        bestEnergy = energy[i];
        best = i;
      }
    }
    return best;
  };
  const largestVoid = () => {
    let best = -1;
    let bestEnergy = Infinity;
    for (let i = 0; i < n; i++) {
      if (!pattern[i] && energy[i] < bestEnergy) {
        bestEnergy = energy[i];
        best = i;
      }
    }
    return best;
  };
  // Mulberry32, so the tile is the same on every run
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  // A random initial pattern of a tenth of the cells
  const initialCount = Math.floor(n / 10);
  let ones = 0;
  while (ones < initialCount) {
    const i = Math.floor(random() * n);
    if (!pattern[i]) {
      pattern[i] = 1;
      splat(i, 1);
      ones++;
    }
  }
  // Relaxed into an even one: the tightest cluster moved to the largest void until the
  // cell removed is the one that would be filled
  for (let iteration = 0; iteration < n; iteration++) {
    const cluster = tightestCluster();
    pattern[cluster] = 0;
    splat(cluster, -1);
    const hole = largestVoid();
    pattern[hole] = 1;
    splat(hole, 1);
    if (hole === cluster) {
      break;
    }
  }
  const prototype = pattern.slice();
  const prototypeEnergy = energy.slice();
  const rank = new Uint16Array(n);
  // Ranks below the prototype's count, removing its tightest clusters
  for (let r = ones - 1; r >= 0; r--) {
    const cluster = tightestCluster();
    pattern[cluster] = 0;
    splat(cluster, -1);
    rank[cluster] = r;
  }
  // Ranks from the prototype's count up, filling the largest voids
  pattern.set(prototype);
  energy.set(prototypeEnergy);
  for (let r = ones; r < n; r++) {
    const hole = largestVoid();
    pattern[hole] = 1;
    splat(hole, 1);
    rank[hole] = r;
  }
  return rank;
}
