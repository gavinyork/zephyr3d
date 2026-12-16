import { GraphNode, River, RiverControlPoint, RiverSpline, Water, type SceneNode } from '../../../scene';
import type { RoadHandleMode } from '../../../scene';
import { defineProps, type SerializableClass } from '../types';
import type { ResourceManager } from '../manager';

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
          description: 'River width at this point in meters, bank to bank; 0 for the width the flow gives',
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
          name: 'Depth',
          description: 'Mean depth of the water at this point in meters; 0 for the depth the flow gives',
          type: 'float',
          default: 0,
          options: { minValue: 0, maxValue: 50 },
          get(this: RiverControlPoint, value) {
            value.num[0] = this.depth;
          },
          set(this: RiverControlPoint, value) {
            this.depth = value.num[0];
          }
        },
        {
          name: 'Speed',
          description:
            'Mean speed of the water at this point in meters per second, which sets the depth the flow passes at; 0 for the speed the flow gives. Not used where Depth is set',
          type: 'float',
          default: 0,
          options: { minValue: 0, maxValue: 20 },
          get(this: RiverControlPoint, value) {
            value.num[0] = this.speed;
          },
          set(this: RiverControlPoint, value) {
            this.speed = value.num[0];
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
          name: 'SourceFlow',
          description:
            'Flow at the source in cubic meters per second; the width, depth and speed of the course follow from it, and its flow is added to the outlet downstream of where it joins',
          type: 'float',
          default: 0.5,
          options: { minValue: 0.001, maxValue: 1000 },
          get(this: RiverSpline, value) {
            value.num[0] = this.sourceFlow;
          },
          set(this: RiverSpline, value) {
            this.sourceFlow = value.num[0];
          }
        },
        {
          name: 'Outlet',
          description:
            'The course of the same river this one flows into, empty for none. The last point is meant to lie on the center line of the outlet, and is taken at the water level of the outlet there',
          type: 'string',
          default: '',
          options: { sceneNode: { kind: 'node' } },
          get(this: RiverSpline, value) {
            value.str[0] = this.outletId;
          },
          set(this: RiverSpline, value) {
            this.outletId = value.str[0] ?? '';
          }
        }
      ]);
    }
  };
}

/** @internal */
export function getRiverClass(manager: ResourceManager): SerializableClass {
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
        },
        {
          name: 'WidthCoefficient',
          description:
            'Width in meters of a course carrying 1 cubic meter per second; the width grows with the square root of the flow. Larger for broad, shallow streams',
          type: 'float',
          default: 3,
          options: { minValue: 0.01, maxValue: 100 },
          get(this: River, value) {
            value.num[0] = this.widthCoefficient;
          },
          set(this: River, value) {
            this.widthCoefficient = value.num[0];
          }
        },
        {
          name: 'Roughness',
          description:
            "Manning's roughness of the bed, which with the slope sets how deep and fast the water runs: about 0.03 for a clean channel, 0.05 for a stony stream",
          type: 'float',
          default: 0.04,
          options: { minValue: 0.005, maxValue: 0.2 },
          get(this: River, value) {
            value.num[0] = this.roughness;
          },
          set(this: River, value) {
            this.roughness = value.num[0];
          }
        },
        {
          name: 'MaxSlope',
          description:
            'Steepest slope of the water surface that fitting the profile keeps to, 0.1 for 10%. Ground falling faster is where the river would need a fall',
          type: 'float',
          default: 0.1,
          options: { minValue: 0.001, maxValue: 1 },
          get(this: River, value) {
            value.num[0] = this.maxSlope;
          },
          set(this: River, value) {
            this.maxSlope = value.num[0];
          }
        },
        {
          name: 'FlowPeriod',
          description:
            'Seconds each of the two phases of the flowing waves slides downstream before it is set back: longer stretches the waves further where the water speeds up or turns, shorter shows the fade between the phases more often',
          type: 'float',
          default: 2,
          options: { minValue: 0.1, maxValue: 20 },
          get(this: River, value) {
            value.num[0] = this.flowPeriod;
          },
          set(this: River, value) {
            this.flowPeriod = value.num[0];
          }
        },
        {
          name: 'FlowEdgeSpeed',
          description:
            'Speed of the water at the banks as a fraction of that at the center line, the mean across kept: lower flows faster midstream and slower along the banks, and shears the flowing waves more there, bending them into chevrons in fast, narrow streams; 1 flows alike across',
          type: 'float',
          default: 0.6,
          options: { minValue: 0, maxValue: 1 },
          get(this: River, value) {
            value.num[0] = this.flowEdgeSpeed;
          },
          set(this: River, value) {
            this.flowEdgeSpeed = value.num[0];
          }
        },
        {
          name: 'WhitewaterFoam',
          description:
            'Scale of the foam where the water runs rapid: none up to a Froude number of 1, all of it from 2; 0 for none',
          type: 'float',
          default: 1,
          options: { minValue: 0, maxValue: 4 },
          get(this: River, value) {
            value.num[0] = this.whitewaterFoam;
          },
          set(this: River, value) {
            this.whitewaterFoam = value.num[0];
          }
        },
        {
          name: 'ConfluenceFoam',
          description:
            "Scale of the foam along the line where a tributary's water mixes with its outlet's; 0 for none",
          type: 'float',
          default: 1,
          options: { minValue: 0, maxValue: 4 },
          get(this: River, value) {
            value.num[0] = this.confluenceFoam;
          },
          set(this: River, value) {
            this.confluenceFoam = value.num[0];
          }
        },
        {
          name: 'ObstacleFoam',
          description:
            "Scale of the foam where the water drives against rocks and other static geometry standing in it, found in the scene's signed distance field (WebGPU, with the scene field on); 0 for none",
          type: 'float',
          default: 1,
          options: { minValue: 0, maxValue: 4 },
          get(this: River, value) {
            value.num[0] = this.obstacleFoam;
          },
          set(this: River, value) {
            this.obstacleFoam = value.num[0];
          }
        },
        {
          name: 'TerrainBase',
          description: 'The terrain before the river was fitted into it, kept by the editor',
          type: 'embedded',
          default: null,
          phase: 1,
          isHidden() {
            return true;
          },
          get(this: River, value) {
            // Without a base no path, so nothing is written (not isPersistent, which would skip
            // loading it too)
            value.str[0] = this.terrainBase ? `assets/.embedded.dir/${this.persistentId}-riverbase.bin` : '';
            value.object[0] = Promise.resolve(this.terrainBase);
          },
          async set(this: River, value) {
            if (!value.str[0]) {
              return;
            }
            const data = await manager.readEmbeddedFile(value.str[0]).catch(() => null);
            if (!data) {
              console.error(`Load river terrain base failed: ${value.str[0]}`);
              return;
            }
            this.terrainBase = data;
          }
        }
      ]);
    }
  };
}
