import { Vector3 } from '@zephyr3d/base';
import { GLTFImporter } from '../../../libs/loaders/src/gltf/gltf_importer';

function fixture() {
  const tip = { children: [] };
  const root = { children: [tip] };
  const readWeights = jest.fn(() => new Float32Array([1, 0, 0, 0]));
  const subMesh = {
    rawBlendIndices: new Uint16Array(4),
    get rawJointWeights() {
      return readWeights();
    }
  };
  const gltf = { _nodes: [{ mesh: { subMeshes: [subMesh] }, skeleton: { joints: [tip] } }] };
  const collider = { node: root, shape: { type: 'sphere', offset: Vector3.zero(), radius: 1 } };
  const spring = {
    joints: [
      { node: root, gravityDir: Vector3.zero(), gravityPower: 0, dragForce: 0, stiffness: 1, hitRadius: 0 }
    ],
    colliderGroups: []
  };
  const importer = Object.create(GLTFImporter.prototype);
  function build(springs: boolean, colliders: boolean) {
    const model = {
      nodes: [root, tip],
      springBones: springs ? [spring] : [],
      springBoneColliders: colliders ? [collider, collider] : [],
      jointDynamicsColliders: [],
      jointDynamicsSpringBones: []
    };
    importer._buildJointDynamicsSpringBones(gltf, model);
    return model;
  }
  return { build, readWeights };
}

test('non-spring skins skip weight reads and standalone colliders are still converted once', () => {
  const { build, readWeights } = fixture();
  build(false, false);
  expect(build(false, true).jointDynamicsColliders).toHaveLength(1);
  expect(readWeights).not.toHaveBeenCalled();
});

test('weighted descendants keep a spring active', () => {
  const { build, readWeights } = fixture();
  expect(build(true, false).jointDynamicsSpringBones).toMatchObject([{ unused: false }]);
  expect(readWeights).toHaveBeenCalledTimes(1);
});
