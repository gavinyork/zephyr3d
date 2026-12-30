/**
 * The interface of the project templates: a HUD that tells how to play until the player does, made as the
 * `.zui` file the interface window of the editor would write.
 */
import {
  getEngine,
  ScriptAttachment,
  UIBox,
  UIButton,
  UICanvas,
  UIDocument,
  UIGrid,
  UISafeArea,
  UIText,
  UITouchControls,
  UIVBox,
  UIVirtualStick
} from '@zephyr3d/scene';
import type { GamepadButtonName } from '@zephyr3d/scene';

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
  /** For the touch screen: a stick, and beside it buttons with a label for buttons of a gamepad */
  touch?: { help: string; buttons: readonly (readonly [GamepadButtonName, string])[] };
};

const TOUCH_BUTTON_SIZE = 200;
/** Where the buttons are, counted from the lower right corner: the first where the thumb rests */
const TOUCH_BUTTON_PLACES: readonly (readonly [number, number])[] = [
  [-48, -48],
  [-48, -280],
  [-280, -48]
];

/** @returns The content of the `.zui` file */
export async function buildHud({ title, help, controls, crosshair, touch }: HudDesc): Promise<string> {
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
    // Not where the stick is
    const [y, distance] = touch ? [0, 32] : [1, -32];
    edges.addChild(box, { anchor: [0, y], alignment: [0, y], position: [32, distance], autoSize: true });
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
    if (touch) {
      root.addChild(buildTouchControls(touch), { anchorMax: 1, offsets: 0 });
    }
    const data = await getEngine().resourceManager.serializeObject(hud);
    return JSON.stringify({ type: 'UIDocument', data }, null, 2);
  } finally {
    hud.dispose();
  }
}

/** What is seen instead of the help by who plays by touch */
function buildTouchControls({ help, buttons }: Required<HudDesc>['touch']) {
  const controls = new UITouchControls();
  controls.set({ name: 'touch', showEffect: 'fade', showDuration: 0.3 });
  const stick = new UIVirtualStick();
  stick.set({ name: 'stick', stick: 'LS', restPosition: [0, 1], baseSize: 330, thumbSize: 150 });
  // The thumb can be put down anywhere in the lower left part of the screen
  controls.addChild(stick, { anchor: [0, 1], alignment: [0, 1], position: [32, -32], size: [560, 640] });
  buttons.forEach(([padButton, label], i) => {
    const button = new UIButton();
    button.set({
      name: label.toLowerCase(),
      padButton,
      focusable: false,
      color: [0, 0, 0, 0.35],
      cornerRadius: TOUCH_BUTTON_SIZE / 2,
      borderWidth: 4,
      borderColor: [1, 1, 1, 0.5]
    });
    const text = new UIText();
    text.set({ text: label, fontSize: 40, fontWeight: 600 });
    button.addChild(text);
    controls.addChild(button, {
      anchor: 1,
      alignment: 1,
      position: [...TOUCH_BUTTON_PLACES[i]],
      size: [TOUCH_BUTTON_SIZE, TOUCH_BUTTON_SIZE]
    });
  });
  const text = new UIText();
  text.set({
    name: 'touchHelp',
    text: help,
    fontSize: 36,
    align: 'center',
    shadowColor: [0, 0, 0, 0.6],
    shadowOffset: [0, 2],
    showEffect: 'fade',
    showDuration: 0.5
  });
  controls.addChild(text, { anchorMin: [0, 0], anchorMax: [1, 0], offsets: [48, 48, 48, 60] });
  return controls;
}
