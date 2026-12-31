import type { SoundMarker } from './types';

/**
 * Where playback is within the played part of a clip: how many times it went back to the start
 * of the repeated section, and the position.
 * @internal
 */
export interface PlaybackPosition {
  loops: number;
  time: number;
}

/**
 * The part of a clip a sound plays, in seconds from the start of that part, and how it repeats.
 * @internal
 */
export interface PlaybackSpan {
  /** Length of the played part */
  duration: number;
  /** Whether the repeated section repeats */
  loop: boolean;
  /** Start of the repeated section */
  loopStart: number;
  /** End of the repeated section, greater than its start */
  loopEnd: number;
}

/**
 * Resolves the part of a clip to play and its repeated section from play options, keeping all
 * of them within the clip.
 *
 * @param clipDuration - Length of the clip
 * @param offset - Start of the part
 * @param duration - Length of the part, or undefined for up to the end
 * @param loop - Whether it repeats
 * @param loopStart - Start of the repeated section from the start of the part
 * @param loopEnd - End of the repeated section from the start of the part, or undefined for the
 *   end of the part
 * @returns The start of the part in the clip and the span
 *
 * @internal
 */
export function resolvePlaybackSpan(
  clipDuration: number,
  offset = 0,
  duration?: number,
  loop = false,
  loopStart = 0,
  loopEnd?: number
): { offset: number; span: PlaybackSpan } {
  const start = Math.min(Math.max(offset || 0, 0), clipDuration);
  const length = Math.min(Math.max(duration ?? clipDuration - start, 0), clipDuration - start);
  let ls = Math.min(Math.max(loopStart || 0, 0), length);
  let le = Math.min(Math.max(loopEnd ?? length, 0), length);
  if (le <= ls) {
    ls = 0;
    le = length;
  }
  return { offset: start, span: { duration: length, loop: loop && length > 0, loopStart: ls, loopEnd: le } };
}

/**
 * Where playback is after playing a stretch.
 *
 * @param span - The played part
 * @param from - Position the stretch starts at, within the part
 * @param played - Seconds of the clip played since, speed included
 * @returns Times it went back to the start of the repeated section, and the position
 *
 * @internal
 */
export function advancePlayback(span: PlaybackSpan, from: number, played: number): PlaybackPosition {
  const raw = from + Math.max(played, 0);
  if (!span.loop || raw < span.loopEnd) {
    return { loops: 0, time: Math.min(raw, span.duration) };
  }
  const length = span.loopEnd - span.loopStart;
  const over = raw - span.loopEnd;
  const loops = Math.floor(over / length) + 1;
  return { loops, time: span.loopStart + (over - (loops - 1) * length) };
}

/**
 * Wraps a start position into the played part, the way playback would reach it.
 * @internal
 */
export function wrapStartPosition(span: PlaybackSpan, time: number) {
  const t = Math.max(time || 0, 0);
  if (span.loop && t >= span.loopEnd) {
    return advancePlayback(span, 0, t).time;
  }
  return Math.min(t, span.duration);
}

/**
 * Markers playback passed between two positions, in the order it passed them.
 *
 * @remarks
 * A marker counts as passed when playback goes beyond it or reaches it: the range is open at
 * `prev` and closed at `next`. Within the repeated section, markers at its end are never reached,
 * for playback goes back to its start there. When playback went round the repeated section
 * several times since `prev`, the markers of the rounds in between are reported once.
 *
 * @param span - The played part
 * @param markers - Markers sorted by time
 * @param prev - Position before
 * @param next - Position after
 * @param out - Receives the markers passed
 *
 * @internal
 */
export function collectPassedMarkers(
  span: PlaybackSpan,
  markers: readonly SoundMarker[],
  prev: PlaybackPosition,
  next: PlaybackPosition,
  out: SoundMarker[]
) {
  if (markers.length === 0) {
    return;
  }
  if (next.loops === prev.loops) {
    for (const m of markers) {
      if (m.time > prev.time && m.time <= next.time) {
        out.push(m);
      }
    }
    return;
  }
  for (const m of markers) {
    if (m.time > prev.time && m.time < span.loopEnd) {
      out.push(m);
    }
  }
  if (next.loops - prev.loops > 1) {
    for (const m of markers) {
      if (m.time >= span.loopStart && m.time < span.loopEnd) {
        out.push(m);
      }
    }
  }
  for (const m of markers) {
    if (m.time >= span.loopStart && m.time <= next.time) {
      out.push(m);
    }
  }
}
