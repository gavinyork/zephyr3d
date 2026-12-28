/**
 * Shape of a volume fade.
 *
 * - `linear`: the volume changes at a steady rate.
 * - `logarithmic`: the volume changes at a steady rate in decibels, which the ear hears as even;
 *   fades out sound natural, fades in start slowly.
 * - `scurve`: starts and ends gently, fastest in the middle.
 * - `sin`: along a quarter sine, changes fastest at the start. Music crossfading with it keeps the
 *   loudness steady (see {@link MusicPlayer}).
 *
 * @public
 */
export type FadeCurve = 'linear' | 'logarithmic' | 'scurve' | 'sin';

/**
 * Shapes fades are scheduled with: the curves, and `cos`, the fade out matching a `sin` fade in
 * at equal power, the two gains being the sine and the cosine of the same angle.
 * @internal
 */
export type FadeShape = FadeCurve | 'cos';

/** Volume of the floor of logarithmic fades, -80 dB */
const LOG_FADE_FLOOR = 1e-4;

function toDecibels(linear: number) {
  return 20 * Math.log10(Math.max(linear, LOG_FADE_FLOOR));
}

function toLinear(decibels: number) {
  return Math.pow(10, decibels / 20);
}

/**
 * Volume part way through a fade.
 *
 * @remarks
 * The fade advances an alpha at a steady rate from `from` to `to`, in decibels for logarithmic
 * fades, and maps it to a volume through the curve. Logarithmic fades bottom out at -80 dB and
 * land exactly on `to` at the end.
 *
 * @param curve - Shape of the fade
 * @param from - Volume at the start
 * @param to - Volume at the end
 * @param progress - Fraction of the fade done, clamped to [0, 1]
 * @returns The volume
 *
 * @internal
 */
export function fadeValue(curve: FadeShape, from: number, to: number, progress: number) {
  const p = Math.min(Math.max(progress, 0), 1);
  if (p >= 1) {
    return to;
  }
  switch (curve) {
    case 'logarithmic': {
      const a = toDecibels(from);
      const b = toDecibels(to);
      return toLinear(a + (b - a) * p);
    }
    case 'scurve':
      return Math.max(0, from + (to - from) * (0.5 * Math.sin(Math.PI * p - Math.PI * 0.5) + 0.5));
    case 'sin':
      return Math.max(0, from + (to - from) * Math.sin(Math.PI * 0.5 * p));
    case 'cos':
      return Math.max(0, from + (to - from) * (1 - Math.cos(Math.PI * 0.5 * p)));
    default:
      return from + (to - from) * p;
  }
}

/**
 * Samples a fade for `AudioParam.setValueCurveAtTime`, which interpolates linearly between them.
 *
 * @param curve - Shape of the fade
 * @param from - Volume at the start
 * @param to - Volume at the end
 * @param duration - Length of the fade in seconds, which decides how many samples it takes
 * @returns The samples, first `from` and last `to`
 *
 * @internal
 */
export function sampleFade(curve: FadeShape, from: number, to: number, duration: number) {
  const count = Math.min(Math.max(Math.ceil(duration * 240), 2), 1024);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    samples[i] = fadeValue(curve, from, to, i / (count - 1));
  }
  return samples;
}

/**
 * The value an `AudioParam` is fading along, kept on the main thread.
 *
 * @remarks
 * The fade itself runs on the audio thread. This model tells where it is at any time, so that a
 * new fade can start from there: reading `AudioParam.value` during automation is not reliable
 * across browsers, and `cancelAndHoldAtTime` is missing from some.
 *
 * @internal
 */
export class FadeTrack {
  private _from: number;
  private _to: number;
  private _start: number;
  private _duration: number;
  private _curve: FadeShape;
  constructor(value: number) {
    this._from = value;
    this._to = value;
    this._start = 0;
    this._duration = 0;
    this._curve = 'linear';
  }
  /** Value the track ends at */
  get target() {
    return this._to;
  }
  /** Time the current fade ends at, in the clock it was scheduled with */
  get endTime() {
    return this._start + this._duration;
  }
  /**
   * Value at a time
   * @param time - Time in the clock the fades were scheduled with
   */
  valueAt(time: number) {
    if (this._duration <= 0 || time >= this._start + this._duration) {
      return this._to;
    }
    if (time <= this._start) {
      return this._from;
    }
    return fadeValue(this._curve, this._from, this._to, (time - this._start) / this._duration);
  }
  /** Whether a fade is in progress at a time */
  isFading(time: number) {
    return this._duration > 0 && time < this._start + this._duration;
  }
  /**
   * Starts a fade from where the track is now, or jumps there when the duration is 0
   *
   * @param param - The parameter to schedule on, or null to only update the model
   * @param now - Current time of the parameter's context
   * @param target - Value to reach
   * @param duration - Seconds to reach it in
   * @param curve - Shape of the fade
   */
  fadeTo(param: AudioParam | null, now: number, target: number, duration: number, curve: FadeShape) {
    const current = this.valueAt(now);
    this._from = current;
    this._to = target;
    this._start = now;
    this._duration = Math.max(0, duration);
    this._curve = curve;
    if (!param) {
      return;
    }
    // Also cancels a fade under way, restoring the value from before it for an instant, which
    // the value set at the same time overrides
    param.cancelScheduledValues(now);
    if (this._duration <= 0 || current === target) {
      param.setValueAtTime(target, now);
    } else if (curve === 'linear') {
      param.setValueAtTime(current, now);
      param.linearRampToValueAtTime(target, now + this._duration);
    } else {
      // A value curve may start at the time of another event, but not overlap one
      param.setValueCurveAtTime(sampleFade(curve, current, target, this._duration), now, this._duration);
    }
  }
  /**
   * Puts the track and the parameter at a value at once
   * @param param - The parameter, or null to only update the model
   * @param now - Current time of the parameter's context
   * @param value - The value
   */
  set(param: AudioParam | null, now: number, value: number) {
    this.fadeTo(param, now, value, 0, 'linear');
  }
}
