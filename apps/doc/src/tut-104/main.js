import {
  Application,
  getEngine,
  UIBox,
  UIButton,
  UIDocument,
  UIGrid,
  UIHBox,
  UISlider,
  UIText,
  UIVBox
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

const myApp = new Application({
  backend: (await backendWebGPU.supported()) ? backendWebGPU : backendWebGL2,
  canvas: document.querySelector('#my-canvas')
});

// #region data
class Ware {
  constructor(shop, name, price, color) {
    Object.assign(this, { shop, name, price, color });
  }
  get total() {
    return this.price * this.shop.amount;
  }
  get canBuy() {
    return this.shop.gold >= this.total && this.shop.findSlot(this) >= 0;
  }
}

class Shop {
  gold = 300;
  // How many are bought at once
  amount = 1;
  wares = [
    new Ware(this, 'Apple', 5, '#d9534f'),
    new Ware(this, 'Potion', 25, '#4f9bd9'),
    new Ware(this, 'Emerald', 80, '#4fb56b')
  ];
  // Null is an empty slot
  bag = new Array(12).fill(null);

  get things() {
    return this.bag.reduce((sum, item) => sum + (item?.count ?? 0), 0);
  }
  findSlot(ware) {
    const slot = this.bag.findIndex((item) => item?.name === ware.name);
    return slot >= 0 ? slot : this.bag.indexOf(null);
  }
  buy(ware) {
    const slot = this.findSlot(ware);
    this.bag[slot] ??= { name: ware.name, color: ware.color, price: ware.price, count: 0 };
    this.bag[slot].count += this.amount;
    this.gold -= ware.total;
  }
  sell(slot) {
    const item = this.bag[slot];
    if (item) {
      this.gold += item.price;
      item.count--;
      if (item.count === 0) {
        this.bag[slot] = null;
      }
    }
  }
  swap(a, b) {
    [this.bag[a], this.bag[b]] = [this.bag[b], this.bag[a]];
  }
}
// #endregion data

function text(source, fontSize = 26) {
  return new UIText().set({ fontSize }).bind('text', source);
}
const createWindow = () => new UIBox().set({ color: '#1b2433f0', cornerRadius: 18 });
const middle = { vAlign: 'center' };

myApp.ready().then(async function () {
  const shop = new Shop();
  const hud = new UIDocument();
  hud.designWidth = 1280;
  hud.designHeight = 720;
  hud.root.addChild(new UIBox().set({ color: '#3d5a63' }), { anchorMax: 1, offsets: 0 });
  const row = new UIHBox().set({ spacing: 28 });
  hud.root.addChild(row, { anchor: [0.5, 0.5], alignment: [0.5, 0.5], position: [0, 0], autoSize: true });
  const left = new UIVBox().set({ spacing: 20, width: 520 });
  row.addChild(createWindow()).addChild(left, { padding: 28 });
  const right = new UIVBox().set({ spacing: 20 });
  row.addChild(createWindow()).addChild(right, { padding: 28 });

  // #region bind
  const gold = new UIText().set({ fontSize: 34, color: '#ffd35c' });
  gold.bind('text', 'Gold: {gold}');
  left.addChild(gold);

  const things = new UIText().set({ fontSize: 26 });
  things.bind('text', '{things, plural, =0 {The bag is empty} one {# thing} other {# things}}');
  right.addChild(things);
  // #endregion bind

  // #region slider
  const amount = new UISlider().set({ min: 1, max: 10, step: 1, width: 240, height: 40 });
  // Moving it writes to shop.amount
  amount.bind('value', '{amount}', true);
  // #endregion slider

  // #region wares
  /** One line of the shop, bound to one of the wares */
  function createWare() {
    const line = new UIBox().set({ color: '#2a374d', cornerRadius: 12, height: 76 });
    const content = line.addChild(new UIHBox().set({ spacing: 16 }), { padding: [16, 0, 12, 0] });
    const icon = new UIBox().set({ width: 40, height: 40, cornerRadius: 20 });
    content.addChild(icon.bind('color', '{color}'), middle);
    content.addChild(text('{name}'), { ...middle, fill: 1 });
    content.addChild(text('{total}'), middle);
    const buy = new UIButton().set({ width: 110, height: 52, color: '#2d6cb5', cornerRadius: 10 });
    buy.addChild(new UIText().set({ text: 'Buy', fontSize: 24 }), { hAlign: 'center', vAlign: 'center' });
    buy.bind('enabled', '{canBuy}');
    buy.on('click', () => shop.buy(buy.item));
    content.addChild(buy, middle);
    return line;
  }
  const wares = new UIVBox().set({ spacing: 12 });
  wares.itemSource = createWare;
  wares.bind('items', '{wares}');
  // #endregion wares
  left.addChild(wares);
  const amounts = left.addChild(new UIHBox().set({ spacing: 20 }));
  amounts.addChild(amount, { ...middle, fill: 1 });
  amounts.addChild(text('{amount, plural, one {# piece} other {# pieces}} at once'), middle);

  // #region bag
  const bag = new UIGrid().set({ columns: 4, columnSpacing: 12, rowSpacing: 12 });
  bag.itemSource = () => {
    const slot = new UIButton().set({ width: 92, height: 92, color: '#2a374d', cornerRadius: 12 });
    slot.set({ draggable: true, dropTarget: true });
    const icon = new UIBox().set({ width: 56, height: 56, cornerRadius: 28, color: '#00000000' });
    slot.addChild(icon.bind('color', '{color}'), { hAlign: 'center', vAlign: 'center', padding: 0 });
    const count = text('{count}', 22).set({ outlineWidth: 2 });
    slot.addChild(count, { hAlign: 'end', vAlign: 'end', padding: [0, 0, 8, 4] });
    return slot;
  };
  bag.bind('items', '{bag}');
  // Clicks and drags of all slots arrive here
  bag.on('click', (ev) => shop.sell(ev.target.itemIndex));
  bag.on('dragstart', (ev) => (ev.target.item ? (ev.data = ev.target.itemIndex) : ev.cancel()));
  bag.on('drop', (ev) => {
    shop.swap(ev.data, ev.target.itemIndex);
    ev.accept();
  });
  // #endregion bag
  right.addChild(bag);
  right.addChild(
    new UIText().set({ text: 'Click a thing to sell it, drag it to move it', fontSize: 22, opacity: 0.6 })
  );

  // #region open
  hud.data = shop;
  await getEngine().ui.open(hud);
  // #endregion open
  myApp.run();
});
