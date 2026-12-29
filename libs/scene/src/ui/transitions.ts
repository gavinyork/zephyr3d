import type { UIElement } from './element';
import { UIPanel } from './element';

/**
 * Longest step of an effect in seconds, so that a frame that takes long, such as the first one a menu is
 * drawn in, does not skip it
 */
const MAX_STEP = 0.05;

type Transition = {
  /** Whether the element appears; it goes away otherwise */
  appearing: boolean;
  /** Seconds until it begins */
  delay: number;
};

/**
 * Plays the effects the elements of a document appear and go away with, see {@link UIElement.showEffect}.
 * @internal
 */
export class UITransitions {
  private readonly _running: Map<UIElement, Transition> = new Map();
  /** Elements that are still drawn until the effects in them are over */
  private readonly _leaving: Set<UIElement> = new Set();
  private _waiting: { root: UIElement; done: () => void }[] = [];
  /** Lets an element and what is in it appear. What is on its way out comes back from where it is. */
  show(root: UIElement) {
    this.endLeaving(root);
    forEachDrawn(root, (element) => {
      if (!element.visible) {
        return false;
      }
      if (element.showEffect !== 'none' && (element.showDuration > 0 || element.showDelay > 0)) {
        const running = this._running.get(element);
        if (!running) {
          this._running.set(element, { appearing: true, delay: element.showDelay });
          element._setPresence(0);
        } else if (!running.appearing) {
          running.appearing = true;
          running.delay = element._presence > 0 ? 0 : element.showDelay;
        }
      }
      return true;
    });
  }
  /**
   * Lets an element and what is in it go away. It is drawn until that is over.
   * @returns Whether there is an effect at all. If not, nothing changes.
   */
  hide(root: UIElement): boolean {
    let found = false;
    forEachDrawn(root, (element) => {
      if (element !== root && !element._isDrawn) {
        return false;
      }
      if (element.showEffect !== 'none' && element.showDuration > 0) {
        found = true;
        const running = this._running.get(element);
        if (running) {
          running.appearing = false;
          running.delay = 0;
        } else if (element._presence > 0) {
          this._running.set(element, { appearing: false, delay: 0 });
        }
      }
      return true;
    });
    if (found) {
      this._leaving.add(root);
      root._setLeaving(true);
    }
    return found;
  }
  /** Calls back when nothing in an element is on its way any more, at once if nothing is */
  whenDone(root: UIElement, done: () => void) {
    if (this.isBusy(root)) {
      this._waiting.push({ root, done });
    } else {
      done();
    }
  }
  /** @param deltaTime - Seconds since the last frame */
  update(deltaTime: number) {
    if (this._running.size === 0 && this._leaving.size === 0 && this._waiting.length === 0) {
      return;
    }
    deltaTime = Math.min(deltaTime, MAX_STEP);
    for (const [element, transition] of this._running) {
      const time = deltaTime - transition.delay;
      transition.delay = Math.max(0, -time);
      if (time < 0) {
        continue;
      }
      const duration = element.showDuration;
      const step = duration > 0 ? time / duration : 1;
      const presence = element._presence + (transition.appearing ? step : -step);
      element._setPresence(Math.min(Math.max(presence, 0), 1));
      if (transition.appearing ? presence >= 1 : presence <= 0) {
        this._running.delete(element);
      }
    }
    for (const root of [...this._leaving]) {
      if (!this.isBusy(root)) {
        this.endLeaving(root);
      }
    }
    const waiting = this._waiting;
    this._waiting = waiting.filter(({ root }) => this.isBusy(root));
    waiting.filter((entry) => !this._waiting.includes(entry)).forEach(({ done }) => done());
  }
  /** Forgets an element that is not in the document any more */
  remove(element: UIElement) {
    this._running.delete(element);
    this._leaving.delete(element);
  }
  /** Ends everything at once */
  clear() {
    const elements = [...this._running.keys()];
    this._running.clear();
    elements.forEach((element) => element._setPresence(1));
    [...this._leaving].forEach((root) => this.endLeaving(root));
    this._waiting.splice(0).forEach(({ done }) => done());
  }
  private isBusy(root: UIElement) {
    for (const element of this._running.keys()) {
      for (let e: UIElement | null = element; e; e = e.parent) {
        if (e === root) {
          return true;
        }
      }
    }
    return false;
  }
  /** The element is not drawn any more, unless it is visible again. Effects start anew the next time. */
  private endLeaving(root: UIElement) {
    if (this._leaving.delete(root)) {
      root._setLeaving(false);
      forEachDrawn(root, (element) => {
        if (!this._running.has(element)) {
          element._setPresence(1);
        }
        return true;
      });
    }
  }
}

/** @param visit - Returns whether to go on with what is in the element */
function forEachDrawn(element: UIElement, visit: (element: UIElement) => boolean) {
  if (visit(element) && element instanceof UIPanel) {
    for (const child of element.children) {
      forEachDrawn(child, visit);
    }
  }
}
