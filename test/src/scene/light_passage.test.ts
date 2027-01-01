import { Vector3 } from '@zephyr3d/base';
import { createNullDevice } from '@zephyr3d/backend-null';
import { BoxShape, Mesh, OpenPBRMaterial, PBRMetallicRoughnessMaterial, Scene } from '@zephyr3d/scene';
import { setApp } from '../../../libs/scene/src/app/api';
import { getLightPassageTag } from '../../../libs/scene/src/material/light_passage';

beforeAll(async () => {
  const resourceManager = { getAssetId: () => null, setAssetId: () => {} };
  setApp({ device: await createNullDevice(), engine: { resourceManager } } as any);
});

function glass(weight = 1) {
  const material = new OpenPBRMaterial();
  material.transmissionWeight = weight;
  return material;
}

test('light passes a surface where most of it is transmitted', () => {
  const material = glass(0);
  expect(material.letsLightThrough()).toBe(false);
  material.transmissionWeight = 0.4;
  expect(material.letsLightThrough()).toBe(false);
  material.transmissionWeight = 0.5;
  expect(material.letsLightThrough()).toBe(true);
  material.baseMetalness = 0.5;
  expect(material.letsLightThrough()).toBe(false);
  expect(new PBRMetallicRoughnessMaterial().letsLightThrough()).toBe(false);
  expect(material.clone().letsLightThrough()).toBe(false);
  expect(glass().clone().letsLightThrough()).toBe(true);
});

test('changes are counted only when they make a difference', () => {
  const material = glass(0);
  let tag = getLightPassageTag();
  const changed = () => {
    const last = tag;
    tag = getLightPassageTag();
    return tag !== last;
  };
  material.transmissionWeight = 0.3;
  material.transmissionColor = new Vector3(1, 0.5, 0.5);
  expect(changed()).toBe(false);
  material.transmissionWeight = 0.9;
  expect(changed()).toBe(true);
  material.transmissionWeight = 0.8;
  material.specularRoughness = 0.7;
  expect(changed()).toBe(false);
  material.baseMetalness = 1;
  expect(changed()).toBe(true);
});

test('glass is left out of the distance field unless told otherwise', () => {
  const scene = new Scene();
  const mesh = new Mesh(scene, new BoxShape({ size: 1 }), new PBRMetallicRoughnessMaterial());
  const modes: string[] = [];
  mesh.on('sdfmode_changed', () => {
    modes.push(mesh.effectiveSDFMode);
  });
  expect(mesh.effectiveSDFMode).toBe('static');
  mesh.material = glass();
  expect(modes).toEqual(['none']);
  mesh.material = glass();
  expect(modes).toEqual(['none']);
  mesh.sdfMode = 'static';
  expect(mesh.effectiveSDFMode).toBe('static');
  mesh.sdfMode = 'auto';
  mesh.material = new PBRMetallicRoughnessMaterial();
  expect(mesh.effectiveSDFMode).toBe('static');
  expect(modes[modes.length - 1]).toBe('static');
});
