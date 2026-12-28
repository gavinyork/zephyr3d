import { FadeTrack, fadeValue, sampleFade } from '../../../libs/scene/src/audio/fader';
import type { PlaybackPosition } from '../../../libs/scene/src/audio/timing';
import {
  advancePlayback,
  collectPassedMarkers,
  resolvePlaybackSpan,
  wrapStartPosition
} from '../../../libs/scene/src/audio/timing';
import type { SoundMarker } from '../../../libs/scene/src/audio/types';

class RecordingParam {
  calls: [string, ...unknown[]][] = [];
  cancelScheduledValues(t: number) {
    this.calls.push(['cancel', t]);
  }
  setValueAtTime(v: number, t: number) {
    this.calls.push(['set', v, t]);
  }
  linearRampToValueAtTime(v: number, t: number) {
    this.calls.push(['ramp', v, t]);
  }
  setValueCurveAtTime(values: Float32Array, t: number, d: number) {
    this.calls.push(['curve', values, t, d]);
  }
}

describe('fade curves', () => {
  test('all curves start at from and land exactly on to', () => {
    for (const curve of ['linear', 'logarithmic', 'scurve', 'sin'] as const) {
      expect(fadeValue(curve, 0.3, 0.8, 0)).toBeCloseTo(0.3, 6);
      expect(fadeValue(curve, 0.3, 0.8, 1)).toBe(0.8);
      expect(fadeValue(curve, 1, 0, 1)).toBe(0);
    }
  });
  test('scurve is half way at the middle, sin is equal power', () => {
    expect(fadeValue('scurve', 0, 1, 0.5)).toBeCloseTo(0.5, 6);
    expect(fadeValue('scurve', 0, 1, 0.25)).toBeLessThan(0.25);
    expect(fadeValue('sin', 0, 1, 0.5)).toBeCloseTo(Math.SQRT1_2, 6);
  });
  test('logarithmic fades are linear in decibels and floor at -80 dB', () => {
    // 0 dB to -40 dB: half way is -20 dB
    expect(fadeValue('logarithmic', 1, 0.01, 0.5)).toBeCloseTo(0.1, 6);
    // Fading out to silence goes down to -80 dB, then lands on 0
    expect(fadeValue('logarithmic', 1, 0, 0.5)).toBeCloseTo(0.01, 6);
    expect(fadeValue('logarithmic', 1, 0, 0.999)).toBeGreaterThan(0);
  });
  test('progress is clamped', () => {
    expect(fadeValue('linear', 0, 1, -1)).toBe(0);
    expect(fadeValue('linear', 0, 1, 2)).toBe(1);
  });
  test('samples span the fade, 240 a second within limits', () => {
    const s = sampleFade('scurve', 0, 1, 1);
    expect(s.length).toBe(240);
    expect(s[0]).toBe(0);
    expect(s[s.length - 1]).toBe(1);
    expect(sampleFade('sin', 0, 1, 0).length).toBe(2);
    expect(sampleFade('sin', 0, 1, 100).length).toBe(1024);
  });
});

describe('fade track', () => {
  test('a new fade starts from where the current one is', () => {
    const track = new FadeTrack(0);
    const param = new RecordingParam();
    track.fadeTo(param as unknown as AudioParam, 10, 1, 2, 'linear');
    expect(param.calls).toEqual([
      ['cancel', 10],
      ['set', 0, 10],
      ['ramp', 1, 12]
    ]);
    expect(track.valueAt(11)).toBeCloseTo(0.5, 6);
    expect(track.isFading(11)).toBe(true);
    param.calls = [];
    track.fadeTo(param as unknown as AudioParam, 11, 0, 1, 'scurve');
    expect(param.calls[0]).toEqual(['cancel', 11]);
    const [kind, values, t, d] = param.calls[1];
    expect(kind).toBe('curve');
    expect((values as Float32Array)[0]).toBeCloseTo(0.5, 6);
    expect(t).toBe(11);
    expect(d).toBe(1);
    expect(track.valueAt(12)).toBe(0);
    expect(track.isFading(12)).toBe(false);
  });
  test('zero duration and unchanged values set at once', () => {
    const track = new FadeTrack(1);
    const param = new RecordingParam();
    track.fadeTo(param as unknown as AudioParam, 5, 1, 3, 'sin');
    expect(param.calls).toEqual([
      ['cancel', 5],
      ['set', 1, 5]
    ]);
    param.calls = [];
    track.set(param as unknown as AudioParam, 6, 0.25);
    expect(param.calls).toEqual([
      ['cancel', 6],
      ['set', 0.25, 6]
    ]);
    expect(track.target).toBe(0.25);
  });
});

describe('playback timing', () => {
  test('the played part and the repeated section stay within the clip', () => {
    expect(resolvePlaybackSpan(10, 2, 3, true, 1, 2)).toEqual({
      offset: 2,
      span: { duration: 3, loop: true, loopStart: 1, loopEnd: 2 }
    });
    expect(resolvePlaybackSpan(10, 8, 5)).toEqual({
      offset: 8,
      span: { duration: 2, loop: false, loopStart: 0, loopEnd: 2 }
    });
    expect(resolvePlaybackSpan(10, -1, undefined, true, 4, 3).span).toEqual({
      duration: 10,
      loop: true,
      loopStart: 0,
      loopEnd: 10
    });
    expect(resolvePlaybackSpan(10, 10, undefined, true).span.loop).toBe(false);
  });
  test('playback goes round the repeated section after an intro', () => {
    const { span } = resolvePlaybackSpan(10, 0, 6, true, 2, 5);
    expect(advancePlayback(span, 0, 4)).toEqual({ loops: 0, time: 4 });
    expect(advancePlayback(span, 0, 5)).toEqual({ loops: 1, time: 2 });
    expect(advancePlayback(span, 0, 12)).toEqual({ loops: 3, time: 3 });
    expect(advancePlayback(span, 4, 2)).toEqual({ loops: 1, time: 3 });
    const once = resolvePlaybackSpan(10, 0, 6).span;
    expect(advancePlayback(once, 1, 20)).toEqual({ loops: 0, time: 6 });
  });
  test('start positions past the repeated section wrap into it', () => {
    const { span } = resolvePlaybackSpan(10, 0, 6, true, 2, 5);
    expect(wrapStartPosition(span, 1)).toBe(1);
    expect(wrapStartPosition(span, 5.5)).toBe(2.5);
    expect(wrapStartPosition(resolvePlaybackSpan(10).span, 20)).toBe(10);
  });
  test('markers are reported once each time playback passes them', () => {
    const { span } = resolvePlaybackSpan(10, 0, 6, true, 2, 5);
    const markers: SoundMarker[] = [
      { name: 'intro', time: 1 },
      { name: 'a', time: 2 },
      { name: 'b', time: 4 },
      { name: 'end', time: 5 }
    ];
    const passed = (prev: PlaybackPosition, next: PlaybackPosition) => {
      const out: SoundMarker[] = [];
      collectPassedMarkers(span, markers, prev, next, out);
      return out.map((m) => m.name);
    };
    expect(passed({ loops: 0, time: -1e-7 }, { loops: 0, time: 2 })).toEqual(['intro', 'a']);
    expect(passed({ loops: 0, time: 2 }, { loops: 0, time: 3 })).toEqual([]);
    // The end of the repeated section is never reached, playback is back at its start there
    expect(passed({ loops: 0, time: 3 }, { loops: 1, time: 2 })).toEqual(['b', 'a']);
    expect(passed({ loops: 1, time: 3 }, { loops: 4, time: 3 })).toEqual(['b', 'a', 'b', 'a']);
  });
});
