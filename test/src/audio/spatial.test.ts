import { Matrix4x4, Vector3 } from '@zephyr3d/base';
import type { SceneNode } from '../../../libs/scene/src';
import {
  MAX_WORLD_DISTANCE,
  airAbsorptionFrequency,
  attenuationEval,
  evaluateAttenuation,
  evaluateDirectivity,
  maxAudibleDistance,
  nonSpatializedAmount,
  resolveAttenuation,
  resolveDirectivity
} from '../../../libs/scene/src/audio/attenuation';
import type { AttenuationSettings } from '../../../libs/scene/src/audio/attenuation';
import type { ConcurrencyEntry } from '../../../libs/scene/src/audio/concurrency';
import { decideConcurrency, resolveConcurrency } from '../../../libs/scene/src/audio/concurrency';
import { AudioListener } from '../../../libs/scene/src/audio/listener';
import type { SoundHandle } from '../../../libs/scene/src/audio/sound';
import { parseSoundBank } from '../../../libs/scene/src/audio/sound_bank';
import { createPose, dopplerPitchScale, interpTo } from '../../../libs/scene/src/audio/spatial';
import { resolveSpatialSettings } from '../../../libs/scene/src/audio/spatial_voice';
import type { FakeGain } from './fake_webaudio';
import {
  FakeContext,
  FakeFilter,
  FakePanner,
  FakeSource,
  clip,
  install,
  lastSource,
  record,
  settle,
  setup,
  uninstall,
  waitFor
} from './fake_webaudio';

afterEach(() => {
  uninstall();
  jest.restoreAllMocks();
});

const ORIGIN = new Vector3(0, 0, 0);
const AHEAD = new Vector3(0, 0, -1);

function at(model: AttenuationSettings['model'], distance: number, extra?: AttenuationSettings) {
  const s = resolveAttenuation({ model, falloffDistance: 10, ...extra });
  return attenuationEval(s, distance, s.falloffDistance);
}

function poseAt(x: number, y: number, z: number) {
  const pose = createPose();
  pose.position.setXYZ(x, y, z);
  return pose;
}

type FakeScene = { metersPerUnit: number; env?: { sky?: { cameraCutCount: number } } };

/** A node with only what the audio code reads */
function fakeNode(scene: FakeScene | null, x = 0, y = 0, z = 0) {
  return {
    worldMatrix: Matrix4x4.translation(new Vector3(x, y, z)),
    scene,
    disposed: false,
    attached: true
  } as unknown as SceneNode & { worldMatrix: Matrix4x4; disposed: boolean; attached: boolean };
}

function expectVec(v: ArrayLike<number>, x: number, y: number, z: number) {
  expect(v[0]).toBeCloseTo(x, 5);
  expect(v[1]).toBeCloseTo(y, 5);
  expect(v[2]).toBeCloseTo(z, 5);
}

describe('attenuation', () => {
  test('distance models', () => {
    expect(at('linear', 0)).toBe(1);
    expect(at('linear', 5)).toBeCloseTo(0.5);
    expect(at('linear', 12)).toBe(0);
    expect(at('logarithmic', 5)).toBeCloseTo(-0.5 * Math.log(0.5));
    expect(at('logarithmic', 0)).toBe(1);
    expect(at('inverse', 5)).toBeCloseTo(0.04);
    expect(at('inverse', 0.1)).toBe(1);
    expect(at('logReverse', 5)).toBeCloseTo(1 + 0.5 * Math.log(0.5));
    expect(at('logReverse', 11)).toBe(0);
    // Decibels fall evenly with distance
    expect(at('naturalSound', 5)).toBeCloseTo(Math.pow(10, -30 / 20));
    expect(at('naturalSound', 20)).toBeCloseTo(Math.pow(10, -120 / 20));
    expect(at('naturalSound', 20, { naturalSoundFalloff: 'hold' })).toBeCloseTo(Math.pow(10, -60 / 20));
    expect(at('naturalSound', 10, { naturalSoundFalloff: 'silent' })).toBe(0);
    const curve: [number, number][] = [
      [0, 1],
      [0.5, 0.2],
      [1, 0]
    ];
    expect(at('custom', 2.5, { curve })).toBeCloseTo(0.6);
    expect(at('custom', 7.5, { curve })).toBeCloseTo(0.1);
    expect(at('custom', 20, { curve })).toBe(0);
  });
  test('shapes measure from their edge', () => {
    const sphere = resolveAttenuation({ radius: 4, falloffDistance: 36 });
    expect(evaluateAttenuation(sphere, poseAt(0, 0, 0), new Vector3(3, 0, 0))).toBe(1);
    expect(evaluateAttenuation(sphere, poseAt(0, 0, 0), new Vector3(22, 0, 0))).toBeCloseTo(0.5);
    const box = resolveAttenuation({ shape: 'box', boxExtents: [10, 2, 2], falloffDistance: 36 });
    expect(evaluateAttenuation(box, poseAt(0, 0, 0), new Vector3(9, 0, 0))).toBe(1);
    expect(evaluateAttenuation(box, poseAt(0, 0, 0), new Vector3(19, 0, 0))).toBeCloseTo(0.75);
    expect(evaluateAttenuation(box, poseAt(0, 0, 0), new Vector3(0, 11, 0))).toBeCloseTo(0.75);
    expect(evaluateAttenuation(box, poseAt(0, 0, 0), new Vector3(0, 40, 0))).toBe(0);
    // A capsule along the up axis
    const capsule = resolveAttenuation({
      shape: 'capsule',
      capsuleHalfHeight: 8,
      capsuleRadius: 1,
      falloffDistance: 36
    });
    expect(evaluateAttenuation(capsule, poseAt(0, 0, 0), new Vector3(1, 5, 0))).toBe(1);
    const d = Math.hypot(3, 2) - 1;
    expect(evaluateAttenuation(capsule, poseAt(0, 0, 0), new Vector3(0, 10, 2))).toBeCloseTo(1 - d / 36);
    // A cone in front, -Z
    const cone = resolveAttenuation({
      shape: 'cone',
      radius: 4,
      coneAngle: 30,
      coneFalloffAngle: 30,
      falloffDistance: 36
    });
    expect(evaluateAttenuation(cone, poseAt(0, 0, 0), new Vector3(0, 0, -10))).toBeCloseTo(1 - 6 / 36);
    expect(evaluateAttenuation(cone, poseAt(0, 0, 0), new Vector3(0, 0, 10))).toBe(0);
    const side = new Vector3(Math.sin(Math.PI / 4) * 10, 0, -Math.cos(Math.PI / 4) * 10);
    expect(evaluateAttenuation(cone, poseAt(0, 0, 0), side)).toBeCloseTo((1 - 6 / 36) * 0.5);
    // Its sphere is heard behind it
    const withSphere = resolveAttenuation({
      shape: 'cone',
      radius: 4,
      coneSphereRadius: 2,
      coneSphereFalloff: 10,
      falloffDistance: 36
    });
    expect(evaluateAttenuation(withSphere, poseAt(0, 0, 0), new Vector3(0, 0, 7))).toBeCloseTo(0.5);
  });
  test('turned off, full volume anywhere', () => {
    const s = resolveAttenuation({ enabled: false });
    expect(evaluateAttenuation(s, poseAt(0, 0, 0), new Vector3(1000, 0, 0))).toBe(1);
  });
  test('the distance a sound can be heard from', () => {
    expect(maxAudibleDistance(resolveAttenuation({}))).toBe(40);
    expect(maxAudibleDistance(resolveAttenuation({ shape: 'box', boxExtents: [2, 6, 1] }))).toBeCloseTo(
      42 * Math.SQRT2
    );
    expect(maxAudibleDistance(resolveAttenuation({ model: 'naturalSound', dbAtMax: -30 }))).toBeCloseTo(76);
    expect(
      maxAudibleDistance(resolveAttenuation({ model: 'naturalSound', naturalSoundFalloff: 'hold' }))
    ).toBe(MAX_WORLD_DISTANCE);
    expect(maxAudibleDistance(resolveAttenuation({ model: 'custom' }))).toBe(MAX_WORLD_DISTANCE);
    expect(
      maxAudibleDistance(
        resolveAttenuation({
          model: 'custom',
          curve: [
            [0, 1],
            [0.5, 0]
          ]
        })
      )
    ).toBeCloseTo(22);
    expect(
      maxAudibleDistance(
        resolveAttenuation({
          model: 'custom',
          curve: [
            [0, 1],
            [0.5, 0.3]
          ]
        })
      )
    ).toBe(MAX_WORLD_DISTANCE);
  });
  test('air absorption', () => {
    const s = resolveAttenuation({ airAbsorption: true, airAbsorptionFrequencyMax: 2000 });
    expect(airAbsorptionFrequency(s, 10)).toBe(20000);
    expect(airAbsorptionFrequency(s, 45)).toBeCloseTo(11000);
    expect(airAbsorptionFrequency(s, 100)).toBe(2000);
    const log = resolveAttenuation({
      airAbsorption: true,
      airAbsorptionFrequencyMax: 2000,
      airAbsorptionLogScale: true
    });
    expect(airAbsorptionFrequency(log, 45)).toBeCloseTo(Math.sqrt(20000 * 2000));
    const step = resolveAttenuation({
      airAbsorptionFrequencyMax: 2000,
      airAbsorptionDistanceMin: 20,
      airAbsorptionDistanceMax: 20
    });
    expect(airAbsorptionFrequency(step, 19)).toBe(20000);
    expect(airAbsorptionFrequency(step, 21)).toBe(2000);
  });
  test('sounds lose their direction up close', () => {
    expect(nonSpatializedAmount(0, 0, 1)).toBe(0);
    expect(nonSpatializedAmount(10, 0, 0)).toBe(1);
    expect(nonSpatializedAmount(10, 0, 5)).toBeCloseTo(0.75);
    expect(nonSpatializedAmount(10, 0, 12)).toBe(0);
    expect(nonSpatializedAmount(10, 4, 7)).toBeCloseTo(0.5);
    expect(nonSpatializedAmount(10, 4, 3)).toBe(1);
  });
  test('directivity', () => {
    const d = resolveDirectivity({ innerAngle: 90, outerAngle: 180, outerVolume: 0.2, outerLowpass: 2000 });
    const out = { gain: 0, frequency: 0 };
    evaluateDirectivity(d, 1, out);
    expect(out).toEqual({ gain: 1, frequency: 20000 });
    evaluateDirectivity(d, Math.cos((67.5 * Math.PI) / 180), out);
    expect(out.gain).toBeCloseTo(0.6);
    expect(out.frequency).toBeCloseTo(Math.sqrt(20000 * 2000));
    evaluateDirectivity(d, -1, out);
    expect(out.gain).toBeCloseTo(0.2);
    expect(out.frequency).toBeCloseTo(2000);
    evaluateDirectivity(resolveDirectivity({}), -1, out);
    expect(out).toEqual({ gain: 1, frequency: 20000 });
  });
});

describe('Doppler', () => {
  const still = new Vector3(0, 0, 0);
  test('pitch rises as they close in, falls as they part', () => {
    const source = new Vector3(0, 0, -10);
    expect(dopplerPitchScale(ORIGIN, still, source, new Vector3(0, 0, 33), 1)).toBeCloseTo(1 / 0.9);
    expect(dopplerPitchScale(ORIGIN, still, source, new Vector3(0, 0, 33), 0.5)).toBeCloseTo(
      1 + (1 / 0.9 - 1) * 0.5
    );
    expect(dopplerPitchScale(ORIGIN, new Vector3(0, 0, -33), source, still, 1)).toBeCloseTo(1 / 0.9);
    expect(dopplerPitchScale(ORIGIN, still, source, new Vector3(0, 0, -330), 1)).toBeCloseTo(0.5);
    // Held within limits
    expect(dopplerPitchScale(ORIGIN, still, source, new Vector3(0, 0, 330), 1)).toBe(2);
    expect(dopplerPitchScale(ORIGIN, still, source, new Vector3(0, 0, -3000), 1)).toBe(0.4);
    // Moving across does not bend it
    expect(dopplerPitchScale(ORIGIN, still, source, new Vector3(50, 0, 0), 1)).toBeCloseTo(1);
  });
  test('smoothing', () => {
    expect(interpTo(1, 2, 0.1, 5)).toBeCloseTo(1.5);
    expect(interpTo(1, 2, 1, 5)).toBe(2);
    expect(interpTo(1, 2, 0.1, 0)).toBe(2);
  });
});

describe('concurrency', () => {
  const e = (distance: number, order: number, priority = 1, volume = 1): ConcurrencyEntry => ({
    distanceSq: distance * distance,
    order,
    priority,
    volume
  });
  const decide = (
    rule: Parameters<typeof resolveConcurrency>[0],
    members: ConcurrencyEntry[],
    incoming: ConcurrencyEntry,
    retriggering = false
  ) => decideConcurrency(resolveConcurrency({ maxCount: 2, ...rule }), members, incoming, retriggering);
  test('room left', () => {
    const r = decide({ rule: 'preventNew' }, [e(1, 1)], e(1, 9));
    expect(r).toEqual({ admit: true, evict: [] });
  });
  test('prevent new and stop oldest', () => {
    const a = e(1, 1);
    const b = e(1, 2);
    expect(decide({ rule: 'preventNew' }, [a, b], e(1, 9)).admit).toBe(false);
    expect(decide({ rule: 'stopOldest' }, [b, a], e(1, 9))).toEqual({ admit: true, evict: [a] });
    // A sound coming back older than all does not stop newer ones
    expect(decide({ rule: 'stopOldest' }, [a, b], e(1, 0), true).admit).toBe(false);
  });
  test('stop farthest', () => {
    const near = e(2, 1);
    const far = e(8, 2);
    expect(decide({ rule: 'stopFarthestThenPreventNew' }, [near, far], e(5, 9))).toEqual({
      admit: true,
      evict: [far]
    });
    expect(decide({ rule: 'stopFarthestThenPreventNew' }, [near, far], e(9, 9)).admit).toBe(false);
    // As far as the farthest: the oldest
    const a = e(4, 1);
    const b = e(4, 2);
    expect(decide({ rule: 'stopFarthestThenOldest' }, [b, a], e(4, 9))).toEqual({ admit: true, evict: [a] });
    expect(decide({ rule: 'stopFarthestThenPreventNew' }, [a, b], e(4, 9)).admit).toBe(false);
    expect(decide({ rule: 'stopFarthestThenOldest' }, [a, b], e(4, 0), true).admit).toBe(false);
  });
  test('lowest priority and quietest weigh the new sound too', () => {
    const low = e(1, 1, 1);
    const high = e(1, 2, 5);
    expect(decide({ rule: 'stopLowestPriority' }, [low, high], e(1, 9, 3))).toEqual({
      admit: true,
      evict: [low]
    });
    expect(decide({ rule: 'stopLowestPriority' }, [low, high], e(1, 9, 0)).admit).toBe(false);
    // Equals: the oldest gives way, or the new one
    expect(decide({ rule: 'stopLowestPriority' }, [low, high], e(1, 9, 1))).toEqual({
      admit: true,
      evict: [low]
    });
    expect(decide({ rule: 'stopLowestPriorityThenPreventNew' }, [low, high], e(1, 9, 1)).admit).toBe(false);
    const loud = e(1, 1, 1, 0.5);
    const quiet = e(1, 2, 1, 0.2);
    expect(decide({ rule: 'stopQuietest' }, [loud, quiet], e(1, 9, 1, 0.3))).toEqual({
      admit: true,
      evict: [quiet]
    });
    expect(decide({ rule: 'stopQuietest' }, [loud, quiet], e(1, 9, 1, 0.1)).admit).toBe(false);
  });
});

describe('listener', () => {
  const none = () => null;
  test('speed is measured from how far it moves', () => {
    const l = new AudioListener();
    l.setManual(ORIGIN, AHEAD);
    l._update(0.1, none);
    // The first frame jumps from nowhere
    expect(l._cut).toBe(true);
    l.setManual(new Vector3(1, 0, 0), AHEAD);
    l._update(0.1, none);
    expect(l._cut).toBe(false);
    expect(l._forceUpdate).toBe(false);
    expectVec([l.velocity.x, l.velocity.y, l.velocity.z], 10, 0, 0);
    expectVec([l.forward.x, l.forward.y, l.forward.z], 0, 0, -1);
    l.notifyCut();
    l.setManual(new Vector3(2, 0, 0), AHEAD);
    l._update(0.1, none);
    expect(l._cut).toBe(true);
    expect(l._forceUpdate).toBe(true);
    expect(l.velocity.x).toBe(0);
    // Jumping faster than 300 m/s is a cut
    l.setManual(new Vector3(100, 0, 0), AHEAD);
    l._update(0.1, none);
    expect(l._cut).toBe(true);
    expect(l.velocity.x).toBe(0);
    // Moving far in a long frame makes sounds out of range check at once
    l.setManual(new Vector3(130, 0, 0), AHEAD);
    l._update(1, none);
    expect(l._cut).toBe(false);
    expect(l._forceUpdate).toBe(true);
  });
  test('follows a node, in meters inside and world units outside', () => {
    const scene: FakeScene = { metersPerUnit: 0.01 };
    const camera = fakeNode(scene, 100, 0, 0);
    const l = new AudioListener();
    l._update(0.1, () => camera as never);
    expect(l.scene).toBe(scene);
    expect(l._pose.position.x).toBeCloseTo(1);
    expect(l.position.x).toBeCloseTo(100);
    expect(l.attenuationPosition.x).toBeCloseTo(100);
  });
  test('a target gone falls back to the camera, warning once', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const camera = fakeNode({ metersPerUnit: 1 }, 5, 0, 0);
    const target = fakeNode({ metersPerUnit: 1 }, -5, 0, 0);
    const l = new AudioListener();
    l.target = target;
    l._update(0.1, () => camera as never);
    expect(l.position.x).toBeCloseTo(-5);
    target.disposed = true;
    l._update(0.1, () => camera as never);
    l._update(0.1, () => camera as never);
    expect(l.position.x).toBeCloseTo(5);
    expect(warn).toHaveBeenCalledTimes(1);
  });
  test('a camera cut of the sky is a cut', () => {
    const scene: FakeScene = { metersPerUnit: 1, env: { sky: { cameraCutCount: 3 } } };
    const camera = fakeNode(scene);
    const l = new AudioListener();
    l._update(0.1, () => camera as never);
    l._update(0.1, () => camera as never);
    expect(l._cut).toBe(false);
    scene.env!.sky!.cameraCutCount++;
    l._update(0.1, () => camera as never);
    expect(l._cut).toBe(true);
  });
  test('distances may be measured from another node', () => {
    const l = new AudioListener();
    const player = fakeNode(null, 0, 0, -20);
    l.setManual(ORIGIN, AHEAD);
    l._update(0.1, none);
    l._update(0.1, none);
    expect(l._forceUpdate).toBe(false);
    l.attenuationTarget = player;
    l.attenuationOffset = new Vector3(0, 2, 0);
    l._update(0.1, none);
    expectVec([l.attenuationPosition.x, l.attenuationPosition.y, l.attenuationPosition.z], 0, 2, -20);
    expect(l._forceUpdate).toBe(true);
    expect(l.position.z).toBe(0);
  });
});

describe('3D sounds', () => {
  async function running() {
    install();
    FakeContext.autoplay = true;
    const s = setup();
    await settle();
    s.system.listener.setManual(ORIGIN, AHEAD);
    s.system._update(0);
    return s;
  }
  function gainOf(handle: SoundHandle) {
    return (handle as unknown as { _gain: FakeGain })._gain;
  }
  function panGainOf(handle: SoundHandle) {
    let node = gainOf(handle).connections[0] as FakeGain | FakeFilter;
    if (node instanceof FakeFilter) {
      node = node.connections[0] as FakeGain;
    }
    return node as FakeGain;
  }
  test('a sound to the right is placed right, as loud as its distance allows', async () => {
    const { system } = await running();
    const handle = system.play(clip(2), { position: new Vector3(10, 0, 0) });
    expect(handle.spatial).toBe(true);
    system._update(0.016);
    expect(FakePanner.all.length).toBe(1);
    const panner = FakePanner.all[0];
    expect(panner.panningModel).toBe('equalpower');
    expect(panner.distanceModel).toBe('linear');
    expect(panner.rolloffFactor).toBe(0);
    expect(panner.channelCount).toBe(1);
    expect(panner.channelCountMode).toBe('explicit');
    expectVec(panner.direction, 1, 0, 0);
    const pan = panGainOf(handle);
    expect(pan.connections[0]).toBe(panner);
    expect(pan.gain.value).toBeCloseTo(1 - 6 / 36);
    expect(handle.distance).toBeCloseTo(10);
    expect(handle.heardVolume).toBeCloseTo(1 - 6 / 36);
    // Set at once when built
    expect(pan.gain.calls.map((c) => c[0])).toEqual(['cancel', 'set']);
    // Turning to face it: it is ahead, the panner glides there
    system.listener.setManual(ORIGIN, new Vector3(1, 0, 0));
    system._update(0.016);
    expectVec(panner.direction, 0, 0, -1);
    expect(panner.positionZ.calls[panner.positionZ.calls.length - 1]).toEqual(['target', -1, 0, 0.015]);
    // Walking away: quieter
    system.listener.setManual(new Vector3(-12, 0, 0), new Vector3(1, 0, 0));
    system._update(1);
    expect(pan.gain.value).toBeCloseTo(0.5);
    expect(handle.distance).toBeCloseTo(22);
    expect(handle.heardVolume).toBeCloseTo(0.5);
    expect(handle.position!.x).toBe(10);
    // A clip given has no path, and other sounds no distance
    expect(handle.source).toBe(handle.clip!.name);
    expect(handle.cue).toBeNull();
    expect(system.play(clip(2)).distance).toBeNull();
  });
  test('HRTF panning', async () => {
    const { system } = await running();
    system.play(clip(2), { position: new Vector3(10, 0, 0), panning: 'hrtf' });
    expect(FakePanner.all[0].panningModel).toBe('HRTF');
  });
  test('an attached sound follows its node', async () => {
    const { system } = await running();
    const node = fakeNode(null, 0, 0, -5);
    const handle = system.play(clip(2), { attachTo: node });
    const panner = FakePanner.all[0];
    expectVec(panner.direction, 0, 0, -1);
    node.worldMatrix = Matrix4x4.translation(new Vector3(-5, 0, 0));
    system._update(0.016);
    expectVec(panner.direction, -1, 0, 0);
    expect(handle.attachedTo).toBe(node);
    expect(handle.position!.x).toBe(-5);
    // Setting the position of an attached sound does nothing
    handle.position = new Vector3(3, 3, 3);
    expect(handle.position!.x).toBe(-5);
    node.disposed = true;
    system._update(0.016);
    expect(handle.endReason).toBe('disposed');
  });
  test('distances may be measured from the player, directions from the camera', async () => {
    const { system } = await running();
    const handle = system.play(clip(2), { position: new Vector3(0, 0, -24) });
    system._update(0.016);
    expect(panGainOf(handle).gain.value).toBeCloseTo(1 - 20 / 36);
    system.listener.attenuationTarget = fakeNode(null, 0, 0, -20);
    system._update(0.016);
    expect(panGainOf(handle).gain.value).toBe(1);
    expectVec(FakePanner.all[0].direction, 0, 0, -1);
  });
  test('only sounds of the scene listened to are heard', async () => {
    const { system } = await running();
    const sceneA: FakeScene = { metersPerUnit: 1 };
    const sceneB: FakeScene = { metersPerUnit: 1 };
    system.listener.target = fakeNode(sceneA);
    system._update(0.016);
    const other = system.play(clip(2), { attachTo: fakeNode(sceneB, 5, 0, 0) });
    const mine = system.play(clip(2), { attachTo: fakeNode(sceneA, 5, 0, 0) });
    const anywhere = system.play(clip(2), { position: new Vector3(5, 0, 0) });
    const otherLoop = system.play(clip(2), { attachTo: fakeNode(sceneB, 5, 0, 0), loop: true });
    system._update(0.016);
    expect(panGainOf(other).gain.value).toBe(0);
    expect(panGainOf(mine).gain.value).toBeGreaterThan(0.9);
    expect(panGainOf(anywhere).gain.value).toBeGreaterThan(0.9);
    expect(otherLoop.virtual).toBe(true);
  });
  test('short sounds out of range are not played, longer ones are', async () => {
    const { system } = await running();
    const shot = system.play(clip(0.5), { position: new Vector3(100, 0, 0) });
    const events = record(shot);
    const long = system.play(clip(2), { position: new Vector3(100, 0, 0) });
    system._update(0.016);
    expect(shot.endReason).toBe('inaudible');
    expect(events).toEqual(['ready', 'ended:inaudible']);
    expect(long.state).toBe('playing');
    expect(long.virtual).toBe(false);
  });
  test('a repeating sound out of range plays unheard and starts over once in range', async () => {
    const { system, context } = await running();
    const handle = system.play(clip(4), { position: new Vector3(100, 0, 0), loop: true });
    const events = record(handle);
    system._update(0.016);
    expect(handle.state).toBe('playing');
    expect(handle.virtual).toBe(true);
    expect(FakeSource.all.length).toBe(0);
    expect(system.playingCount).toBe(0);
    expect(events).toEqual(['ready']);
    context().currentTime = 1.5;
    expect(handle.time).toBeCloseTo(1.5);
    // Moving far is checked at once
    system.listener.setManual(new Vector3(90, 0, 0), AHEAD);
    system._update(0.016);
    expect(handle.virtual).toBe(false);
    expect(lastSource().started!.offset).toBe(0);
    expect(system.playingCount).toBe(1);
    system._update(0.016);
    expect(events).toEqual(['ready', 'play']);
  });
  test('seek restart picks it up where it would have been', async () => {
    const { system, context } = await running();
    const handle = system.play(clip(4), {
      position: new Vector3(100, 0, 0),
      loop: true,
      virtualization: 'seekRestart'
    });
    system._update(0.016);
    context().currentTime = 1.5;
    system.listener.setManual(new Vector3(90, 0, 0), AHEAD);
    system._update(0.016);
    expect(handle.virtual).toBe(false);
    expect(lastSource().started!.offset).toBeCloseTo(1.5);
  });
  test('a repeating sound leaving range stops, and comes back on the next check', async () => {
    const { system, context } = await running();
    const handle = system.play(clip(4), { position: new Vector3(10, 0, 0), loop: true });
    system._update(0.016);
    const first = lastSource();
    expect(first.started).not.toBeNull();
    handle.position = new Vector3(100, 0, 0);
    context().currentTime = 0.5;
    system._update(0.016);
    expect(handle.virtual).toBe(true);
    expect(first.stoppedAt).not.toBeNull();
    expect(system.playingCount).toBe(0);
    handle.position = new Vector3(10, 0, 0);
    // Checked again after a while, the farther the rarer
    system._update(0.016);
    expect(handle.virtual).toBe(true);
    system._update(1.3);
    expect(handle.virtual).toBe(false);
    expect(lastSource()).not.toBe(first);
  });
  test('virtualization modes that keep playing', async () => {
    const { system } = await running();
    const kept = system.play(clip(4), {
      position: new Vector3(100, 0, 0),
      loop: true,
      virtualization: 'disabled'
    });
    const silent = system.play(clip(4), {
      position: new Vector3(100, 0, 0),
      loop: true,
      virtualization: 'playWhenSilent'
    });
    system._update(0.016);
    expect(kept.virtual).toBe(false);
    expect(silent.virtual).toBe(false);
    expect(system.playingCount).toBe(2);
    expect(panGainOf(silent).gain.value).toBe(0);
  });
  test('Doppler bends the pitch of an approaching sound', async () => {
    const { system } = await running();
    const sharp = system.play(clip(4), {
      position: new Vector3(0, 0, -30),
      loop: true,
      doppler: 1,
      dopplerSmoothing: 0
    });
    const sharpSource = lastSource();
    const smooth = system.play(clip(4), { position: new Vector3(0, 0, -30), loop: true, doppler: 1 });
    const smoothSource = lastSource();
    sharp.position = new Vector3(0, 0, -26.7);
    smooth.position = new Vector3(0, 0, -26.7);
    system._update(0.1);
    expect(sharpSource.playbackRate.value).toBeCloseTo(1 / 0.9);
    expect(smoothSource.playbackRate.value).toBeCloseTo(1 + (1 / 0.9 - 1) * 0.5);
    // A cut takes the new value at once
    system.listener.notifyCut();
    smooth.position = new Vector3(0, 0, -23.4);
    system._update(0.1);
    expect(smoothSource.playbackRate.value).toBeCloseTo(1 / 0.9);
  });
  test('air absorption and directivity filter the sound', async () => {
    const { system } = await running();
    system.play(clip(2), {
      position: new Vector3(0, 0, -49),
      attenuation: { airAbsorption: true, airAbsorptionFrequencyMax: 2000, falloffDistance: 100 }
    });
    const filter = FakeFilter.all[0];
    expect(filter.type).toBe('lowpass');
    expect(filter.Q.value).toBeCloseTo(-3.0103);
    expect(filter.frequency.value).toBeCloseTo(11000);
    // A loudspeaker facing away from the listener, -Z
    const speaker = fakeNode(null, 0, 0, -10);
    const handle = system.play(clip(2), {
      attachTo: speaker,
      directivity: { innerAngle: 90, outerAngle: 180, outerVolume: 0.25, outerLowpass: 1000 }
    });
    const speakerFilter = FakeFilter.all[1];
    expect(panGainOf(handle).gain.value).toBeCloseTo((1 - 6 / 36) * 0.25);
    expect(speakerFilter.frequency.value).toBeCloseTo(1000);
    // Turned to face it
    speaker.worldMatrix = Matrix4x4.translation(new Vector3(0, 0, -10)).multiplyRight(
      Matrix4x4.rotationY(Math.PI)
    );
    system._update(0.016);
    expect(panGainOf(handle).gain.value).toBeCloseTo(1 - 6 / 36);
    expect(speakerFilter.frequency.value).toBeCloseTo(20000);
  });
  test('up close part of the sound loses its direction', async () => {
    const { system } = await running();
    const handle = system.play(clip(2), {
      position: new Vector3(5, 0, 0),
      attenuation: { nonSpatializedRadiusStart: 10 }
    });
    const gain = 1 - 1 / 36;
    const [pan, omni] = gainOf(handle).connections as FakeGain[];
    expect(pan.gain.value).toBeCloseTo(gain * 0.25);
    expect(omni.gain.value).toBeCloseTo(gain * 0.75 * 0.5);
    expect(omni.channelCount).toBe(1);
    expect(omni.channelCountMode).toBe('explicit');
    expect(omni.connections[0]).toBe(system.bus('SFX')!._node);
  });
  test('changing settings rebuilds the nodes when needed', async () => {
    const { system } = await running();
    const handle = system.play(clip(2), { position: new Vector3(10, 0, 0) });
    expect(FakeFilter.all.length).toBe(0);
    handle._spatial!.settings = resolveSpatialSettings({
      attenuation: { airAbsorption: true, airAbsorptionFrequencyMin: 5000 }
    });
    expect(FakeFilter.all.length).toBe(1);
    expect(gainOf(handle).connections[0]).toBe(FakeFilter.all[0]);
    expect(FakeFilter.all[0].frequency.value).toBeCloseTo(20000);
    system._update(0.016);
    expect(FakeFilter.all[0].frequency.value).toBeCloseTo(5000);
  });
});

describe('concurrency groups', () => {
  async function running() {
    install();
    FakeContext.autoplay = true;
    const s = setup();
    await settle();
    s.system.listener.setManual(ORIGIN, AHEAD);
    s.system._update(0);
    return s;
  }
  test('the farthest gives way, a farther new one does not play', async () => {
    const { system } = await running();
    system.defineConcurrency('steps', { maxCount: 2 });
    const a = system.play(clip(2), { position: new Vector3(5, 0, 0), concurrency: 'steps' });
    const b = system.play(clip(2), { position: new Vector3(10, 0, 0), concurrency: 'steps' });
    const c = system.play(clip(2), { position: new Vector3(3, 0, 0), concurrency: 'steps' });
    expect(a.state).toBe('playing');
    expect(b.state).toBe('stopping');
    expect(c.state).toBe('playing');
    const d = system.play(clip(2), { position: new Vector3(20, 0, 0), concurrency: 'steps' });
    expect(d.endReason).toBe('rejected');
    expect(system.getConcurrency('steps')).toEqual({
      maxCount: 2,
      rule: 'stopFarthestThenOldest',
      retriggerTime: 0,
      limitToOwner: false
    });
  });
  test('retrigger time and counting by owner', async () => {
    const { system } = await running();
    system.defineConcurrency('hit', { retriggerTime: 10 });
    expect(system.play(clip(2), { concurrency: 'hit' }).state).toBe('playing');
    expect(system.play(clip(2), { concurrency: 'hit' }).endReason).toBe('rejected');
    system.defineConcurrency('voice', { maxCount: 1, rule: 'preventNew', limitToOwner: true });
    const npc1 = fakeNode(null, 1, 0, 0);
    const npc2 = fakeNode(null, 2, 0, 0);
    expect(system.play(clip(2), { attachTo: npc1, concurrency: 'voice' }).state).toBe('playing');
    expect(system.play(clip(2), { attachTo: npc2, concurrency: 'voice' }).state).toBe('playing');
    expect(system.play(clip(2), { attachTo: npc1, concurrency: 'voice' }).endReason).toBe('rejected');
  });
  test('a sound ending leaves room; an unknown group warns once', async () => {
    const { system } = await running();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    system.defineConcurrency('one', { maxCount: 1, rule: 'preventNew' });
    const a = system.play(clip(2), { concurrency: 'one' });
    a.stop();
    lastSource().end();
    expect(a.state).toBe('ended');
    expect(system.play(clip(2), { concurrency: 'one' }).state).toBe('playing');
    system.play(clip(2), { concurrency: 'nope' });
    system.play(clip(2), { concurrency: 'nope' });
    expect(warn).toHaveBeenCalledTimes(1);
  });
  test('a crowded-out repeating sound plays unheard, not counted', async () => {
    const { system } = await running();
    system.defineConcurrency('one', { maxCount: 1, rule: 'preventNew' });
    const a = system.play(clip(2), { position: new Vector3(5, 0, 0), concurrency: 'one' });
    const loop = system.play(clip(2), { position: new Vector3(5, 0, 0), concurrency: 'one', loop: true });
    expect(loop.virtual).toBe(true);
    a.stop();
    lastSource().end();
    system._update(0.2);
    expect(loop.virtual).toBe(false);
  });
});

describe('sound banks', () => {
  const bankJson = {
    type: 'SoundBank',
    data: {
      source: '/ui.ogg',
      cues: {
        click: { start: 1, end: 1.5 },
        hover: { start: 2, end: 3, volume: 0.5, bus: 'UI' },
        engine: { start: 4, end: 8, loop: true, loopStart: 1, loopEnd: 3 },
        bad: { start: -1 }
      }
    }
  };
  async function running() {
    install();
    FakeContext.autoplay = true;
    const s = setup();
    await settle();
    await s.vfs.writeFile('/ui.ogg', new Uint8Array(10).fill(0x52).buffer);
    await s.vfs.writeFile('/ui.zsnd', JSON.stringify(bankJson));
    await s.vfs.writeFile('/other.zsnd', JSON.stringify({ type: 'Other' }));
    return s;
  }
  test('parsing', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const bank = parseSoundBank(bankJson, '/ui.zsnd')!;
    expect(bank.source).toBe('/ui.ogg');
    expect(bank.cueNames).toEqual(['click', 'hover', 'engine']);
    expect(bank.getCue('hover')).toEqual({ start: 2, end: 3, volume: 0.5, bus: 'UI' });
    expect(bank.getCue('bad')).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(parseSoundBank({ type: 'SoundBank', data: {} }, '/x.zsnd')).toBeNull();
    expect(parseSoundBank(null, '/x.zsnd')).toBeNull();
  });
  test('a cue plays its part of the file, with its settings under those given', async () => {
    const { system } = await running();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const handle = system.play('/ui.zsnd', { cue: 'hover', volume: 0.8 });
    await waitFor(() => FakeSource.all.length === 1);
    expect(lastSource().started).toMatchObject({ offset: 2, duration: 1 });
    expect(handle.volume).toBeCloseTo(0.4);
    expect(handle.bus.name).toBe('UI');
    expect(handle.duration).toBe(1);
    expect(handle.source).toBe('/ui.zsnd');
    expect(handle.cue).toBe('hover');
    expect(handle.heardVolume).toBeCloseTo(0.4);
    // Loaded now: plays at once, repeating within the cue
    const bank = system.getLoadedBank('/ui.zsnd')!;
    const engine = system.play(bank, { cue: 'engine' });
    expect(engine.source).toBe('/ui.zsnd');
    expect(system.play('/ui.ogg').source).toBe('/ui.ogg');
    const source = FakeSource.all[1];
    expect(engine.loop).toBe(true);
    expect(source.loop).toBe(true);
    expect(source.loopStart).toBe(5);
    expect(source.loopEnd).toBe(7);
    expect(source.started!.offset).toBe(4);
    const unknown = system.play(bank, { cue: 'nope' });
    expect(unknown.endReason).toBe('error');
  });
  test('preloading and files that are not banks', async () => {
    const { system } = await running();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const [clipOfBank] = await system.preload(['/ui.zsnd']);
    expect(clipOfBank!.duration).toBe(10);
    expect(system.getLoadedBank('/ui.zsnd')!.clip).toBe(clipOfBank);
    expect(await system.loadBank('/other.zsnd')).toBeNull();
    const handle = system.play('/other.zsnd', { cue: 'x' });
    await waitFor(() => handle.state === 'ended');
    expect(handle.endReason).toBe('error');
    // The invalid cue, and the file that is not a bank once
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
