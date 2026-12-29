import type { Nullable } from '@zephyr3d/base';
import type { UIInsets } from './types';

const SIDES = ['top', 'right', 'bottom', 'left'] as const;

let probe: Nullable<HTMLElement> = null;

/**
 * Asks the browser how much of a canvas is not safe, in CSS pixels
 * @internal
 */
export function readSafeInsets(canvas: Nullable<HTMLCanvasElement> | undefined): UIInsets {
  const result: UIInsets = { left: 0, top: 0, right: 0, bottom: 0 };
  if (!canvas || typeof document === 'undefined' || !document.body) {
    return result;
  }
  if (!probe) {
    // Only styles can use the values, so an element has to tell what became of them
    probe = document.createElement('div');
    probe.style.cssText = `position:fixed;visibility:hidden;pointer-events:none;padding:${SIDES.map((side) => `env(safe-area-inset-${side},0px)`).join(' ')}`;
  }
  if (!probe.isConnected) {
    document.body.appendChild(probe);
  }
  const style = getComputedStyle(probe);
  const { left, top, right, bottom } = canvas.getBoundingClientRect();
  // The canvas may keep clear of the edges of the page itself
  const free = { left, top, right: window.innerWidth - right, bottom: window.innerHeight - bottom };
  for (const side of SIDES) {
    const inset = parseFloat(style.getPropertyValue(`padding-${side}`)) || 0;
    result[side] = Math.max(0, inset - Math.max(0, free[side]));
  }
  return result;
}

/**
 * Calls back when it may have changed. A phone that is turned upside down has its notch on the other side,
 * while the page keeps its size.
 * @internal
 */
export function watchSafeInsets(changed: () => void) {
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', changed);
    window.screen?.orientation?.addEventListener?.('change', changed);
  }
}
