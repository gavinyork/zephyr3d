// Scene inspection helpers for task verification. They only use public MCP
// tools, so a verifier sees the scene the same way an agent does.

export async function walkScene(ed, { maxNodes = 4000 } = {}) {
  const root = await ed.must('scene_get_root_node');
  const rootId = root.node?.id ?? root.id;
  const nodes = [];
  const byId = new Map();
  const queue = [{ id: rootId, parentId: null, depth: 0 }];
  while (queue.length && nodes.length < maxNodes) {
    const current = queue.shift();
    const children = await ed.must('node_get_children', { parent: current.id });
    for (const child of children.sub_nodes ?? children.subNodes ?? []) {
      const info = await ed.call('node_get_class', { id: child.id });
      const node = {
        id: child.id,
        name: child.name ?? '',
        className: info.data?.node_class ?? null,
        parentId: current.id === rootId ? null : current.id,
        depth: current.depth + 1
      };
      nodes.push(node);
      byId.set(node.id, node);
      queue.push({ id: child.id, parentId: node.id, depth: node.depth });
    }
  }
  const descendants = (id) => nodes.filter((node) => isDescendant(byId, node, id));
  return { rootId, nodes, byId, descendants, named: (name) => nodes.filter((node) => node.name === name) };
}

function isDescendant(byId, node, ancestorId) {
  let current = node;
  while (current?.parentId) {
    if (current.parentId === ancestorId) {
      return true;
    }
    current = byId.get(current.parentId);
  }
  return false;
}

export async function worldBounds(ed, id) {
  const result = await ed.call('node_get_world_bounds', { id });
  return result.data?.bounds ?? null;
}

export function unionBounds(list) {
  const valid = list.filter(Boolean);
  if (!valid.length) {
    return null;
  }
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const bounds of valid) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], bounds.min[i]);
      max[i] = Math.max(max[i], bounds.max[i]);
    }
  }
  return { min, max, size: max.map((v, i) => v - min[i]), center: max.map((v, i) => (v + min[i]) / 2) };
}

export async function localTransform(ed, id) {
  const result = await ed.call('node_get_local_transform', { id });
  return result.data?.transform ?? null;
}

// Quaternions are [x, y, z, w].
export function quatMul(a, b) {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz
  ];
}

export function quatRotate(q, v) {
  const [x, y, z, w] = q;
  const [vx, vy, vz] = v;
  // t = 2 * cross(q.xyz, v); v' = v + w * t + cross(q.xyz, t)
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  return [vx + w * tx + (y * tz - z * ty), vy + w * ty + (z * tx - x * tz), vz + w * tz + (x * ty - y * tx)];
}

export async function worldRotation(ed, scene, id) {
  let rotation = [0, 0, 0, 1];
  let current = scene.byId.get(id);
  while (current) {
    const transform = await localTransform(ed, current.id);
    rotation = quatMul(transform?.rotation ?? [0, 0, 0, 1], rotation);
    current = current.parentId ? scene.byId.get(current.parentId) : null;
  }
  return rotation;
}

// World position of a node: its parents' transforms applied to its local position
export async function worldPosition(ed, scene, id) {
  let position = null;
  let current = scene.byId.get(id);
  while (current) {
    const transform = await localTransform(ed, current.id);
    if (!transform) {
      return null;
    }
    const scale = transform.scale ?? [1, 1, 1];
    const local = position ? position.map((v, i) => v * scale[i]) : [0, 0, 0];
    const rotated = quatRotate(transform.rotation ?? [0, 0, 0, 1], local);
    position = rotated.map((v, i) => v + (transform.position?.[i] ?? 0));
    current = current.parentId ? scene.byId.get(current.parentId) : null;
  }
  return position;
}

export async function nodeProperties(ed, id, names) {
  const result = await ed.call('node_get_properties', { id, properties: names });
  if (result.isError || result.data?.err || !Array.isArray(result.data?.values)) {
    return null;
  }
  return Object.fromEntries(names.map((name, i) => [name, result.data.values[i]]));
}

export async function scriptAttachments(ed, id) {
  const result = await ed.call('script_list_attachments', { target: 'node', node_id: id });
  return result.data?.attachments ?? [];
}

export async function scriptErrors(ed, scriptPath) {
  const result = await ed.call('script_diagnostics', { path: scriptPath });
  if (result.isError || result.data?.err) {
    return { count: null, detail: result.data?.err ?? result.text };
  }
  const errors = (result.data?.diagnostics ?? []).filter((d) => d.severity === 'error');
  return {
    count: result.data?.summary?.error_count ?? errors.length,
    detail: errors
      .slice(0, 3)
      .map((d) => `${d.start_line_number}:${d.start_column} ${d.message}`)
      .join('; ')
  };
}

export function fmt(value, digits = 2) {
  if (Array.isArray(value)) {
    return `[${value.map((v) => fmt(v, digits)).join(', ')}]`;
  }
  return typeof value === 'number' ? value.toFixed(digits) : String(value);
}
