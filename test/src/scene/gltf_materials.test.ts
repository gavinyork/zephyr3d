import { GLTFImporter } from '../../../libs/loaders/src/gltf/gltf_importer';

/** Imports a material of a glTF file without textures */
async function importMaterial(materialInfo: object) {
  const importer = Object.create(GLTFImporter.prototype);
  return await importer._loadMaterial({}, {}, materialInfo, false, true, false, false, {});
}

test('specular-glossiness materials keep their factors', async () => {
  const material = await importMaterial({
    name: 'cloth',
    extensions: {
      KHR_materials_pbrSpecularGlossiness: {
        diffuseFactor: [0.5, 0.25, 0.125, 1],
        specularFactor: [0.1, 0.2, 0.3],
        glossinessFactor: 0.25
      }
    }
  });
  expect(material.type).toBe('pbrSpecularGlossiness');
  expect(material.glossness).toBe(0.25);
  expect([...material.diffuse]).toEqual([0.5, 0.25, 0.125, 1]);
  expect(material.specular.x).toBeCloseTo(0.1);
  expect(material.specular.z).toBeCloseTo(0.3);
});

test('a specular-glossiness material without factors is fully glossy', async () => {
  const material = await importMaterial({ extensions: { KHR_materials_pbrSpecularGlossiness: {} } });
  expect(material.glossness).toBe(1);
});
