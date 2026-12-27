import type { BaseLight } from '../../../scene/light';
import { DirectionalLight, PointLight, PunctualLight, RectLight, SpotLight } from '../../../scene/light';
import { defineProps, type PropertyAccessor, type SerializableClass } from '../types';
import type { Nullable } from '@zephyr3d/base';
import { AABB, degree2radian, radian2degree, Vector3, Vector4 } from '@zephyr3d/base';
import { SceneNode } from '../../../scene';
import type { ShadowMode } from '../../../shadow';
import { ShadowMapper } from '../../../shadow/shadowmapper';

/**
 * An entry of a directional light's static or dynamic shadow caster list as edited and saved. It
 * holds the id the entry had when it was read, so a list read before a change puts the old ids
 * back; setting it on an entry read from the light also writes the light's list.
 *
 * @internal
 */
export class ShadowCasterNode {
  /** The light whose list the entry was read from, null for one made on its own */
  readonly host: Nullable<PunctualLight>;
  readonly dynamic: boolean;
  readonly index: number;
  private _nodeId: string;
  constructor(host: Nullable<PunctualLight> = null, dynamic = false, index = -1) {
    this.host = host;
    this.dynamic = dynamic;
    this.index = index;
    this._nodeId = host ? (getShadowCasterIds(host, dynamic)[index] ?? '') : '';
  }
  get nodeId(): string {
    return this._nodeId;
  }
  set nodeId(id: string) {
    this._nodeId = id;
    if (this.host) {
      const ids = [...getShadowCasterIds(this.host, this.dynamic)];
      if (this.index >= 0 && this.index < ids.length) {
        ids[this.index] = id;
        setShadowCasterIds(this.host, this.dynamic, ids);
      }
    }
  }
}

function getShadowCasterIds(light: PunctualLight, dynamic: boolean) {
  return dynamic ? light.shadow.dynamicCasterNodeIds : light.shadow.staticCasterNodeIds;
}

function setShadowCasterIds(light: PunctualLight, dynamic: boolean, ids: string[]) {
  if (dynamic) {
    light.shadow.dynamicCasterNodeIds = ids;
  } else {
    light.shadow.staticCasterNodeIds = ids;
  }
}

function shadowCasterListProperty(
  name: string,
  description: string,
  dynamic: boolean
): PropertyAccessor<PunctualLight, 'DUMMY'> {
  return {
    name,
    description,
    type: 'object_array',
    phase: 1,
    default: [],
    options: {
      objectTypes: [ShadowCasterNode],
      inlineObjectArray: true,
      elementLabel: 'Caster'
    },
    isNullable() {
      return false;
    },
    get(this: PunctualLight, value) {
      value.object = getShadowCasterIds(this, dynamic).map(
        (_id, index) => new ShadowCasterNode(this, dynamic, index)
      );
    },
    set(this: PunctualLight, value) {
      const ids = ((value.object ?? []) as unknown[])
        .filter((item): item is ShadowCasterNode => item instanceof ShadowCasterNode)
        .map((item) => item.nodeId);
      setShadowCasterIds(this, dynamic, ids);
    },
    create() {
      return new ShadowCasterNode();
    },
    add(this: PunctualLight, value, index) {
      const ids = [...getShadowCasterIds(this, dynamic)];
      const item = value?.object?.[0];
      const at = Math.max(0, Math.min(index ?? ids.length, ids.length));
      ids.splice(at, 0, item instanceof ShadowCasterNode ? item.nodeId : '');
      setShadowCasterIds(this, dynamic, ids);
    },
    delete(this: PunctualLight, index) {
      const ids = [...getShadowCasterIds(this, dynamic)];
      if (index >= 0 && index < ids.length) {
        ids.splice(index, 1);
        setShadowCasterIds(this, dynamic, ids);
      }
    },
    isValid(this: PunctualLight) {
      return !!this.castShadow && this.isDirectionLight();
    }
  };
}

/** @internal */
export function getShadowCasterNodeClass(): SerializableClass {
  return {
    ctor: ShadowCasterNode,
    name: 'ShadowCasterNode',
    noTitle: true,
    getProps() {
      return defineProps([
        {
          name: 'Node',
          description: 'The object; the meshes under it count too',
          type: 'string',
          default: '',
          options: { sceneNode: { kind: 'node' } },
          get(this: ShadowCasterNode, value) {
            value.str[0] = this.nodeId;
          },
          set(this: ShadowCasterNode, value) {
            this.nodeId = value.str[0] ?? '';
          }
        }
      ]);
    }
  };
}

/** @internal */
export function getPunctualLightClass(): SerializableClass {
  return {
    ctor: PunctualLight,
    parent: SceneNode,
    name: 'PunctualLight',
    getProps() {
      return defineProps([
        {
          name: 'Color',
          description: 'Light color',
          type: 'rgb',
          default: [1, 1, 1],
          options: {
            animatable: true
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.color.x;
            value.num[1] = this.color.y;
            value.num[2] = this.color.z;
          },
          set(this: PunctualLight, value) {
            this.color = new Vector4(value.num[0], value.num[1], value.num[2], 1);
          }
        },
        {
          name: 'Intensity',
          description: 'Light intensity',
          type: 'float',
          default: 1,
          options: {
            animatable: true,
            minValue: 0,
            maxValue: 100
          },
          get(this: BaseLight, value) {
            value.num[0] = this.intensity;
          },
          set(this: BaseLight, value) {
            this.intensity = value.num[0];
          },
          isHidden(this: BaseLight) {
            return this.scene?.lightingMode === 'physical';
          }
        },
        {
          name: 'Transmission',
          description: 'If true, this light lights subsurface materials from behind. Requires CastShadow',
          type: 'bool',
          phase: 0,
          default: false,
          get(this: PunctualLight, value) {
            value.bool[0] = this.transmission;
          },
          set(this: PunctualLight, value) {
            this.transmission = value.bool[0];
          }
        },
        {
          name: 'CastShadow',
          description: 'if true, the light cast shadows',
          type: 'bool',
          phase: 0,
          default: false,
          get(this: PunctualLight, value) {
            value.bool[0] = this.castShadow;
          },
          set(this: PunctualLight, value) {
            this.castShadow = value.bool[0];
          }
        },
        {
          name: 'ShadowType',
          description: 'Which type of shadow this light product',
          type: 'string',
          phase: 1,
          default: 'hard',
          options: {
            enum: {
              labels: [
                'Hard',
                'PCF',
                'PCSS',
                'VSM',
                'ESM',
                // Fractional occlusion through hair rather than a binary blocked
                // test. WebGPU only, and only meaningful with hair in the scene.
                'DOM (hair)',
                'PCF-OPT (deprecated)',
                'PCF-PD (deprecated)'
              ],
              values: ['hard', 'pcf', 'pcss', 'vsm', 'esm', 'dom', 'pcf-opt', 'pcf-pd']
            }
          },
          get(this: PunctualLight, value) {
            value.str[0] = this.shadow.mode;
          },
          set(this: PunctualLight, value) {
            this.shadow.mode = value.str[0] as ShadowMode;
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow;
          }
        },
        {
          name: 'ShadowDistance',
          description: 'Maximum shadow distance',
          type: 'float',
          phase: 1,
          default: 2000,
          options: {
            minValue: 0,
            maxValue: 5000
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.shadowDistance;
          },
          set(this: PunctualLight, value) {
            this.shadow.shadowDistance = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow;
          }
        },
        {
          name: 'ShadowMapSize',
          description: 'Shadow map resolution',
          phase: 1,
          type: 'int',
          default: 1024,
          options: {
            enum: {
              labels: ['128x128', '256x256', '512x512', '1024x1024', '2048x2048', '4096x4096'],
              values: [128, 256, 512, 1024, 2048, 4096]
            }
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.shadowMapSize;
          },
          set(this: PunctualLight, value) {
            this.shadow.shadowMapSize = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow;
          }
        },
        {
          name: 'ShadowRegion',
          description: 'World space AABB, objects inside this AABB can cast shadows',
          phase: 1,
          type: 'object',
          default: null,
          options: {
            edit: 'aabb',
            objectTypes: [AABB]
          },
          isNullable() {
            return true;
          },
          create(this: PunctualLight) {
            const aabb = new AABB();
            aabb.beginExtend();
            this.scene!.rootNode.iterate((child) => {
              if (child.isMesh() || child.isClipmapTerrain() || child.isHair()) {
                if (child.castShadow) {
                  const bbox = child.getWorldBoundingVolume()!.toAABB();
                  aabb.extend(bbox.minPoint);
                  aabb.extend(bbox.maxPoint);
                }
              }
            });
            if (!aabb.isValid()) {
              aabb.minPoint.setXYZ(-1, -1, -1);
              aabb.maxPoint.setXYZ(1, 1, 1);
            }
            return aabb;
          },
          get(this: PunctualLight, value) {
            value.object[0] = this.shadow.shadowRegion.manualRegion;
          },
          set(this: PunctualLight, value) {
            this.shadow.shadowRegion.setRegion(value.object[0] as AABB);
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.isDirectionLight();
          }
        },
        {
          name: 'ShadowRegionLimit',
          description:
            'World space AABB the shadow region never grows past; keeps objects that leave the scene from spreading the shadow map thin',
          phase: 1,
          type: 'object',
          default: null,
          options: {
            edit: 'aabb',
            objectTypes: [AABB]
          },
          isNullable() {
            return true;
          },
          create(this: PunctualLight) {
            const box = this.scene?.boundingBox;
            return box?.isValid() ? new AABB(box) : new AABB(new Vector3(-1, -1, -1), new Vector3(1, 1, 1));
          },
          get(this: PunctualLight, value) {
            value.object[0] = this.shadow.shadowRegion.limit;
          },
          set(this: PunctualLight, value) {
            this.shadow.shadowRegion.setLimit(value.object[0] as AABB);
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.isDirectionLight();
          }
        },
        shadowCasterListProperty(
          'ShadowStaticCasters',
          'Objects that stay put, such as the ground, walls and buildings. Together with the dynamic casters they set the area the shadow covers, so the smaller it is the sharper the shadows; leave both empty to cover the whole scene. The meshes under an object count too',
          false
        ),
        shadowCasterListProperty(
          'ShadowDynamicCasters',
          'Objects that move, such as characters and physics props; the shadow area follows them. Set ShadowRegionLimit too, so one that falls out of the level does not blur every shadow',
          true
        ),
        {
          name: 'ShadowDepthBias',
          description:
            'Keeps surfaces from shadowing themselves in stripes. Too small leaves stripes; too large lifts the shadows off where objects touch the ground. For directional lights it is in shadow map texels, 2.5 by default; for the others a fraction of the shadow depth range, 0.003 by default',
          type: 'float',
          phase: 1,
          default: 0.5,
          options: {
            minValue: 0,
            maxValue: 5
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.depthBias;
          },
          set(this: PunctualLight, value) {
            this.shadow.depthBias = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow;
          }
        },
        {
          name: 'ShadowNormalBias',
          description: 'Shadow normal bias',
          type: 'float',
          phase: 1,
          default: 0.2,
          options: {
            minValue: 0,
            maxValue: 5
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.normalBias;
          },
          set(this: PunctualLight, value) {
            this.shadow.normalBias = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow;
          }
        },
        {
          name: 'ShadowNearClip',
          description: 'Near clip distance for shadow camera',
          type: 'float',
          phase: 1,
          getDefaultValue(this: PunctualLight) {
            return ShadowMapper.getDefaultNearClip(this);
          },
          options: {
            minValue: 0.01,
            maxValue: 10
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.nearClip;
          },
          set(this: PunctualLight, value) {
            this.shadow.nearClip = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && !this.isDirectionLight();
          }
        },
        {
          name: 'ShadowStrength',
          description: 'Shadow strength, 0 means disabled and 1 means full effect',
          type: 'float',
          phase: 1,
          default: 1,
          options: {
            minValue: 0,
            maxValue: 1
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.shadowStrength;
          },
          set(this: PunctualLight, value) {
            this.shadow.shadowStrength = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow;
          }
        },
        {
          name: 'ShadowCascades',
          description: 'Cascade count for CSM',
          type: 'int',
          phase: 1,
          default: 1,
          options: {
            minValue: 1,
            maxValue: 4
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.numShadowCascades;
          },
          set(this: PunctualLight, value) {
            this.shadow.numShadowCascades = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow;
          }
        },
        {
          name: 'ShadowCascadeTransition',
          description:
            'How far each cascade reaches into the next one, as a fraction of its length. Over that band the two blend, so the shadow does not turn abruptly softer and blurrier along a line at the split; 0 switches abruptly. Not for the PCSS shadow type',
          type: 'float',
          // After the cascade count and the shadow type, which decide whether it applies
          phase: 2,
          default: 0.1,
          options: {
            minValue: 0,
            maxValue: 0.3
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.cascadeTransition;
          },
          set(this: PunctualLight, value) {
            this.shadow.cascadeTransition = value.num[0];
          },
          isValid(this: PunctualLight) {
            return (
              !!this.castShadow &&
              this.isDirectionLight() &&
              this.shadow.numShadowCascades > 1 &&
              this.shadow.mode !== 'pcss'
            );
          }
        },
        {
          name: 'ShadowCaching',
          description:
            "If true, shadows are kept from frame to frame and drawn again only where something moved or changed and where the view moves to, so they cost much less; they look the same. Turning the light, changing the camera's field of view, or a Shadow Region that keeps changing draws them all again. Only for the Hard or PCF shadow types",
          type: 'bool',
          // After the shadow type, which decides whether it applies
          phase: 2,
          default: false,
          get(this: PunctualLight, value) {
            value.bool[0] = this.shadow.shadowCaching;
          },
          set(this: PunctualLight, value) {
            this.shadow.shadowCaching = value.bool[0];
          },
          isValid(this: PunctualLight) {
            const mode = this.shadow.mode;
            return (
              !!this.castShadow &&
              this.isDirectionLight() &&
              (mode === 'hard' || mode === 'pcf' || mode === 'pcf-opt' || mode === 'pcf-pd')
            );
          }
        },
        {
          name: 'ShadowDepth16',
          description:
            'If true, the shadow map stores depth with 16 bits instead of 32: it takes half the memory and draws and caches faster. Shadows may then show striped self-shadowing or float slightly off the surfaces casting them; raising Shadow Depth Bias hides that',
          type: 'bool',
          phase: 1,
          default: false,
          get(this: PunctualLight, value) {
            value.bool[0] = this.shadow.depth16;
          },
          set(this: PunctualLight, value) {
            this.shadow.depth16 = value.bool[0];
          },
          isValid(this: PunctualLight) {
            const mode = this.shadow.mode;
            return !!this.castShadow && mode !== 'vsm' && mode !== 'esm';
          }
        },
        {
          name: 'ContactShadowLength',
          description:
            'Adds sharp, short shadows where objects touch or sit close to each other, such as feet on the ground or small surface details. Larger values stretch these shadows further from the contact point. 0 turns them off',
          type: 'float',
          phase: 1,
          default: 0,
          options: {
            minValue: 0,
            maxValue: 0.1
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.contactShadowLength;
          },
          set(this: PunctualLight, value) {
            this.contactShadowLength = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow;
          }
        },
        {
          name: 'ContactShadowLengthInWS',
          description:
            'If true, the contact shadow length is a fixed world-space distance, so nearby and distant objects get equally long contact shadows. If false, the length follows screen size and distant contact shadows reach further',
          type: 'bool',
          phase: 1,
          default: false,
          get(this: PunctualLight, value) {
            value.bool[0] = this.contactShadowLengthInWS;
          },
          set(this: PunctualLight, value) {
            this.contactShadowLengthInWS = value.bool[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow;
          }
        },
        {
          name: 'ContactShadowIntensity',
          description: 'Darkness of the contact shadows, 0 is invisible and 1 is fully dark',
          type: 'float',
          phase: 1,
          default: 1,
          options: {
            minValue: 0,
            maxValue: 1
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.contactShadowCastingIntensity;
          },
          set(this: PunctualLight, value) {
            this.contactShadowCastingIntensity = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow;
          }
        },
        {
          name: 'VolumetricScatteringIntensity',
          description:
            'How bright this light looks in volumetric fog, as glow and light shafts. 0 leaves the light out of the fog',
          type: 'float',
          default: 1,
          options: { minValue: 0, maxValue: 10 },
          get(this: PunctualLight, value) {
            value.num[0] = this.volumetricScatteringIntensity;
          },
          set(this: PunctualLight, value) {
            this.volumetricScatteringIntensity = value.num[0];
          },
          isValid(this: PunctualLight) {
            // Only the directional light lights the volumetric fog so far
            return this.isDirectionLight();
          }
        },
        {
          name: 'DOMLayerDistance',
          description:
            'Depth spanned by the deep opacity map layers, in world units along the light. Set it to roughly the thickness of the hair',
          phase: 2,
          type: 'float',
          default: 0.25,
          options: { minValue: 0.0001, maxValue: 10 },
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.domLayerDistance;
          },
          set(this: PunctualLight, value) {
            this.shadow.domLayerDistance = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'dom';
          }
        },
        {
          name: 'DOMDensity',
          description:
            'How strongly accumulated hair coverage attenuates light. Raise it to darken the interior of a groom without moving the layers',
          phase: 2,
          type: 'float',
          default: 1,
          options: { minValue: 0, maxValue: 16 },
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.domDensity;
          },
          set(this: PunctualLight, value) {
            this.shadow.domDensity = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'dom';
          }
        },
        {
          name: 'DOMFilterSize',
          description: 'Width of the deep opacity map sampling kernel, in texels',
          phase: 2,
          type: 'int',
          default: 5,
          options: {
            enum: {
              labels: ['1x1 (off)', '3x3', '5x5', '7x7'],
              values: [1, 3, 5, 7]
            }
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.domFilterSize;
          },
          set(this: PunctualLight, value) {
            this.shadow.domFilterSize = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'dom';
          }
        },
        {
          name: 'PCFKernelSize',
          description: 'Kernel size for PCF shadow',
          phase: 2,
          type: 'int',
          default: 5,
          options: {
            enum: {
              labels: ['3x3', '5x5', '7x7'],
              values: [3, 5, 7]
            }
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.pcfKernelSize;
          },
          set(this: PunctualLight, value) {
            this.shadow.pcfKernelSize = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && (this.shadow.mode === 'pcf' || this.shadow.mode === 'pcf-opt');
          }
        },
        {
          name: 'PCSSLightRadius',
          description: 'Light radius for PCSS shadow',
          type: 'float',
          phase: 2,
          options: {
            minValue: 0,
            maxValue: 64
          },
          default: 8,
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.pcssLightRadius;
          },
          set(this: PunctualLight, value) {
            this.shadow.pcssLightRadius = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'pcss';
          }
        },
        {
          name: 'PCSSBlockerSampleCount',
          description: 'Blocker search sample count for PCSS shadow',
          type: 'int',
          phase: 2,
          options: {
            minValue: 1,
            maxValue: 64
          },
          default: 24,
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.pcssBlockerSampleCount;
          },
          set(this: PunctualLight, value) {
            this.shadow.pcssBlockerSampleCount = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'pcss';
          }
        },
        {
          name: 'PCSSFilterSampleCount',
          description: 'Filter sample count for PCSS shadow',
          type: 'int',
          phase: 2,
          options: {
            minValue: 1,
            maxValue: 64
          },
          default: 32,
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.pcssFilterSampleCount;
          },
          set(this: PunctualLight, value) {
            this.shadow.pcssFilterSampleCount = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'pcss';
          }
        },
        {
          name: 'PCSSMaxFilterRadius',
          description: 'Maximum filter radius for PCSS shadow',
          type: 'float',
          phase: 2,
          options: {
            minValue: 1,
            maxValue: 128
          },
          default: 32,
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.pcssMaxFilterRadius;
          },
          set(this: PunctualLight, value) {
            this.shadow.pcssMaxFilterRadius = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'pcss';
          }
        },
        {
          name: 'PCSSTemporalJitter',
          description: 'If true, rotate PCSS sampling pattern over frames for TAA accumulation',
          type: 'bool',
          phase: 2,
          default: true,
          get(this: PunctualLight, value) {
            value.bool[0] = this.shadow.pcssTemporalJitter;
          },
          set(this: PunctualLight, value) {
            this.shadow.pcssTemporalJitter = value.bool[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'pcss';
          }
        },
        {
          name: 'VSMBlurKernelSize',
          description: 'Blur kernel size of VSM shadow',
          type: 'int',
          phase: 2,
          options: {
            minValue: 1,
            maxValue: 33
          },
          default: 5,
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.vsmBlurKernelSize;
          },
          set(this: PunctualLight, value) {
            this.shadow.vsmBlurKernelSize = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'vsm';
          }
        },
        {
          name: 'VSMBlurRadius',
          description: 'Blur radius for VSM shadow',
          type: 'float',
          phase: 2,
          options: {
            minValue: 0,
            maxValue: 32
          },
          default: 4,
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.vsmBlurRadius;
          },
          set(this: PunctualLight, value) {
            this.shadow.vsmBlurRadius = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'vsm';
          }
        },
        {
          name: 'VSMDarkness',
          description: 'Darkness for VSM shadow',
          type: 'float',
          phase: 2,
          options: {
            minValue: 0,
            maxValue: 1
          },
          default: 0.5,
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.vsmDarkness;
          },
          set(this: PunctualLight, value) {
            this.shadow.vsmDarkness = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'vsm';
          }
        },
        {
          name: 'ESMDepthScale',
          description: 'Depth scale value for ESM shadow',
          type: 'float',
          phase: 2,
          options: {
            minValue: 1,
            maxValue: 2000
          },
          default: 200,
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.esmDepthScale;
          },
          set(this: PunctualLight, value) {
            this.shadow.esmDepthScale = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'esm';
          }
        },
        {
          name: 'ESMBlur',
          description: 'If true, enable bluring for ESM shadow',
          type: 'bool',
          phase: 2,
          default: true,
          get(this: PunctualLight, value) {
            value.bool[0] = this.shadow.esmBlur;
          },
          set(this: PunctualLight, value) {
            this.shadow.esmBlur = value.bool[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'esm';
          }
        },
        {
          name: 'ESMLogSpaceBlur',
          description: 'If true, enable log space bluring for ESM shadow',
          type: 'bool',
          phase: 2,
          default: true,
          get(this: PunctualLight, value) {
            value.bool[0] = this.shadow.esmLogSpace;
          },
          set(this: PunctualLight, value) {
            this.shadow.esmLogSpace = value.bool[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'esm';
          }
        },
        {
          name: 'ESMBlurKernelSize',
          description: 'Blur kernel size for ESM shadow',
          type: 'int',
          phase: 2,
          default: 5,
          options: {
            minValue: 1,
            maxValue: 33
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.esmBlurKernelSize;
          },
          set(this: PunctualLight, value) {
            this.shadow.esmBlurKernelSize = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'esm' && this.shadow.esmBlur;
          }
        },
        {
          name: 'ESMBlurRadius',
          description: 'Blur radius for ESM shadow',
          type: 'float',
          phase: 2,
          default: 4,
          options: {
            minValue: 0,
            maxValue: 32
          },
          get(this: PunctualLight, value) {
            value.num[0] = this.shadow.esmBlurRadius;
          },
          set(this: PunctualLight, value) {
            this.shadow.esmBlurRadius = value.num[0];
          },
          isValid(this: PunctualLight) {
            return !!this.castShadow && this.shadow.mode === 'esm' && this.shadow.esmBlur;
          }
        }
      ]);
    }
  };
}

/** @internal */
export function getDirectionalLightClass(): SerializableClass {
  return {
    ctor: DirectionalLight,
    name: 'DirectionalLight',
    parent: PunctualLight,
    createFunc(ctx: SceneNode) {
      const node = new DirectionalLight(ctx.scene!);
      node.parent = ctx;
      return { obj: node };
    },
    getProps() {
      return defineProps([
        {
          name: 'Illuminance',
          description: 'Physical illuminance in lux',
          type: 'float',
          default: 100000,
          options: {
            label: 'Illuminance (lux)',
            animatable: true,
            minValue: 0,
            group: 'Physical'
          },
          get(this: DirectionalLight, value) {
            value.num[0] = this.illuminance;
          },
          set(this: DirectionalLight, value) {
            this.illuminance = value.num[0];
          },
          isHidden(this: DirectionalLight) {
            return this.scene?.lightingMode !== 'physical';
          }
        },
        {
          name: 'SunLight',
          description: 'If true, this light will act as sun light and affect sky atmosphere rendering',
          type: 'bool',
          default: false,
          get(this: DirectionalLight, value) {
            value.bool[0] = this.sunLight;
          },
          set(this: DirectionalLight, value) {
            this.sunLight = value.bool[0];
          }
        },
        {
          name: 'CastVolumetricShadow',
          description:
            'If true, objects and clouds that shade this light also block it in the volumetric fog, showing light shafts through gaps; if false the fog is lit evenly, which is cheaper',
          type: 'bool',
          default: true,
          get(this: DirectionalLight, value) {
            value.bool[0] = this.castVolumetricShadow;
          },
          set(this: DirectionalLight, value) {
            this.castVolumetricShadow = value.bool[0];
          }
        },
        {
          name: 'CastCloudShadows',
          description:
            'If true and this is the sun light, the volumetric clouds cast moving shadows on the scene',
          type: 'bool',
          default: false,
          options: {
            group: 'CloudShadow'
          },
          get(this: DirectionalLight, value) {
            value.bool[0] = this.castCloudShadows;
          },
          set(this: DirectionalLight, value) {
            this.castCloudShadows = value.bool[0];
          }
        },
        {
          name: 'CloudShadowExtent',
          description:
            'Size of the area around the camera that gets cloud shadows; smaller gives sharper cloud shadows, larger reaches farther',
          type: 'float',
          default: 150000,
          options: {
            label: 'Extent',
            group: 'CloudShadow',
            minValue: 1000,
            maxValue: 500000
          },
          get(this: DirectionalLight, value) {
            value.num[0] = this.cloudShadowExtent;
          },
          set(this: DirectionalLight, value) {
            this.cloudShadowExtent = value.num[0];
          },
          isHidden(this: DirectionalLight) {
            return !this.castCloudShadows;
          }
        },
        {
          name: 'CloudShadowStrength',
          description: 'How dark the cloud shadows get under thick clouds',
          type: 'float',
          default: 1,
          options: {
            label: 'Strength',
            group: 'CloudShadow',
            minValue: 0,
            maxValue: 4
          },
          get(this: DirectionalLight, value) {
            value.num[0] = this.cloudShadowStrength;
          },
          set(this: DirectionalLight, value) {
            this.cloudShadowStrength = value.num[0];
          },
          isHidden(this: DirectionalLight) {
            return !this.castCloudShadows;
          }
        },
        {
          name: 'CloudShadowOnSurfaceStrength',
          description: 'How much the cloud shadows darken the ground and objects',
          type: 'float',
          default: 1,
          options: {
            label: 'OnSurfaceStrength',
            group: 'CloudShadow',
            minValue: 0,
            maxValue: 1
          },
          get(this: DirectionalLight, value) {
            value.num[0] = this.cloudShadowOnSurfaceStrength;
          },
          set(this: DirectionalLight, value) {
            this.cloudShadowOnSurfaceStrength = value.num[0];
          },
          isHidden(this: DirectionalLight) {
            return !this.castCloudShadows;
          }
        },
        {
          name: 'CloudShadowOnAtmosphereStrength',
          description: 'How much the cloud shadows darken the sky and the haze, making light shafts',
          type: 'float',
          default: 1,
          options: {
            label: 'OnAtmosphereStrength',
            group: 'CloudShadow',
            minValue: 0,
            maxValue: 1
          },
          get(this: DirectionalLight, value) {
            value.num[0] = this.cloudShadowOnAtmosphereStrength;
          },
          set(this: DirectionalLight, value) {
            this.cloudShadowOnAtmosphereStrength = value.num[0];
          },
          isHidden(this: DirectionalLight) {
            return !this.castCloudShadows;
          }
        },
        {
          name: 'CloudShadowMapResolutionScale',
          description: 'Sharper cloud shadow edges at a higher cost',
          type: 'float',
          default: 0.5,
          options: {
            label: 'ResolutionScale',
            group: 'CloudShadow',
            minValue: 0.25,
            maxValue: 8
          },
          get(this: DirectionalLight, value) {
            value.num[0] = this.cloudShadowMapResolutionScale;
          },
          set(this: DirectionalLight, value) {
            this.cloudShadowMapResolutionScale = value.num[0];
          },
          isHidden(this: DirectionalLight) {
            return !this.castCloudShadows;
          }
        },
        {
          name: 'CloudShadowRaySampleCountScale',
          description: 'Smoother cloud shadows through thick clouds at a higher cost',
          type: 'float',
          default: 1,
          options: {
            label: 'RaySampleCountScale',
            group: 'CloudShadow',
            minValue: 0.25,
            maxValue: 8
          },
          get(this: DirectionalLight, value) {
            value.num[0] = this.cloudShadowRaySampleCountScale;
          },
          set(this: DirectionalLight, value) {
            this.cloudShadowRaySampleCountScale = value.num[0];
          },
          isHidden(this: DirectionalLight) {
            return !this.castCloudShadows;
          }
        },
        {
          name: 'CloudShadowDepthBias',
          description:
            'Moves the start of the cloud shadows along the sunlight, to lift them off cloud bases that look too dark',
          type: 'float',
          default: 0,
          options: {
            label: 'DepthBias',
            group: 'CloudShadow',
            minValue: -1000,
            maxValue: 1000
          },
          get(this: DirectionalLight, value) {
            value.num[0] = this.cloudShadowDepthBias;
          },
          set(this: DirectionalLight, value) {
            this.cloudShadowDepthBias = value.num[0];
          },
          isHidden(this: DirectionalLight) {
            return !this.castCloudShadows;
          }
        }
      ]);
    }
  };
}

/** @internal */
export function getPointLightClass(): SerializableClass {
  return {
    ctor: PointLight,
    name: 'PointLight',
    parent: PunctualLight,
    createFunc(ctx: SceneNode) {
      const node = new PointLight(ctx.scene!);
      node.parent = ctx;
      return { obj: node };
    },
    getProps() {
      return defineProps([
        {
          // Storage only, never shown: candela is the unit the shader consumes and the only one
          // safe to persist, but LuminousPower below is the single field authors edit.
          name: 'LuminousIntensity',
          description: 'Physical luminous intensity in candela',
          type: 'float',
          default: 100,
          options: {
            minValue: 0
          },
          get(this: PointLight, value) {
            value.num[0] = this.luminousIntensity;
          },
          set(this: PointLight, value) {
            this.luminousIntensity = value.num[0];
          },
          isHidden: () => true
        },
        {
          // The authored field. Non-persistent because LuminousIntensity above is the value of
          // record -- saving both would put the same quantity in the scene file twice.
          name: 'LuminousPower',
          description: 'Physical luminous flux in lumen (4pi x candela)',
          type: 'float',
          options: {
            label: 'Luminous power (lm)',
            animatable: true,
            minValue: 0,
            group: 'Physical'
          },
          isPersistent: () => false,
          get(this: PointLight, value) {
            value.num[0] = this.luminousPower;
          },
          set(this: PointLight, value) {
            this.luminousPower = value.num[0];
          },
          isHidden(this: PointLight) {
            return this.scene?.lightingMode !== 'physical';
          }
        },
        {
          name: 'Range',
          description:
            'Light influence radius in world units. 0 auto-derives it from the physical intensity.',
          type: 'float',
          default: 10,
          options: {
            animatable: true,
            minValue: 0
          },
          get(this: PointLight, value) {
            value.num[0] = this.range;
          },
          set(this: PointLight, value) {
            this.range = value.num[0];
          }
        },
        {
          name: 'DiffuseScale',
          description: 'Diffuse light intensity multiplier',
          type: 'float',
          default: 1,
          options: {
            animatable: true,
            minValue: 0,
            maxValue: 10
          },
          get(this: PointLight, value) {
            value.num[0] = this.diffuseScale;
          },
          set(this: PointLight, value) {
            this.diffuseScale = value.num[0];
          }
        },
        {
          name: 'SpecularScale',
          description: 'Specular light intensity multiplier',
          type: 'float',
          default: 1,
          options: {
            animatable: true,
            minValue: 0,
            maxValue: 10
          },
          get(this: PointLight, value) {
            value.num[0] = this.specularScale;
          },
          set(this: PointLight, value) {
            this.specularScale = value.num[0];
          }
        },
        {
          name: 'SourceRadius',
          description: 'Apparent radius of the light source for soft shadows and highlights',
          type: 'float',
          default: 0,
          options: {
            animatable: true,
            minValue: 0,
            maxValue: 100
          },
          get(this: PointLight, value) {
            value.num[0] = this.sourceRadius;
          },
          set(this: PointLight, value) {
            this.sourceRadius = value.num[0];
          }
        }
      ]);
    }
  };
}

/** @internal */
export function getSpotLightClass(): SerializableClass {
  return {
    ctor: SpotLight,
    name: 'SpotLight',
    parent: PunctualLight,
    createFunc(ctx: SceneNode) {
      const node = new SpotLight(ctx.scene!);
      node.parent = ctx;
      return { obj: node };
    },
    getProps() {
      return defineProps([
        {
          // Storage only, never shown. Persisting candela is also required for correctness here:
          // the lumen conversion depends on the outer cone angle, which is a separate property
          // applied later in this list, so a persisted lumen value would be converted back against
          // the constructor's default angle on load -- silently changing the brightness of every
          // spot light whose cone is not 45 degrees.
          name: 'LuminousIntensity',
          description: 'Physical luminous intensity in candela',
          type: 'float',
          default: 1000,
          options: {
            minValue: 0
          },
          get(this: SpotLight, value) {
            value.num[0] = this.luminousIntensity;
          },
          set(this: SpotLight, value) {
            this.luminousIntensity = value.num[0];
          },
          isHidden: () => true
        },
        {
          // The authored field. See LuminousIntensity above for why it is not the persisted one.
          name: 'LuminousPower',
          description: 'Physical luminous flux in lumen (2pi(1-cos(outer)) x candela)',
          type: 'float',
          options: {
            label: 'Luminous power (lm)',
            animatable: true,
            minValue: 0,
            group: 'Physical'
          },
          isPersistent: () => false,
          get(this: SpotLight, value) {
            value.num[0] = this.luminousPower;
          },
          set(this: SpotLight, value) {
            this.luminousPower = value.num[0];
          },
          isHidden(this: SpotLight) {
            return this.scene?.lightingMode !== 'physical';
          }
        },
        {
          name: 'Range',
          description:
            'Light influence radius in world units. 0 auto-derives it from the physical intensity.',
          type: 'float',
          default: 10,
          options: {
            animatable: true,
            minValue: 0
          },
          get(this: SpotLight, value) {
            value.num[0] = this.range;
          },
          set(this: SpotLight, value) {
            this.range = value.num[0];
          }
        },
        {
          name: 'BeamAngle',
          description: 'Beam angle of cone',
          type: 'float',
          default: 90,
          options: {
            animatable: true,
            minValue: 0,
            maxValue: 180
          },
          get(this: SpotLight, value) {
            value.num[0] = radian2degree(Math.acos(this.cutoff) * 2);
          },
          set(this: SpotLight, value) {
            this.cutoff = Math.cos(degree2radian(value.num[0]) * 0.5);
          },
          isHidden(this: SpotLight) {
            return this.scene?.lightingMode === 'physical';
          }
        },
        {
          name: 'PhysicalInnerConeAngle',
          description: 'Physical inner cone half-angle in degrees',
          type: 'float',
          default: 22.5,
          options: {
            animatable: true,
            minValue: 0,
            maxValue: 90
          },
          get(this: SpotLight, value) {
            value.num[0] = radian2degree(this.innerConeAngle);
          },
          set(this: SpotLight, value) {
            this.innerConeAngle = degree2radian(value.num[0]);
          },
          isHidden(this: SpotLight) {
            return this.scene?.lightingMode !== 'physical';
          }
        },
        {
          name: 'PhysicalOuterConeAngle',
          description: 'Physical outer cone half-angle in degrees',
          type: 'float',
          default: 45,
          options: {
            animatable: true,
            minValue: 0.01,
            maxValue: 90
          },
          get(this: SpotLight, value) {
            value.num[0] = radian2degree(this.outerConeAngle);
          },
          set(this: SpotLight, value) {
            this.outerConeAngle = degree2radian(value.num[0]);
          },
          isHidden(this: SpotLight) {
            return this.scene?.lightingMode !== 'physical';
          }
        }
      ]);
    }
  };
}

/** @internal */
export function getRectLightClass(): SerializableClass {
  return {
    ctor: RectLight,
    name: 'RectLight',
    parent: PunctualLight,
    createFunc(ctx: SceneNode) {
      const node = new RectLight(ctx.scene!);
      node.parent = ctx;
      return { obj: node };
    },
    getProps() {
      return defineProps([
        {
          name: 'Luminance',
          description: 'Physical luminance in candela per square meter (nit)',
          type: 'float',
          default: 100,
          options: {
            label: 'Luminance (nit)',
            animatable: true,
            minValue: 0,
            group: 'Physical'
          },
          get(this: RectLight, value) {
            value.num[0] = this.luminance;
          },
          set(this: RectLight, value) {
            this.luminance = value.num[0];
          },
          isHidden(this: RectLight) {
            return this.scene?.lightingMode !== 'physical';
          }
        },
        {
          name: 'Range',
          description: 'How far the light reaches, in world units; 0 derives it from the brightness and size',
          type: 'float',
          default: 10,
          options: {
            animatable: true,
            minValue: 0
          },
          get(this: RectLight, value) {
            value.num[0] = this.range;
          },
          set(this: RectLight, value) {
            this.range = value.num[0];
          }
        },
        {
          name: 'Width',
          description: 'Width of the light',
          type: 'float',
          default: 1,
          options: {
            animatable: true,
            minValue: 0,
            maxValue: 1000
          },
          get(this: RectLight, value) {
            value.num[0] = this.width;
          },
          set(this: RectLight, value) {
            this.width = value.num[0];
          }
        },
        {
          name: 'Height',
          description: 'Height of the light',
          type: 'float',
          default: 1,
          options: {
            animatable: true,
            minValue: 0,
            maxValue: 1000
          },
          get(this: RectLight, value) {
            value.num[0] = this.height;
          },
          set(this: RectLight, value) {
            this.height = value.num[0];
          }
        }
      ]);
    }
  };
}
