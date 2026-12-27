import type { Quaternion, Vector3 } from '@zephyr3d/base';
import { tryGetApp } from '../../app/api';
import type { SceneNode } from '../../scene/scene_node';
import type { PropertyAccessor, PropertyValue } from './types';

type DrivenEntry = {
  owners: Set<object>;
  authored: number[];
  restore: (values: number[]) => void;
};

const drivenProperties = new WeakMap<object, Map<string, DrivenEntry>>();

/**
 * Persistent property names of the local transform of a scene node, as keys of driven properties.
 *
 * @public
 */
export const NODE_POSITION_KEY = 'Position';
/** {@inheritDoc NODE_POSITION_KEY} */
export const NODE_ROTATION_KEY = 'QuatRotation';
/** {@inheritDoc NODE_POSITION_KEY} */
export const NODE_SCALE_KEY = 'Scale';

/**
 * Starts driving a property of an object at runtime: an animation, a simulation or a solver
 * that writes it on its own from now on.
 *
 * The value the property holds when the first owner starts driving it is kept as its authored
 * value, which is what gets saved for it while it is driven, so what the driver writes never
 * ends up in scenes or prefabs. Owners after the first only count.
 *
 * @param target - Object that owns the property.
 * @param key - Name of the persistent property.
 * @param owner - Whatever drives the property; the same owner counts once.
 * @param capture - Reads the current value of the property.
 * @param restore - Writes a value back to the property, used to put the authored value back
 *   when the last owner stops driving it in the editor.
 *
 * @public
 */
export function acquireDrivenProperty(
  target: object,
  key: string,
  owner: object,
  capture: () => number[],
  restore: (values: number[]) => void
) {
  let props = drivenProperties.get(target);
  if (!props) {
    props = new Map();
    drivenProperties.set(target, props);
  }
  let entry = props.get(key);
  if (!entry) {
    entry = { owners: new Set(), authored: capture(), restore };
    props.set(key, entry);
  }
  entry.owners.add(owner);
}

/**
 * Stops driving a property of an object.
 *
 * When the last owner lets go, the editor writes the authored value back, so stopping an
 * animation preview or removing a simulation leaves the object as it was authored. Outside the
 * editor the property keeps whatever the driver last wrote.
 *
 * @param target - Object that owns the property.
 * @param key - Name of the persistent property.
 * @param owner - The owner that started driving it.
 *
 * @public
 */
export function releaseDrivenProperty(target: object, key: string, owner: object) {
  const props = drivenProperties.get(target);
  const entry = props?.get(key);
  if (!entry || !entry.owners.delete(owner) || entry.owners.size > 0) {
    return;
  }
  props!.delete(key);
  if (props!.size === 0) {
    drivenProperties.delete(target);
  }
  if (tryGetApp()?.editorMode === 'editor') {
    entry.restore(entry.authored);
  }
}

/**
 * Whether a property of an object is driven at runtime.
 *
 * @public
 */
export function isPropertyDriven(target: object, key: string): boolean {
  return !!drivenProperties.get(target)?.has(key);
}

/**
 * The authored value of a driven property, or null when the property is not driven and its
 * current value is the authored one.
 *
 * @public
 */
export function getAuthoredPropertyValue(target: object, key: string): number[] | null {
  return drivenProperties.get(target)?.get(key)?.authored ?? null;
}

/**
 * Changes the authored value of a driven property, as editing or loading it does. Does nothing
 * when the property is not driven.
 *
 * @returns Whether the property is driven.
 *
 * @public
 */
export function setAuthoredPropertyValue(target: object, key: string, values: ArrayLike<number>): boolean {
  const entry = drivenProperties.get(target)?.get(key);
  if (!entry) {
    return false;
  }
  const authored = entry.authored;
  for (let i = 0; i < authored.length && i < values.length; i++) {
    authored[i] = values[i];
  }
  return true;
}

/**
 * The part of a node transform saved under a persistent property name, or null for any other
 * name.
 *
 * @public
 */
export function getNodeTransformChannels(
  key: string
): { position?: boolean; rotation?: boolean; scale?: boolean } | null {
  return key === NODE_POSITION_KEY
    ? { position: true }
    : key === NODE_ROTATION_KEY
      ? { rotation: true }
      : key === NODE_SCALE_KEY
        ? { scale: true }
        : null;
}

/**
 * Makes an edit of a property through its accessor change what the property is authored as
 * when it is driven, so the edit is what gets saved. Call it after the accessor has set the
 * value; does nothing when the property is not driven.
 *
 * @param target - Object that owns the property.
 * @param prop - The property that was edited.
 * @param value - The value it was set to.
 *
 * @public
 */
export function setAuthoredFromEdit(target: object, prop: PropertyAccessor, value: PropertyValue) {
  const key = prop.drivenKey ?? prop.name;
  if (!isPropertyDriven(target, key)) {
    return;
  }
  const channels = prop.drivenKey ? getNodeTransformChannels(key) : null;
  if (channels) {
    // Another view of a part of the transform: take that part as the edit left it
    const node = target as SceneNode;
    setAuthoredPropertyValue(
      target,
      key,
      channels.position ? node.position : channels.rotation ? node.rotation : node.scale
    );
  } else if (value.num) {
    setAuthoredPropertyValue(target, key, value.num);
  }
}

function vec3Values(v: Vector3) {
  return [v.x, v.y, v.z];
}

function quatValues(q: Quaternion) {
  return [q.x, q.y, q.z, q.w];
}

/**
 * Starts driving parts of the local transform of a scene node.
 *
 * @param node - Node whose transform is driven.
 * @param owner - Whatever drives it.
 * @param channels - The parts it writes.
 *
 * @public
 */
export function acquireNodeTransform(
  node: SceneNode,
  owner: object,
  channels: { position?: boolean; rotation?: boolean; scale?: boolean }
) {
  if (channels.position) {
    acquireDrivenProperty(
      node,
      NODE_POSITION_KEY,
      owner,
      () => vec3Values(node.position),
      (v) => node.position.setXYZ(v[0], v[1], v[2])
    );
  }
  if (channels.rotation) {
    acquireDrivenProperty(
      node,
      NODE_ROTATION_KEY,
      owner,
      () => quatValues(node.rotation),
      (v) => node.rotation.setXYZW(v[0], v[1], v[2], v[3])
    );
  }
  if (channels.scale) {
    acquireDrivenProperty(
      node,
      NODE_SCALE_KEY,
      owner,
      () => vec3Values(node.scale),
      (v) => node.scale.setXYZ(v[0], v[1], v[2])
    );
  }
}

/**
 * Stops driving parts of the local transform of a scene node.
 *
 * @param node - Node whose transform was driven.
 * @param owner - The owner that started driving it.
 * @param channels - The parts it wrote.
 *
 * @public
 */
export function releaseNodeTransform(
  node: SceneNode,
  owner: object,
  channels: { position?: boolean; rotation?: boolean; scale?: boolean }
) {
  if (channels.position) {
    releaseDrivenProperty(node, NODE_POSITION_KEY, owner);
  }
  if (channels.rotation) {
    releaseDrivenProperty(node, NODE_ROTATION_KEY, owner);
  }
  if (channels.scale) {
    releaseDrivenProperty(node, NODE_SCALE_KEY, owner);
  }
}
