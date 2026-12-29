import { DRef, Vector3, Vector4 } from '@zephyr3d/base';
import {
  Application,
  CapsuleShape,
  DirectionalLight,
  getEngine,
  Mesh,
  PBRMetallicRoughnessMaterial,
  PerspectiveCamera,
  PlaneShape,
  Scene,
  UIDocument,
  UINodeLayer,
  UIProgressBar,
  UIText,
  UIVBox
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

const canvas = document.querySelector('#my-canvas');
const myApp = new Application({
  backend: (await backendWebGPU.supported()) ? backendWebGPU : backendWebGL2,
  canvas
});

function material(r, g, b) {
  const m = new PBRMetallicRoughnessMaterial();
  m.albedoColor = new Vector4(r, g, b, 1);
  m.metallic = 0;
  m.roughness = 0.7;
  return m;
}

myApp.ready().then(async function () {
  const scene = new Scene();
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(3, 6, 4), Vector3.zero(), Vector3.axisPY());
  new Mesh(scene, new PlaneShape({ size: 40 }), material(0.06, 0.1, 0.07));
  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 100);
  scene.mainCamera = camera;

  // #region layer
  const hud = new UIDocument();
  hud.designWidth = 1280;
  hud.designHeight = 720;
  // Covers the screen and puts each of its children where a node is
  const markers = hud.root.addChild(new UINodeLayer(), { anchorMax: 1, offsets: 0 });
  // After the layer, so it is drawn over what is in it
  const help = new UIText().set({ text: 'Click near an enemy to hit it', fontSize: 28 });
  hud.root.addChild(help, { anchor: [0.5, 1], alignment: [0.5, 1], position: [0, -28], autoSize: true });
  await getEngine().ui.open(hud);
  // #endregion layer

  // Held here, or it would be disposed with the last of the enemies that share it
  const body = new DRef(new CapsuleShape({ radius: 0.4, height: 0.9 }));
  const enemies = new Set();
  let count = 0;

  // #region enemy
  function addEnemy() {
    const node = new Mesh(scene, body.get(), material(0.45, 0.06, 0.04));
    const angle = ++count * 2.4;
    const radius = 2 + (count % 3) * 1.4;
    node.position.setXYZ(Math.sin(angle) * radius, 0.85, Math.cos(angle) * radius);

    const bar = new UIVBox().set({ spacing: 4, showEffect: 'zoom' });
    bar.addChild(
      new UIText().set({
        text: `Enemy ${count}`,
        fontSize: 22,
        shadowColor: '#000000c0',
        shadowOffset: [1, 2]
      }),
      {
        hAlign: 'center'
      }
    );
    const health = new UIProgressBar();
    health.set({
      value: 1,
      width: 130,
      height: 12,
      cornerRadius: 6,
      color: '#000000a0',
      fillColor: '#e0524d'
    });
    bar.addChild(health);
    // Over its head, and not seen from more than 25 m away
    markers.addChild(bar, { node, offset: [0, 1, 0], maxDistance: 25 });

    enemies.add({ node, health, phase: Math.random() * 6 });
  }
  // #endregion enemy

  // #region hit
  function hit(enemy) {
    const damage = 15 + Math.floor(Math.random() * 25);
    enemy.health.value -= damage / 100;

    // A number that rises, fades out and is gone
    const number = new UIText().set({ text: `-${damage}`, fontSize: 36, color: '#ffd24d', outlineWidth: 3 });
    markers.addChild(number, { node: enemy.node, offset: [Math.random() - 0.5, 0.9, 0] });
    number.set({ showEffect: 'fromTop', showDuration: 0.8, showDistance: 90 });
    number.hide().then(() => number.dispose());

    if (enemy.health.value === 0) {
      enemies.delete(enemy);
      // The bar goes away with the node, with its effect
      enemy.node.remove();
      enemy.node.dispose();
      setTimeout(addEnemy, 1500);
    }
  }
  // #endregion hit

  // #region project
  myApp.on('pointerdown', (ev) => {
    // From CSS pixels to units of the document
    const x = ev.offsetX * hud.cssPixel;
    const y = ev.offsetY * hud.cssPixel;
    let nearest = null;
    let distance = 120;
    for (const enemy of enemies) {
      const at = hud.project(enemy.node.getWorldPosition(), camera);
      const d = at ? Math.hypot(at.x - x, at.y - y) : Infinity;
      if (d < distance) {
        [nearest, distance] = [enemy, d];
      }
    }
    if (nearest) {
      hit(nearest);
    }
  });
  // #endregion project

  for (let i = 0; i < 5; i++) {
    addEnemy();
  }
  let time = 0;
  myApp.on('tick', (deltaTime) => {
    time += deltaTime * 0.001;
    camera.lookAt(
      new Vector3(Math.sin(time * 0.15) * 11, 5, Math.cos(time * 0.15) * 11),
      new Vector3(0, 0.8, 0),
      Vector3.axisPY()
    );
    for (const { node, phase } of enemies) {
      node.position.y = 0.85 + Math.abs(Math.sin(time * 3 + phase)) * 0.25;
    }
  });

  getEngine().setRenderable(scene, 0);
  myApp.run();
});
