import { AABB, Vector3 } from '@zephyr3d/base';
import { createNullDevice } from '@zephyr3d/backend-null';
import { BoxShape, Mesh, Scene, ShadowRegion } from '@zephyr3d/scene';
import { setApp } from '../../../libs/scene/src/app/api';

beforeAll(async () => {
  setApp({ device: await createNullDevice() } as any);
});

function cube(scene: Scene, x: number) {
  const mesh = new Mesh(scene, new BoxShape({ size: 1 }));
  mesh.position.setXYZ(x, 0, 0);
  return mesh;
}

function spanX(region: AABB | null) {
  return region && [region.minPoint.x, region.maxPoint.x];
}

test('the region follows dynamic casters, worked out once however many have moved', () => {
  const scene = new Scene();
  const region = new ShadowRegion();
  expect(region.dynamicRegion).toBeNull();
  const casters = [0, 2, 4].map((x) => cube(scene, x));
  casters.forEach((caster) => region.addDynamicCaster(caster));
  expect(spanX(region.region)).toEqual([-0.5, 4.5]);
  const looks = casters.map((caster) => jest.spyOn(caster, 'getWorldBoundingVolume'));
  casters.forEach((caster) => (caster.position.x += 10));
  casters.forEach((caster) => (caster.position.x += 1));
  looks.forEach((look) => expect(look).not.toHaveBeenCalled());
  expect(spanX(region.dynamicRegion)).toEqual([10.5, 15.5]);
  expect(spanX(region.region)).toEqual([10.5, 15.5]);
  looks.forEach((look) => expect(look).toHaveBeenCalledTimes(1));
  // Moves after it was read count as well
  casters[0].position.x = -3;
  expect(spanX(region.region)).toEqual([-3.5, 15.5]);
});

test('casters leave the region, and it keeps to its limit', () => {
  const scene = new Scene();
  const region = new ShadowRegion();
  const [still, first, second] = [-2, 0, 5].map((x) => cube(scene, x));
  region.addStaticCaster(still).addDynamicCaster(first).addDynamicCaster(second);
  still.position.x = -50;
  expect(spanX(region.region)).toEqual([-2.5, 5.5]);
  region.removeCaster(second);
  expect(spanX(region.region)).toEqual([-2.5, 0.5]);
  second.position.x = 80;
  expect(spanX(region.region)).toEqual([-2.5, 0.5]);
  first.position.x = 30;
  region.setLimit(new AABB(new Vector3(-10, -10, -10), new Vector3(10, 10, 10)));
  expect(spanX(region.region)).toEqual([-2.5, 10]);
  region.clearCasters();
  first.position.x = 3;
  expect(region.region).toBeNull();
});
