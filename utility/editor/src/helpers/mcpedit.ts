/**
 * Editing tools of the editor MCP bridge that work on the editor rather than on one kind of node:
 * the undo history (undo, redo, listing it, grouping a batch of calls into one step), duplicating
 * nodes, the selection and focusing the view.
 */
import type { SceneNode } from '@zephyr3d/scene';
import { Vector3 } from '@zephyr3d/base';
import type { SceneController } from '../controllers/scenecontroller';
import type { Command } from '../core/command';
import { CompositeCommand } from '../core/command';
import { NodeCreateCommand } from '../commands/scenecommands';
import { eventBus } from '../core/eventbus';
import { findMcpNode, mcpNodeId } from './mcpnodeid';

const MAX_HISTORY_STEPS = 100;

function describeCommand(command: Command<any>) {
  return command.getDesc() || command.constructor.name.replace(/Command$/, '');
}

function historyEntry(command: Command<any> | null) {
  return command ? { desc: describeCommand(command), origin: command.origin } : null;
}

function noScene() {
  return 'No scene is currently opened; create or open a scene first';
}

/**
 * Undoes (or redoes) up to `steps` entries of the undo history. Stops before an entry made in the
 * editor UI unless include_user_edits is set, so an agent rolls back its own work only.
 */
export async function stepHistory(controller: SceneController | null, params: any, redo: boolean) {
  const commands = controller?.view?.cmdManager;
  if (!commands || !controller?.model?.scene) {
    return { done: [], err: noScene() };
  }
  if (commands.openGroup !== null) {
    return {
      done: [],
      err: `A batch is still running (${commands.openGroup}); undo and redo wait until it ends`
    };
  }
  const steps = Number.isInteger(params.steps) ? Math.min(Math.max(params.steps, 1), MAX_HISTORY_STEPS) : 1;
  const includeUser = params.include_user_edits === true;
  const done: string[] = [];
  let stoppedAt: { desc: string; origin: string; reason: string } | null = null;
  let err: string | null = null;
  for (let i = 0; i < steps; i++) {
    const next = redo ? commands.getRedoCommand() : commands.getUndoCommand();
    if (!next) {
      break;
    }
    if (next.origin !== 'agent' && !includeUser) {
      stoppedAt = {
        desc: describeCommand(next),
        origin: next.origin,
        reason: `the next step was made in the editor UI; pass include_user_edits: true to ${redo ? 'redo' : 'undo'} it as well`
      };
      break;
    }
    try {
      const command = redo ? await commands.redo() : await commands.undo();
      if (!command) {
        break;
      }
      done.push(describeCommand(command));
    } catch (e) {
      err = `${redo ? 'Redo' : 'Undo'} of "${describeCommand(next)}" failed: ${e}`;
      break;
    }
  }
  if (done.length > 0) {
    eventBus.dispatchEvent('scene_changed');
    eventBus.dispatchEvent('refresh_properties');
  }
  return {
    done,
    stopped_at: stoppedAt,
    next_undo: historyEntry(commands.getUndoCommand()),
    next_redo: historyEntry(commands.getRedoCommand()),
    err
  };
}

/** The undo history, newest first: what each step did, who made it and whether it is undone */
export function listHistory(controller: SceneController | null, params: any) {
  const commands = controller?.view?.cmdManager;
  if (!commands || !controller?.model?.scene) {
    return { entries: [], err: noScene() };
  }
  const limit = Number.isInteger(params.limit) ? Math.min(Math.max(params.limit, 1), 200) : 20;
  const history = commands.history();
  const entries = history
    .map((entry, index) => ({ index, ...entry }))
    .reverse()
    .slice(0, limit);
  return {
    total: history.length,
    undoable: history.filter((entry) => entry.done).length,
    redoable: history.filter((entry) => !entry.done).length,
    entries,
    batch_running: commands.openGroup,
    err: null
  };
}

// The group a batch opened; closed (committed) if the MCP server disconnects mid-batch
let agentGroup: { controller: SceneController; token: number } | null = null;

/** Starts collecting the commands of a batch into one undo step */
export function beginHistoryGroup(controller: SceneController | null, params: any) {
  const commands = controller?.view?.cmdManager;
  if (!controller || !commands || !controller.model?.scene) {
    return { group: null, err: noScene() };
  }
  const label = typeof params.label === 'string' && params.label.trim() ? params.label.trim() : 'Batch';
  try {
    const token = commands.beginGroup(label);
    agentGroup = { controller, token };
    return { group: token, err: null };
  } catch (e) {
    return { group: null, err: `${e}` };
  }
}

/** Ends a batch: commit keeps its commands as one undo step, otherwise they are undone */
export async function endHistoryGroup(controller: SceneController | null, params: any) {
  const commands = controller?.view?.cmdManager;
  const token = Number(params.group);
  if (agentGroup?.token === token) {
    agentGroup = null;
  }
  if (!commands) {
    return { count: 0, err: 'Scene module is not active; the batch was dropped' };
  }
  const commit = params.commit !== false;
  try {
    const count = await commands.endGroup(token, commit);
    if (count < 0) {
      return {
        count: 0,
        err: 'The batch had already ended: the undo history was cleared while it ran (a scene was opened, created or restored)'
      };
    }
    if (count > 0 && !commit) {
      eventBus.dispatchEvent('scene_changed');
      eventBus.dispatchEvent('refresh_properties');
    }
    return { count, err: null };
  } catch (e) {
    return { count: 0, err: `Rolling the batch back failed: ${e}` };
  }
}

/** Keeps what a batch did when the MCP server went away before ending it */
export function closeHistoryGroupOnDisconnect() {
  const group = agentGroup;
  agentGroup = null;
  if (group) {
    void group.controller.view?.cmdManager.endGroup(group.token, true);
  }
}

function hasTerrain(node: SceneNode) {
  let found = false;
  node.iterate((child) => {
    found ||= child.isClipmapTerrain();
    return found;
  });
  return found;
}

function parseVector3(value: unknown, fallback: Vector3): Vector3 | null {
  if (value === undefined) {
    return fallback;
  }
  if (!Array.isArray(value) || value.length !== 3 || value.some((item) => typeof item !== 'number')) {
    return null;
  }
  return new Vector3(value[0], value[1], value[2]);
}

/**
 * Copies a node with its children, scripts, physics and animations, `count` times, copy k moved
 * by k times `offset` in its parent's space. All copies are one undo step.
 */
export async function duplicateNode(controller: SceneController | null, params: any) {
  const scene = controller?.model?.scene ?? null;
  if (!controller || !scene) {
    return { nodes: [], err: noScene() };
  }
  const id = typeof params.id === 'string' ? params.id.trim() : '';
  const node = id ? findMcpNode(scene, id) : null;
  if (!node) {
    return { nodes: [], err: id ? `Scene node not found by id: ${id}` : 'node_duplicate requires `id`' };
  }
  if (node === scene.rootNode) {
    return { nodes: [], err: 'The root node cannot be duplicated' };
  }
  if (hasTerrain(node)) {
    return { nodes: [], err: 'Terrain cannot be duplicated' };
  }
  const count = params.count === undefined ? 1 : Number(params.count);
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    return { nodes: [], err: '`count` must be an integer from 1 to 100' };
  }
  const offset = parseVector3(params.offset, new Vector3(1, 0, 0));
  if (!offset) {
    return { nodes: [], err: '`offset` must be an array of 3 numbers [x, y, z]' };
  }
  const name = node.name || node.constructor.name;
  const copies = Array.from(
    { length: count },
    (_, i) =>
      new NodeCreateCommand(scene, `Duplicate ${name}`, async () => {
        const copy = await node.clone();
        if (copy) {
          copy.position.set(Vector3.add(node.position, Vector3.scale(offset, i + 1)));
        }
        return copy;
      })
  );
  const created =
    copies.length === 1
      ? [await controller.view.cmdManager.execute(copies[0])]
      : ((await controller.view.cmdManager.execute(
          new CompositeCommand(`Duplicate ${name} x${count}`, copies)
        )) as SceneNode[]);
  eventBus.dispatchEvent('scene_changed');
  return {
    nodes: created.map((copy) => ({ id: mcpNodeId(copy), name: copy.name })),
    err: null
  };
}

/** Sets, extends or trims the selection in the hierarchy, as clicking nodes there does */
export function selectNodes(controller: SceneController | null, params: any) {
  const scene = controller?.model?.scene ?? null;
  if (!controller || !scene) {
    return { selected: [], err: noScene() };
  }
  const mode = typeof params.mode === 'string' ? params.mode : 'set';
  if (mode !== 'set' && mode !== 'add' && mode !== 'remove') {
    return { selected: [], err: '`mode` must be one of set, add, remove' };
  }
  const ids: unknown[] = Array.isArray(params.ids) ? params.ids : [];
  const nodes: SceneNode[] = [];
  for (const id of ids) {
    const node = typeof id === 'string' ? findMcpNode(scene, id.trim()) : null;
    if (!node) {
      return { selected: [], err: `Scene node not found by id: ${String(id)}` };
    }
    nodes.push(node);
  }
  const view = controller.view;
  const current = view.getSelectedSceneNodes();
  const next =
    mode === 'set'
      ? nodes
      : mode === 'add'
        ? [...current, ...nodes.filter((node) => !current.includes(node))]
        : current.filter((node) => !nodes.includes(node));
  view.selectSceneNodes(next);
  return { selected: view.getSelectedSceneNodes().map((node) => mcpNodeId(node)), err: null };
}

/**
 * Flies the editor camera to frame the given nodes (the selection when none are given), as the
 * focus button does, and resolves once it has arrived
 */
export async function focusNodes(controller: SceneController | null, params: any) {
  const scene = controller?.model?.scene ?? null;
  if (!controller || !scene) {
    return { focused: [], err: noScene() };
  }
  const view = controller.view;
  let nodes: SceneNode[];
  if (Array.isArray(params.ids) && params.ids.length > 0) {
    nodes = [];
    for (const id of params.ids as unknown[]) {
      const node = typeof id === 'string' ? findMcpNode(scene, id.trim()) : null;
      if (!node) {
        return { focused: [], err: `Scene node not found by id: ${String(id)}` };
      }
      nodes.push(node);
    }
  } else {
    nodes = view.getSelectedSceneNodes();
    if (nodes.length === 0) {
      return { focused: [], err: 'Nothing is selected; pass `ids`, or select nodes with editor_select' };
    }
  }
  const camera = scene.mainCamera;
  if (!camera) {
    return { focused: [], err: 'The scene has no camera' };
  }
  view.lookAtNodes(camera, nodes);
  const deadline = performance.now() + 5000;
  while (view.cameraAnimating && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return { focused: nodes.map((node) => mcpNodeId(node)), err: null };
}
