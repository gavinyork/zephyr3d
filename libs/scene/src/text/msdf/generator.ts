import type { GlyphData } from '../font';
import type { GlyphFieldJob, MSDFJob } from './kernel';
import { createGlyphFieldKernel, EDGE_STRIDE } from './kernel';
import { buildMSDFShape } from './shape';
import type { ColoredEdge, MSDFBitmap, MSDFOptions } from './types';

const DEFAULT_PADDING = 1;

let kernel: ReturnType<typeof createGlyphFieldKernel> | null = null;

/** Computes a glyph's distance field on the calling thread @internal */
export function runGlyphFieldJob(job: GlyphFieldJob) {
  kernel ??= createGlyphFieldKernel();
  return kernel(job);
}

/**
 * Finds where the outline of a glyph goes in its bitmap.
 * @internal
 */
export function placeMSDF(glyph: GlyphData, options: MSDFOptions) {
  const width = Math.max(1, options.width | 0);
  const height = Math.max(1, options.height | 0);
  const padding = options.padding ?? DEFAULT_PADDING;
  const boundsWidth = Math.max(1, glyph.xMax - glyph.xMin);
  const boundsHeight = Math.max(1, glyph.yMax - glyph.yMin);
  const drawableWidth = Math.max(1, width - padding * 2);
  const drawableHeight = Math.max(1, height - padding * 2);
  const scale = Math.min(drawableWidth / boundsWidth, drawableHeight / boundsHeight);
  return {
    width,
    height,
    /** Texels per font unit */
    scale,
    translateX: padding + (drawableWidth - boundsWidth * scale) * 0.5 - glyph.xMin * scale,
    translateY: padding + (drawableHeight - boundsHeight * scale) * 0.5 + glyph.yMax * scale
  };
}

/** @internal */
export function createMSDFJob(glyph: GlyphData, options: MSDFOptions): MSDFJob {
  return {
    type: 'msdf',
    ...placeMSDF(glyph, options),
    range: options.range,
    edges: packEdges(buildMSDFShape(glyph.contours).contours)
  };
}

/**
 * Generate a runtime RGB(A) distance field bitmap from a parsed glyph.
 *
 * Distances are encoded in output texel units, which matches the shader-side
 * `distanceRange` logic and keeps the field scale-invariant across font sizes.
 *
 * @public
 */
export function generateMSDF(glyph: GlyphData, options: MSDFOptions): MSDFBitmap {
  const job = createMSDFJob(glyph, options);
  return {
    width: job.width,
    height: job.height,
    pixels: runGlyphFieldJob(job),
    scale: job.scale,
    translateX: job.translateX,
    translateY: job.translateY
  };
}

function packEdges(contours: ColoredEdge[][]) {
  const edges = new Float64Array(contours.reduce((n, contour) => n + contour.length, 0) * EDGE_STRIDE);
  let offset = 0;
  contours.forEach((contour, index) => {
    for (const edge of contour) {
      edges[offset] = edge.kind === 'quadratic' ? 1 : 0;
      edges[offset + 1] = edge.color;
      edges[offset + 2] = index;
      edges[offset + 3] = edge.p0.x;
      edges[offset + 4] = edge.p0.y;
      edges[offset + 5] = edge.p1.x;
      edges[offset + 6] = edge.p1.y;
      if (edge.kind === 'quadratic') {
        edges[offset + 7] = edge.p2.x;
        edges[offset + 8] = edge.p2.y;
      }
      offset += EDGE_STRIDE;
    }
  });
  return edges;
}
