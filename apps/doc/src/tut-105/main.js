import {
  Application,
  getEngine,
  UIBox,
  UIButton,
  UIDocument,
  UIHBox,
  UIText,
  UITextInput,
  UIToggle,
  UIVBox
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

const myApp = new Application({
  backend: (await backendWebGPU.supported()) ? backendWebGPU : backendWebGL2,
  canvas: document.querySelector('#my-canvas')
});

// #region languages
const languages = [
  {
    language: 'en',
    name: 'English',
    texts: {
      'harbour.title': 'The Old Harbour',
      'harbour.hello': 'Hello!',
      'harbour.welcome': 'Hello {name}!',
      'harbour.crates':
        '{crates, plural, =0 {The ship is empty} one {# crate on board} other {# crates on board}}',
      'harbour.worth': 'Worth {worth} gold coins',
      'harbour.load': 'Load a crate',
      'harbour.name': 'Your name'
    }
  },
  {
    language: 'de',
    name: 'Deutsch',
    texts: {
      'harbour.title': 'Der alte Hafen',
      'harbour.hello': 'Hallo!',
      'harbour.welcome': 'Hallo {name}!',
      'harbour.crates':
        '{crates, plural, =0 {Das Schiff ist leer} one {# Kiste an Bord} other {# Kisten an Bord}}',
      'harbour.worth': '{worth} Goldmünzen wert',
      'harbour.load': 'Eine Kiste einladen',
      'harbour.name': 'Dein Name'
    }
  },
  {
    language: 'zh-CN',
    name: '简体中文',
    texts: {
      'harbour.title': '老港口',
      'harbour.hello': '你好！',
      'harbour.welcome': '{name}，你好！',
      'harbour.crates': '{crates, plural, =0 {船是空的} other {船上有 # 箱货}}',
      'harbour.worth': '值 {worth} 枚金币',
      'harbour.load': '装一箱货',
      'harbour.name': '你的名字'
    }
  },
  {
    language: 'ja',
    name: '日本語',
    // Some characters look different in Japanese fonts
    fontFamily: '"Yu Gothic", "Hiragino Sans", "Noto Sans CJK JP"',
    texts: {
      'harbour.title': '古い港',
      'harbour.hello': 'こんにちは！',
      'harbour.welcome': '{name}さん、こんにちは！',
      'harbour.crates': '{crates, plural, =0 {船は空です} other {荷物が # 箱あります}}',
      'harbour.worth': '金貨 {worth} 枚の価値',
      'harbour.load': '荷物を積む',
      'harbour.name': 'あなたの名前'
    }
  }
];
// #endregion languages

const createWindow = () => new UIBox().set({ color: '#1b2433f0', cornerRadius: 18 });

myApp.ready().then(async function () {
  // #region start
  const { locale } = getEngine();
  // Starts with the language chosen the last time, or else with that of the browser
  await locale.setLanguages(languages);
  // #endregion start

  const hud = new UIDocument();
  hud.designWidth = 1280;
  hud.designHeight = 720;
  hud.root.addChild(new UIBox().set({ color: '#3d5a63' }), { anchorMax: 1, offsets: 0 });
  const row = new UIHBox().set({ spacing: 28 });
  hud.root.addChild(row, { anchor: [0.5, 0.5], alignment: [0.5, 0.5], position: [0, 0], autoSize: true });

  // #region choose
  const choices = new UIVBox().set({ spacing: 14, width: 220 });
  for (const { language, name } of locale.languages) {
    const choice = new UIToggle().set({
      kind: 'radio',
      group: 'language',
      value: language === locale.language
    });
    choice.addChild(new UIText().set({ text: name, fontSize: 28 }));
    choice.on('change', () => {
      if (choice.value) {
        // True: start with it the next time, too
        locale.setLanguage(language, true);
      }
    });
    choices.addChild(choice);
  }
  // #endregion choose
  row.addChild(createWindow()).addChild(choices, { padding: 32 });

  // #region texts
  const ship = {
    name: '',
    crates: 0,
    get worth() {
      return this.crates * 640;
    },
    get helloKey() {
      return this.name ? 'harbour.welcome' : 'harbour.hello';
    }
  };
  hud.data = ship;

  const title = new UIText().set({ textKey: 'harbour.title', fontSize: 48 });
  // The numbers in it come from the data
  const crates = new UIText().set({ textKey: 'harbour.crates', fontSize: 28 });
  const worth = new UIText().set({ textKey: 'harbour.worth', fontSize: 28 });
  // The data say which text it is
  const hello = new UIText().set({ fontSize: 28 }).bind('textKey', '{helloKey}');
  const name = new UITextInput().set({ placeholderKey: 'harbour.name', maxLength: 16, fontSize: 26 });
  name.bind('value', '{name}', true);
  // #endregion texts

  const load = new UIButton().set({ height: 64, color: '#2d6cb5', cornerRadius: 12 });
  load.addChild(new UIText().set({ textKey: 'harbour.load', fontSize: 28 }), {
    hAlign: 'center',
    vAlign: 'center'
  });
  load.on('click', () => ship.crates++);

  const content = new UIVBox().set({ spacing: 24, width: 520 });
  content.addChild(title);
  content.addChild(name.set({ height: 56 }));
  content.addChild(hello);
  content.addChild(new UIBox().set({ height: 2, color: '#ffffff30' }));
  content.addChild(crates);
  content.addChild(worth);
  content.addChild(load);
  row.addChild(createWindow()).addChild(content, { padding: 32 });

  // #region change
  const showTitle = () => {
    document.title = locale.text('harbour.title');
    document.documentElement.lang = locale.language;
  };
  locale.on('change', showTitle);
  showTitle();
  // #endregion change

  await getEngine().ui.open(hud);
  myApp.run();
});
