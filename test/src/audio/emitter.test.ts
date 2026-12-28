import { Vector3 } from '@zephyr3d/base';
import type { Application } from '../../../libs/scene/src/app/app';
import { setApp } from '../../../libs/scene/src/app/api';
import type { AudioSystem } from '../../../libs/scene/src/audio/audio_system';
import { GraphNode } from '../../../libs/scene/src/scene/graph_node';
import { Scene } from '../../../libs/scene/src/scene/scene';
import type { SceneNode } from '../../../libs/scene/src/scene/scene_node';
import { SoundEmitter } from '../../../libs/scene/src/scene/sound_emitter';
import { getSoundEmitterClass } from '../../../libs/scene/src/utility/serialization/scene/sound_emitter';
import {
  FakeContext,
  FakeFilter,
  FakeSource,
  install,
  settle,
  setup,
  uninstall,
  waitFor
} from './fake_webaudio';

afterEach(() => {
  uninstall();
  setApp(undefined as unknown as Application);
  jest.restoreAllMocks();
});

async function running(editorMode = 'none') {
  install();
  FakeContext.autoplay = true;
  const s = setup();
  await settle();
  await s.vfs.writeFile('/a.ogg', new Uint8Array([0x52, 1, 2, 3]).buffer);
  setApp({ engine: { audio: s.system }, editorMode } as unknown as Application);
  s.system.listener.setManual(new Vector3(0, 0, 0), new Vector3(0, 0, -1));
  s.system._update(0);
  return s;
}

/** What Scene.frameUpdate does with the nodes queued for update */
function drainUpdates(scene: Scene) {
  const queue = (scene as unknown as { _nodeUpdateQueue: { take(): Iterable<SceneNode> } })._nodeUpdateQueue;
  for (const node of queue.take()) {
    if (!node.disposed && node.attached) {
      node.update(0, 0, 0.016);
    }
  }
}

function frame(scene: Scene, system: AudioSystem) {
  drainUpdates(scene);
  system._update(0.016);
}

describe('sound emitter', () => {
  test('plays by itself once in a scene, forwarding the events of its sound', async () => {
    const { system } = await running();
    const scene = new Scene();
    const parent = new GraphNode(scene);
    parent.position.setXYZ(5, 0, 0);
    const emitter = new SoundEmitter(scene);
    emitter.parent = parent;
    emitter.sound = '/a.ogg';
    emitter.loop = true;
    const events: string[] = [];
    emitter.on('soundplay', () => void events.push('play'));
    emitter.on('soundended', (_s, reason) => void events.push(`ended:${reason}`));
    frame(scene, system);
    expect(emitter.currentSound).not.toBeNull();
    await waitFor(() => FakeSource.all.length === 1);
    system._update(0.016);
    expect(emitter.playing).toBe(true);
    expect(emitter.currentSound!.spatial).toBe(true);
    expect(emitter.currentSound!.attachedTo).toBe(emitter);
    expect(emitter.currentSound!.position!.x).toBeCloseTo(5);
    expect(events).toEqual(['play']);
    // Leaving the scene ends it
    const handle = emitter.currentSound!;
    emitter.parent = null;
    system._update(0.016);
    expect(handle.endReason).toBe('disposed');
    expect(emitter.currentSound).toBeNull();
    expect(events).toEqual(['play', 'ended:disposed']);
  });
  test('given its sound after the first update, it still plays by itself', async () => {
    const { system } = await running();
    const scene = new Scene();
    const emitter = new SoundEmitter(scene);
    frame(scene, system);
    expect(emitter.currentSound).toBeNull();
    emitter.sound = '/a.ogg';
    frame(scene, system);
    expect(emitter.currentSound).not.toBeNull();
  });
  test('stopped by hand before it played, or not auto playing, it waits to be played', async () => {
    const { system } = await running();
    const scene = new Scene();
    const stopped = new SoundEmitter(scene);
    stopped.sound = '/a.ogg';
    stopped.stop();
    const manual = new SoundEmitter(scene);
    manual.autoPlay = false;
    manual.sound = '/a.ogg';
    frame(scene, system);
    expect(stopped.currentSound).toBeNull();
    expect(manual.currentSound).toBeNull();
    expect(manual.play()).not.toBeNull();
  });
  test('in the editor it neither loads nor plays', async () => {
    const { system, assets } = await running('editor');
    const fetch = jest.spyOn(assets, 'fetchAudioClip');
    const scene = new Scene();
    const emitter = new SoundEmitter(scene);
    emitter.sound = '/a.ogg';
    frame(scene, system);
    expect(emitter.currentSound).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
  test('3D settings changed while playing take effect at once', async () => {
    const { system } = await running();
    const scene = new Scene();
    const emitter = new SoundEmitter(scene);
    emitter.sound = '/a.ogg';
    emitter.loop = true;
    frame(scene, system);
    await waitFor(() => FakeSource.all.length === 1);
    expect(FakeFilter.all.length).toBe(0);
    emitter.setAttenuation({ airAbsorption: true, airAbsorptionFrequencyMin: 3000 });
    expect(FakeFilter.all.length).toBe(1);
    system._update(0.016);
    expect(FakeFilter.all[0].frequency.value).toBeCloseTo(3000);
    // Turning 3D off plays it again, the same everywhere
    const first = emitter.currentSound!;
    emitter.spatial = false;
    expect(first.state).not.toBe('playing');
    expect(emitter.currentSound!.spatial).toBe(false);
  });
  test('saved defaults are those of a new emitter', () => {
    const scene = new Scene();
    const emitter = new SoundEmitter(scene);
    const props = getSoundEmitterClass().getProps();
    for (const prop of props) {
      if (prop.default === undefined || prop.type === 'command') {
        continue;
      }
      const value = { num: [NaN, NaN, NaN, NaN], str: ['?'], bool: [false], object: [null] };
      prop.get.call(emitter, value as never);
      let current: unknown;
      switch (prop.type) {
        case 'bool':
          current = value.bool[0];
          break;
        case 'string':
          current = value.str[0];
          break;
        case 'vec2':
          current = value.num.slice(0, 2);
          break;
        case 'vec3':
          current = value.num.slice(0, 3);
          break;
        default:
          current = value.num[0];
          break;
      }
      expect({ name: prop.name, value: current }).toEqual({ name: prop.name, value: prop.default });
    }
  });
  test('saved properties are read back', () => {
    const scene = new Scene();
    const emitter = new SoundEmitter(scene);
    const props = new Map(
      getSoundEmitterClass()
        .getProps()
        .map((p) => [p.name, p])
    );
    const set = (name: string, value: object) => props.get(name)!.set!.call(emitter, value as never);
    set('Sound', { str: ['/b.zsnd'] });
    set('Cue', { str: ['hit'] });
    set('WhenLocked', { str: ['defer'] });
    set('Shape', { str: ['box'] });
    set('BoxExtents', { num: [1, 2, 3] });
    set('Curve', { str: ['[[0,1],[1,0]]'] });
    set('InnerAngle', { num: [90] });
    set('VolumeRange', { num: [0.5, 0.8] });
    expect(emitter.sound).toBe('/b.zsnd');
    expect(emitter.cue).toBe('hit');
    expect(emitter.whenLocked).toBe('defer');
    expect(emitter.attenuation.shape).toBe('box');
    expect(emitter.attenuation.boxExtents).toEqual([1, 2, 3]);
    expect(emitter.attenuation.curve).toEqual([
      [0, 1],
      [1, 0]
    ]);
    expect(emitter.directivity.innerAngle).toBe(90);
    expect(emitter.volumeRange).toEqual([0.5, 0.8]);
    // Curves that are not JSON leave it as it was
    set('Curve', { str: ['[[0,1'] });
    expect(emitter.attenuation.curve!.length).toBe(2);
  });
});
