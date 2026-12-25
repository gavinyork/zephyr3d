// Runtime checks through the play tools. The harness calls them directly by
// name (tools/call), whether or not the agent under test could see them.

export class PlayUnavailable extends Error {}

export async function hasPlayTools(ed) {
  const catalog = await ed.catalog();
  return catalog.some((tool) => tool.name === 'play_start');
}

// Starts the saved scene in step mode, runs fn(play), and always stops.
export async function withPlay(ed, scenePath, fn) {
  if (!(await hasPlayTools(ed))) {
    throw new PlayUnavailable('the editor has no play tools');
  }
  const started = await ed.call('play_start', { scene: scenePath, mode: 'step', timeout_ms: 90000 });
  if (started.isError || started.data?.err) {
    throw new Error(`play_start failed: ${started.data?.err ?? started.text}`.slice(0, 400));
  }
  try {
    return await fn({
      started: started.data,
      step: async (args) => ed.must('play_step', args),
      input: async (events) => ed.must('play_input', { events }),
      // Every node with one of the names or ids: { nodes, missing }
      query: async (names) => ed.must('play_query', { nodes: names }),
      // Presses a key for one frame
      press: async (code) => {
        await ed.must('play_input', { events: [{ type: 'key_down', code }] });
        await ed.must('play_step', { frames: 1 });
        await ed.must('play_input', { events: [{ type: 'key_up', code }] });
      },
      node: async (name) => {
        const result = await ed.must('play_query', { nodes: [name] });
        const node = result.nodes?.[0];
        if (!node) {
          throw new Error(`"${name}" is not in the running scene`);
        }
        return node;
      },
      errors: async () => {
        const logs = await ed.must('play_logs', { level: 'error', limit: 5 });
        return { count: logs.error_count ?? 0, first: logs.entries?.[0]?.message ?? '' };
      }
    });
  } finally {
    await ed.call('play_stop', {});
  }
}

// Signed rotation angle about +Y, in degrees, that takes q0 to q1, and how
// closely the rotation axis follows Y (1 = pure yaw).
export function yawDelta(q0, q1) {
  // r = q1 * conj(q0)
  const [ax, ay, az, aw] = q1;
  const [bx, by, bz, bw] = [-q0[0], -q0[1], -q0[2], q0[3]];
  const r = [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz
  ];
  const sinHalf = Math.hypot(r[0], r[1], r[2]);
  const axisAlignment = sinHalf > 1e-6 ? Math.abs(r[1]) / sinHalf : 1;
  let angle = (2 * Math.atan2(r[1], r[3]) * 180) / Math.PI;
  if (angle > 180) {
    angle -= 360;
  } else if (angle < -180) {
    angle += 360;
  }
  return { angle, axisAlignment };
}

export function sub(a, b) {
  return a.map((v, i) => v - b[i]);
}
