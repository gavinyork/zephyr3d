import { GraphNode, River, RiverControlPoint, RiverSpline, Water, type SceneNode } from '../../../scene';
import type { RoadHandleMode } from '../../../scene';
import { defineProps, type SerializableClass } from '../types';

/** @internal */
export function getRiverControlPointClass(): SerializableClass {
  return {
    ctor: RiverControlPoint,
    name: 'RiverControlPoint',
    getProps() {
      return defineProps([
        {
          name: 'Position',
          description:
            'Position of the point in the space of the river course; its height is the water level here',
          type: 'vec3',
          default: [0, 0, 0],
          get(this: RiverControlPoint, value) {
            value.num[0] = this.position.x;
            value.num[1] = this.position.y;
            value.num[2] = this.position.z;
          },
          set(this: RiverControlPoint, value) {
            this.position = this.position.clone().setXYZ(value.num[0], value.num[1], value.num[2]);
          }
        },
        {
          name: 'Width',
          description: 'River width at this point in meters, bank to bank; 0 uses the width of the course',
          type: 'float',
          default: 0,
          options: { minValue: 0, maxValue: 200 },
          get(this: RiverControlPoint, value) {
            value.num[0] = this.width;
          },
          set(this: RiverControlPoint, value) {
            this.width = value.num[0];
          }
        },
        {
          name: 'HandleMode',
          description:
            'Auto shapes the curve through the neighboring points; Aligned and Free use the handles below, Free can make a corner',
          type: 'string',
          default: 'auto',
          options: {
            enum: { labels: ['Auto', 'Aligned', 'Free'], values: ['auto', 'aligned', 'free'] }
          },
          get(this: RiverControlPoint, value) {
            value.str[0] = this.handleMode;
          },
          set(this: RiverControlPoint, value) {
            const mode = value.str[0];
            this.handleMode = mode === 'aligned' || mode === 'free' ? (mode as RoadHandleMode) : 'auto';
          }
        },
        {
          name: 'InHandle',
          description: 'Incoming handle relative to the point',
          type: 'vec3',
          default: [0, 0, 0],
          isHidden(this: RiverControlPoint) {
            return this.handleMode === 'auto';
          },
          get(this: RiverControlPoint, value) {
            value.num[0] = this.inHandle.x;
            value.num[1] = this.inHandle.y;
            value.num[2] = this.inHandle.z;
          },
          set(this: RiverControlPoint, value) {
            this.inHandle = this.inHandle.clone().setXYZ(value.num[0], value.num[1], value.num[2]);
          }
        },
        {
          name: 'OutHandle',
          description: 'Outgoing handle relative to the point',
          type: 'vec3',
          default: [0, 0, 0],
          isHidden(this: RiverControlPoint) {
            return this.handleMode === 'auto';
          },
          get(this: RiverControlPoint, value) {
            value.num[0] = this.outHandle.x;
            value.num[1] = this.outHandle.y;
            value.num[2] = this.outHandle.z;
          },
          set(this: RiverControlPoint, value) {
            this.outHandle = this.outHandle.clone().setXYZ(value.num[0], value.num[1], value.num[2]);
          }
        }
      ]);
    }
  };
}

/** @internal */
export function getRiverSplineClass(): SerializableClass {
  return {
    ctor: RiverSpline,
    name: 'RiverSpline',
    parent: GraphNode,
    createFunc(ctx: SceneNode) {
      const node = new RiverSpline(ctx.scene!);
      node.parent = ctx;
      return { obj: node };
    },
    getProps() {
      return defineProps([
        {
          name: 'Points',
          description:
            'Control points the center line of the course passes through, from the source downstream; their heights are the water level',
          type: 'object_array',
          default: [],
          options: {
            objectTypes: [RiverControlPoint],
            elementLabel: 'Point'
          },
          isNullable() {
            return false;
          },
          get(this: RiverSpline, value) {
            value.object = [];
            for (let i = 0; i < this.numPoints; i++) {
              value.object.push(this.getPoint(i));
            }
          },
          set(this: RiverSpline, value) {
            this.setPoints(
              ((value.object ?? []) as unknown[]).filter(
                (p): p is RiverControlPoint => p instanceof RiverControlPoint
              )
            );
          },
          create() {
            return new RiverControlPoint();
          },
          add(this: RiverSpline, value, index) {
            const point = value?.object?.[0];
            this.insertPoint(point instanceof RiverControlPoint ? point : new RiverControlPoint(), index);
          },
          delete(this: RiverSpline, index) {
            this.removePoint(index);
          }
        },
        {
          name: 'Length',
          description: 'Length of the center line in meters',
          type: 'float',
          readonly: true,
          isPersistent() {
            return false;
          },
          get(this: RiverSpline, value) {
            value.num[0] = this.length;
          }
        },
        {
          name: 'Width',
          description: 'River width in meters, bank to bank, at points whose own width is 0',
          type: 'float',
          default: 3,
          options: { minValue: 0.1, maxValue: 200 },
          get(this: RiverSpline, value) {
            value.num[0] = this.width;
          },
          set(this: RiverSpline, value) {
            this.width = value.num[0];
          }
        }
      ]);
    }
  };
}

/** @internal */
export function getRiverClass(): SerializableClass {
  return {
    ctor: River,
    name: 'River',
    parent: Water,
    createFunc(ctx: SceneNode) {
      const node = new River(ctx.scene!);
      node.parent = ctx;
      return { obj: node };
    },
    getProps() {
      return defineProps([
        {
          name: 'MeshSpacing',
          description:
            'Distance in meters between the vertices of the river surface, along the river and across it. The waves show no finer detail than this',
          type: 'float',
          default: 0.5,
          options: { minValue: 0.1, maxValue: 10 },
          get(this: River, value) {
            value.num[0] = this.meshSpacing;
          },
          set(this: River, value) {
            this.meshSpacing = value.num[0];
          }
        },
        {
          name: 'BankOverlap',
          description:
            'How far in meters the river surface reaches past the width of the river on each side, under the banks, so the waterline is where the terrain rises out of the water',
          type: 'float',
          default: 1,
          options: { minValue: 0, maxValue: 20 },
          get(this: River, value) {
            value.num[0] = this.bankOverlap;
          },
          set(this: River, value) {
            this.bankOverlap = value.num[0];
          }
        }
      ]);
    }
  };
}
