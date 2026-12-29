/**
 * The interface of the project templates: a HUD that tells how to play until the player does, made as the
 * `.zui` file the interface window of the editor would write.
 */
import {
  getEngine,
  ScriptAttachment,
  UIBox,
  UICanvas,
  UIDocument,
  UIGrid,
  UISafeArea,
  UIText,
  UIVBox
} from '@zephyr3d/scene';

export const HUD_PATH = '/assets/ui/hud.zui';
export const HUD_SCRIPT_PATH = '/assets/ui/hud.ts';

export type HudDesc = {
  /** Large text in the upper left corner */
  title?: string;
  /** Heading of the help */
  help: string;
  /** What is pressed, and what it does */
  controls: readonly (readonly [string, string])[];
  /** A dot in the middle of the screen to aim with */
  crosshair?: boolean;
};

/** @returns The content of the `.zui` file */
export async function buildHud({ title, help, controls, crosshair }: HudDesc): Promise<string> {
  const hud = new UIDocument();
  const root = new UICanvas();
  hud.root = root;
  // Readable on a phone that is held upright too
  hud.scaleMode = 'shortestSide';
  try {
    hud.scripts = [new ScriptAttachment(HUD_SCRIPT_PATH, null)];
    // What is at the edges of the screen keeps clear of the notch of a phone
    const edges = root.addChild(new UISafeArea(), { anchorMax: 1, offsets: 0 });
    edges.name = 'edges';
    if (title) {
      const text = new UIText();
      text.set({ name: 'title', text: title, fontSize: 56, fontWeight: 600 });
      text.set({ shadowColor: [0, 0, 0, 0.5], shadowOffset: [0, 2] });
      edges.addChild(text, { position: [48, 36], autoSize: true });
    }
    const box = new UIBox();
    box.set({
      name: 'help',
      color: [0.04, 0.06, 0.1, 0.65],
      cornerRadius: 12,
      showEffect: 'fade',
      showDuration: 0.3
    });
    edges.addChild(box, { anchor: [0, 1], alignment: [0, 1], position: [32, -32], autoSize: true });
    const column = box.addChild(new UIVBox(), { padding: [28, 20, 28, 22] });
    column.spacing = 14;
    const heading = new UIText();
    heading.set({ text: help, fontSize: 30, fontWeight: 600 });
    column.addChild(heading);
    const grid = column.addChild(new UIGrid());
    grid.set({ columns: 2, columnSpacing: 28, rowSpacing: 8 });
    for (const [key, action] of controls) {
      const keyText = new UIText();
      keyText.set({ text: key, fontSize: 28, color: [1, 0.82, 0.4, 1] });
      const actionText = new UIText();
      actionText.set({ text: action, fontSize: 28, color: [0.86, 0.9, 0.96, 1] });
      grid.addChild(keyText);
      grid.addChild(actionText);
    }
    if (crosshair) {
      const dot = new UIBox();
      dot.set({
        name: 'crosshair',
        color: [1, 1, 1, 0.85],
        cornerRadius: 6,
        borderWidth: 2,
        borderColor: [0, 0, 0, 0.45]
      });
      // In the middle of the whole screen, where the camera looks, so not in the safe area
      root.addChild(dot, { anchor: 0.5, alignment: 0.5, position: [0, 0], size: [12, 12] });
    }
    const data = await getEngine().resourceManager.serializeObject(hud);
    return JSON.stringify({ type: 'UIDocument', data }, null, 2);
  } finally {
    hud.dispose();
  }
}
