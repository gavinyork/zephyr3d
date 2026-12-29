import { DRef, Vector3, Vector4 } from '@zephyr3d/base';
import {
  Application,
  BoxShape,
  DirectionalLight,
  getEngine,
  Mesh,
  PBRMetallicRoughnessMaterial,
  PerspectiveCamera,
  PlaneShape,
  Scene,
  SphereShape,
  TorusShape,
  UIBox,
  UIDocument,
  UIHBox,
  UIText
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

const myApp = new Application({
  backend: (await backendWebGPU.supported()) ? backendWebGPU : backendWebGL2,
  canvas: document.querySelector('#my-canvas')
});

function material(r, g, b) {
  const m = new PBRMetallicRoughnessMaterial();
  m.albedoColor = new Vector4(r, g, b, 1);
  m.metallic = 0;
  m.roughness = 0.6;
  return m;
}

myApp.ready().then(async function () {
  const scene = new Scene();
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(3, 6, 4), Vector3.zero(), Vector3.axisPY());
  new Mesh(scene, new PlaneShape({ size: 40 }), material(0.06, 0.1, 0.07));
  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 100);
  camera.lookAt(new Vector3(0, 5, 8), new Vector3(0, 0, 0.5), Vector3.axisPY());
  scene.mainCamera = camera;

  // Held here, or a shape would be disposed with the last mesh that has it
  const kinds = {
    crate: {
      shape: new DRef(new BoxShape({ size: 1 })),
      material: new DRef(material(0.65, 0.3, 0.08)),
      height: 0.5,
      icon: { color: '#d8903c', cornerRadius: 8 }
    },
    ball: {
      shape: new DRef(new SphereShape({ radius: 0.5 })),
      material: new DRef(material(0.1, 0.3, 0.7)),
      height: 0.5,
      icon: { color: '#5a96de', cornerRadius: 100 }
    },
    ring: {
      shape: new DRef(new TorusShape({ outerRadius: 0.5, innerRadius: 0.18 })),
      material: new DRef(material(0.15, 0.55, 0.2)),
      height: 0.18,
      icon: { color: '#00000000', borderColor: '#63c777', borderWidth: 16, cornerRadius: 100 }
    }
  };
  // What is in the slots
  const items = [
    { kind: 'crate', count: 5 },
    { kind: 'ball', count: 3 },
    { kind: 'ring', count: 8 },
    null,
    null,
    null
  ];

  const hud = new UIDocument();
  hud.designWidth = 1280;
  hud.designHeight = 720;
  const help = new UIText().set({
    text: 'Drag things to another slot, onto the ground, or into the bin',
    fontSize: 28
  });
  hud.root.addChild(help, { anchor: [0.5, 0], alignment: [0.5, 0], position: [0, 28], autoSize: true });
  const bar = new UIHBox().set({ spacing: 12 });
  hud.root.addChild(bar, { anchor: [0.5, 1], alignment: [0.5, 1], position: [0, -28], autoSize: true });

  // #region slots
  const slots = items.map(() => {
    const slot = new UIBox().set({ width: 100, height: 100, color: '#141b27e0', cornerRadius: 14 });
    slot.set({ borderWidth: 3, borderColor: '#33455f' });
    // It can be picked up, and other slots can be dropped on it
    slot.set({ draggable: true, dropTarget: true });
    bar.addChild(slot);
    const icon = new UIBox().set({ width: 60, height: 60 });
    slot.addChild(icon, { hAlign: 'center', vAlign: 'center' });
    const count = new UIText().set({ fontSize: 22, outlineWidth: 2 });
    slot.addChild(count, { hAlign: 'end', vAlign: 'end', padding: [0, 0, 10, 6] });
    return { slot, icon, count };
  });
  // #endregion slots

  function show() {
    slots.forEach(({ icon, count }, i) => {
      const item = items[i];
      icon.visible = !!item;
      count.text = item ? String(item.count) : '';
      if (item) {
        icon.set({ borderWidth: 0, ...kinds[item.kind].icon, opacity: 1 });
      }
    });
  }
  show();

  // #region move
  slots.forEach(({ slot, icon }, i) => {
    slot.on('dragstart', (ev) => {
      if (!items[i]) {
        // Nothing in it
        ev.cancel();
        return;
      }
      // What targets get to know
      ev.data = i;
      // Only the icon goes with the pointer, not the whole slot
      ev.visual = icon;
      icon.opacity = 0.25;
    });
    slot.on('drop', (ev) => {
      [items[ev.data], items[i]] = [items[i], items[ev.data]];
      ev.accept();
    });
  });
  // #endregion move

  // #region highlight
  const bin = new UIBox().set({ width: 100, height: 100, color: '#3a1b1be0', cornerRadius: 14 });
  bin.set({ borderWidth: 3, borderColor: '#6a3535', dropTarget: true });
  bin.addChild(new UIText().set({ text: 'Bin', fontSize: 28 }), { hAlign: 'center', vAlign: 'center' });
  bar.addChild(bin, { padding: [24, 0, 0, 0] });
  bin.on('drop', (ev) => {
    items[ev.data] = null;
    ev.accept();
  });
  [...slots.map(({ slot }) => slot), bin].forEach((target) => {
    const { borderColor } = target;
    target.on('dragenter', () => {
      target.borderColor = '#ffd24d';
    });
    // Comes after a drop as well
    target.on('dragleave', () => {
      target.borderColor = borderColor;
    });
  });
  // #endregion highlight

  // #region scene
  /** Where the pointer is on the ground, null when it points at the sky */
  function getGround(ev) {
    const { origin, direction } = camera.constructRay(ev.canvasX, ev.canvasY);
    const distance = -origin.y / direction.y;
    return distance > 0 && distance < 30
      ? new Vector3(origin.x + direction.x * distance, 0, origin.z + direction.z * distance)
      : null;
  }
  function place(kind, { x, z }) {
    const { shape, material, height } = kinds[kind];
    const mesh = new Mesh(scene, shape.get(), material.get());
    mesh.position.setXYZ(x, height, z);
    return mesh;
  }
  let preview = null;
  slots.forEach(({ slot }, i) => {
    // Comes with every movement, wherever the pointer is
    slot.on('dragmove', (ev) => {
      const ground = ev.overUI ? null : getGround(ev);
      if (ground) {
        preview ??= place(items[i].kind, ground);
        preview.position.x = ground.x;
        preview.position.z = ground.z;
      } else {
        preview?.remove();
        preview = null;
      }
    });
    slot.on('dragend', (ev) => {
      preview?.remove();
      preview = null;
      const ground = ev.accepted || ev.overUI ? null : getGround(ev);
      if (ground) {
        place(items[i].kind, ground);
        items[i].count--;
        items[i] = items[i].count > 0 ? items[i] : null;
      }
      show();
    });
  });
  // #endregion scene

  await getEngine().ui.open(hud);
  getEngine().setRenderable(scene, 0);
  myApp.run();
});
