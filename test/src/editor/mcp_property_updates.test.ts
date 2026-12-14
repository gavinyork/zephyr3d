import { applyPropertyUpdates } from '../../../utility/editor/src/helpers/mcppropertyupdates';

jest.mock('@zephyr3d/scene', () => ({
  getEngine: () => ({
    resourceManager: {
      getClassByObject: (obj: object) => obj.constructor,
      getClassByConstructor: (ctor: Function) => ctor,
      getAllPropertiesByClass: (cls: typeof Item | typeof Host) => cls.props
    }
  })
}));

class Item {
  constructor(public gain = 0) {}
  static props = [
    {
      name: 'gain',
      type: 'float',
      get(this: Item, v: { num: number[] }) {
        v.num[0] = this.gain;
      },
      async set(this: Item, v: { num: number[] }) {
        this.gain = v.num[0];
        if (this.gain === -1) {
          throw new Error('gain rejected');
        }
      }
    }
  ];
}

class Host {
  items = [new Item(1), new Item(2)];
  static props = [
    {
      name: 'items',
      type: 'object_array',
      readonly: true,
      options: { objectTypes: [Item] },
      get(this: Host, value: { object: Item[] }) {
        value.object = this.items;
      }
    }
  ];
}

const update = (properties: object, index?: number[]) => ({
  property_name: 'items',
  value: { properties, index }
});

test('invalid nested fields and later invalid updates invoke no setters', async () => {
  const host = new Host();
  const setter = jest.spyOn(Item.props[0], 'set');
  try {
    expect(await applyPropertyUpdates(host, 'node', [update({ gain: 3, missing: 4 })])).toMatch(/missing/);
    expect(await applyPropertyUpdates(host, 'node', [update({ gain: 4 }), update({ gain: 5 }, [2])])).toMatch(
      /no element/
    );
    expect(setter).not.toHaveBeenCalled();
  } finally {
    setter.mockRestore();
  }
});

test('an async setter that mutates then throws rolls back all affected elements', async () => {
  const host = new Host();
  const err = await applyPropertyUpdates(host, 'node', [update({ gain: 4 }), update({ gain: -1 }, [1])]);
  expect(err).toMatch(/gain rejected/);
  expect(host.items.map((i) => i.gain)).toEqual([1, 2]);
});

test('read-only array elements retain identity and only selected elements change', async () => {
  const host = new Host();
  const item = host.items[1];
  expect(await applyPropertyUpdates(host, 'node', [update({ gain: 5 }, [1])])).toBeNull();
  expect(host.items[1]).toBe(item);
  expect(host.items.map((i) => i.gain)).toEqual([1, 5]);
});

test('failure to save restores the material value', async () => {
  const item = new Item(4);
  const err = await applyPropertyUpdates(
    item,
    'material',
    [{ property_name: 'gain', value: 5 }],
    async () => {
      throw new Error('save failed');
    }
  );
  expect(err).toMatch(/save failed/);
  expect(item.gain).toBe(4);
});
