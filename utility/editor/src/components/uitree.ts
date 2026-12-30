import type { Nullable } from '@zephyr3d/base';
import { ImGui } from '@zephyr3d/imgui';
import type { UIElement } from '@zephyr3d/scene';
import type { UIPanel } from '@zephyr3d/scene';
import { UIInstance, UIText } from '@zephyr3d/scene';
import type { UIEditSession } from '../core/services/uieditsession';
import {
  getChildElements,
  getElementClassLabel,
  getElementPath,
  isContainer
} from '../core/services/uielements';
import { TreeView, TreeViewData } from './treeview';

/** Payload of an element dragged in the tree, by its path */
export const UI_ELEMENT_PAYLOAD = 'UI_ELEMENT';
/** Payload of a class dragged from the list of elements, by its name */
export const UI_CLASS_PAYLOAD = 'UI_CLASS';

/** Name to show for an element */
export function getElementLabel(element: UIElement) {
  const kind =
    element instanceof UIInstance && element.source
      ? element.source.slice(element.source.lastIndexOf('/') + 1)
      : getElementClassLabel(element);
  const label = element.styleName ? `${kind}: ${element.styleName}` : kind;
  if (element.name) {
    return `${element.name}  [${label}]`;
  }
  const text = element instanceof UIText ? element.text.trim().split('\n')[0] : '';
  return text ? `[${label}] ${text.length > 24 ? `${text.slice(0, 24)}...` : text}` : `[${label}]`;
}

class UIElementData extends TreeViewData<UIElement> {
  constructor(private readonly _session: UIEditSession) {
    super();
  }
  getRoot() {
    return this._session.document.root;
  }
  getChildren(parent: UIElement): UIElement[] {
    return [...getChildElements(parent)];
  }
  getParent(node: UIElement) {
    return node.parent;
  }
  getId(node: UIElement) {
    // Elements are made anew when something is undone
    return getElementPath(node);
  }
  getNodeName(node: UIElement) {
    return getElementLabel(node);
  }
  getDragSourcePayloadType(node: UIElement) {
    return node.parent ? UI_ELEMENT_PAYLOAD : '';
  }
  getDragSourcePayload(node: UIElement): unknown {
    return { path: getElementPath(node) };
  }
  getDragTargetPayloadType() {
    return UI_ELEMENT_PAYLOAD;
  }
  isDefaultOpen() {
    return true;
  }
}

/** Where something is dropped: a container, and the index to insert it at */
export type UIDropPlace = { container: UIPanel; index: number };

/** The tree of elements in the user interface editor. Shows the selection of the session. */
export class UIElementTree extends TreeView<
  {
    drop_element: [path: string, place: UIDropPlace];
    drop_class: [className: string, place: UIDropPlace];
    draw_context_menu: [element: UIElement];
  },
  UIElement
> {
  private readonly _session: UIEditSession;
  private _selecting = false;
  constructor(session: UIEditSession) {
    super('##UIElementTree', new UIElementData(session), true);
    this._session = session;
    session.on('selection_changed', this.updateSelection, this);
    session.on('replaced', this.refreshStructure, this);
  }
  dispose() {
    this._session.off('selection_changed', this.updateSelection, this);
    this._session.off('replaced', this.refreshStructure, this);
  }
  protected onSelectionChanged(nodes: Set<UIElement>) {
    if (!this._selecting) {
      this._session.select([...nodes]);
    }
  }
  protected onGetNodeTextColor(node: UIElement): Nullable<ImGui.ImVec4> {
    return node.visible ? null : ImGui.GetStyle().Colors[ImGui.Col.TextDisabled];
  }
  protected onGetContextMenuId(node: UIElement) {
    return `##UIElementMenu${getElementPath(node)}`;
  }
  protected onDrawContextMenu(node: UIElement) {
    this.dispatchEvent('draw_context_menu', node);
  }
  /** The upper and the lower part of a row stand for the places before and after the element */
  protected handleDragTarget(node: UIElement) {
    if (!ImGui.BeginDragDropTarget()) {
      return;
    }
    const min = ImGui.GetItemRectMin();
    const max = ImGui.GetItemRectMax();
    const part = (ImGui.GetMousePos().y - min.y) / Math.max(1, max.y - min.y);
    const { parent } = node;
    const edge = isContainer(node) ? 0.25 : 0.5;
    const before = !!parent && part < edge;
    const after = !!parent && !before && part > 1 - edge;
    const place: UIDropPlace =
      before || after
        ? { container: parent!, index: parent!.children.indexOf(node) + (after ? 1 : 0) }
        : { container: node as UIPanel, index: getChildElements(node).length };
    if (isContainer(place.container)) {
      const rect = before || after ? ImGui.DragDropFlags.AcceptNoDrawDefaultRect : 0;
      for (const type of [UI_ELEMENT_PAYLOAD, UI_CLASS_PAYLOAD]) {
        if (!ImGui.AcceptDragDropPayload(type, ImGui.DragDropFlags.AcceptBeforeDelivery | rect)) {
          continue;
        }
        if (before || after) {
          const y = before ? min.y : max.y;
          const color = ImGui.GetColorU32(ImGui.Col.DragDropTarget);
          ImGui.GetWindowDrawList().AddLine(new ImGui.ImVec2(min.x, y), new ImGui.ImVec2(max.x, y), color, 2);
        }
        const payload = ImGui.AcceptDragDropPayload(type, rect);
        if (payload && type === UI_ELEMENT_PAYLOAD) {
          this.dispatchEvent('drop_element', (payload.Data as { path: string }).path, place);
        } else if (payload) {
          this.dispatchEvent('drop_class', (payload.Data as { name: string }).name, place);
        }
      }
    }
    ImGui.EndDragDropTarget();
  }
  private updateSelection() {
    this._selecting = true;
    try {
      const { selection } = this._session;
      this.refreshStructure();
      this.selectNodes([...selection], selection[selection.length - 1] ?? null);
    } finally {
      this._selecting = false;
    }
  }
}
