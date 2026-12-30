import type { GenericConstructor } from '@zephyr3d/base';
import { Observable } from '@zephyr3d/base';
import type { MeshMaterial } from '@zephyr3d/scene';

type EventBusEventMap = {
  error: [msg: string];
  resize: [width: number, height: number];
  update: [frameElapsed: number];
  scene_changed: [];
  refresh_properties: [];
  shortcut: [key: string];
  project_closed: [uuid: string];
  project_opened: [uuid: string];
  switch_module: [name: string, ...args: any[]];
  input_event: [ev: Event, type: string];
  scene_add_asset: [asset: string];
  workspace_drag_start: [type: string, data: any];
  workspace_drag_end: [type: string, data: any];
  workspace_drag_drop: [type: string, data: any, x: number, y: number];
  workspace_dragging: [type: string, data: any, x: number, y: number];
  external_dragenter: [ev: DragEvent];
  external_dragleave: [ev: DragEvent];
  external_dragover: [ev: DragEvent];
  external_drop: [ev: DragEvent];
  action: [action: string, ...args: any];
  edit_material: [label: string, outputName: string, type: GenericConstructor<MeshMaterial>, path: string];
  edit_material_function: [path: string];
  edit_primitive: [label: string, path: string];
  edit_ui: [path: string];
  edit_image_atlas: [path: string];
  edit_sound_bank: [path: string];
  /** The languages of the project, with one of them shown by its file, or one of the texts by its key */
  edit_languages: [path?: string, key?: string];
  reveal_asset: [path: string];
  assets_deleting: [paths: string[]];
  scripts_rewritten: [paths: string[]];
  assets_moved: [moves: { from: string; to: string }[]];
  /**
   * The current paths of moved assets are about to be written into all files. `update` does the same to
   * the content of a JSON file that is held in memory.
   */
  assets_syncing: [update: (text: string) => string];
};

export class EventBus extends Observable<EventBusEventMap> {}
export const eventBus = new EventBus();
