# 控件与外观

界面自带按钮、开关、滑块、文本框、滚动视图和进度条，手柄和触摸都能操作。本页讲怎么从控件取得数据，以及怎么把它们改成游戏的风格。

下面的设置页控制场景里的物体，所有控件也能只用键盘操作：

<div class="showcase" case="tut-99"></div>

---

## 控件一览

| 控件 | 用途 | 值 |
| --- | --- | --- |
| `UIButton` | 点击执行动作 | 无，监听 `click` |
| `UIToggle` | 开或关。`kind` 决定样子：`checkbox`、`switch`、`radio`（多选一）、`button`（按下不弹起，用于标签页） | `value`：布尔 |
| `UISlider` | 选一个数值，`min`、`max`、`step` | `value`：数字 |
| `UITextInput` | 输入文字，`kind` 可以是 `text`、`password`、`number` 等 | `value`：字符串 |
| `UIProgressBar` | 只显示，如血条、加载进度 | `value`，范围 `min` 到 `max`，默认 0 到 1 |
| `UIText`、`UIImage` | 文字、图片 | `text`、`image` |

表单用两列的网格来排：标签按文字宽度，控件占满剩余。

<<< @/../src/tut-99/main.js#form

---

## 取得玩家的输入

有值的控件触发三种事件，按需要选一种：

| 事件 | 时机 | 适合 |
| --- | --- | --- |
| `change` | 每次变化，拖动滑块时连续触发 | 立即能看到效果的设置，如音量、颜色 |
| `commit` | 改完了：松开滑块，在文本框按 Enter 或离开文本框 | 保存设置、发送到服务器 |
| `submit` | 在文本框按 Enter | 发送聊天、确认名字 |

<<< @/../src/tut-99/main.js#textinput

`group` 相同的开关只有一个处于打开状态，被点开的那个触发 `change`：

<<< @/../src/tut-99/main.js#radio

示例中的几个形状用 `DRef` 持有，否则换下来的形状会被引擎销毁，无法再切换回去，见[内存管理](zh-cn/lifetime.md)。

`enabled = false` 的控件变暗且不能操作，里面的内容一起生效：

<<< @/../src/tut-99/main.js#slider

**脚本修改 `value` 不触发任何事件**。这样在 `change` 的处理函数里回写数值不会陷入循环，但恢复默认值时要自己更新受影响的东西：

<<< @/../src/tut-99/main.js#reset

### 文本输入

文本框支持系统输入法，中文、日文可以正常输入，手机上会弹出系统键盘。用手柄操作时，引擎在屏幕上显示一个自带的键盘，只有英文字母、数字和符号；想换成自己的，给 `getEngine().ui.keyboard` 赋一个返回 `UIDocument` 的函数，设为 `null` 则不显示。

编辑期间键盘归文本框，按 Enter 或点到别处后还给游戏。做聊天栏时用 `input.beginEdit()` 直接进入编辑，在 `submit` 里发送。

---

## 改变外观

每个盒子和控件都能设置底色、圆角、边框和图片。控件在不同状态下的样子不必全部填写，没填的由普通状态推算出来：

| 状态 | 没有设置时 | 单独指定 |
| --- | --- | --- |
| 鼠标悬停 | 比 `color` 亮一点 | `hoverColor`、`hoverImage` |
| 按下 | 比 `color` 暗一点 | `pressedColor`、`pressedImage` |
| 键盘或手柄选中 | 同悬停，加白色外框 | `focusedColor`、`focusedImage`、`focusedBorderColor` |
| 不可用 | 半透明 | `disabledColor`、`disabledImage`、`disabledOpacity` |

所以只用颜色时，设一个 `color` 就够了。

### 图片边框

有花纹的按钮和窗口用图片做底，`imageMode: 'slice'` 让四边保持原来的粗细，只拉伸中间：

```js
panel.set({ image: '/assets/ui/panel.png', imageMode: 'slice', slice: [24, 24, 24, 24] });
```

`slice` 是左、上、右、下边框的宽度，单位是图片的像素。图片太精细、边框显得过粗时用 `imageScale` 缩小。

其他 `imageMode`：`stretch` 直接拉伸，`contain` 保持比例完整显示，`cover` 保持比例铺满并裁掉多余部分，`tile` 按原大小平铺。

图标和按钮的各种状态很多时，把它们合在一张图集里，用 `imageRegion` 选择其中一块。这样加载更快、绘制次数更少，边框宽度也保存在图集里，不用每个控件写一遍：

```js
button.set({ image: '/assets/ui/kit.zatlas', imageRegion: 'button/normal', hoverImageRegion: 'button/hover' });
```

图集在编辑器里制作，见[主题、图集与复用](zh-cn/editor/gui-theme-atlas.md)。

### 技能冷却

`UIImage` 的 `fillAmount` 只显示图片的一部分，`fillDirection: 'radial'` 从正上方顺时针展开，盖一层半透明的图就是技能冷却的效果。

---

## 音效

玩家操作控件时可以发出声音，把属性设为音频文件的路径即可：

```js
button.set({ hoverSound: '/assets/sounds/hover.wav', clickSound: '/assets/sounds/click.wav' });
```

| 控件 | 属性 | 何时发声 |
| --- | --- | --- |
| 所有控件 | `hoverSound` | 鼠标移上去，或用键盘、手柄选中 |
| 除滑块外的控件 | `pressedSound` | 按下时，不管最后是否成为点击 |
| `UIButton` | `clickSound` | 点击时 |
| `UIToggle` | `onSound`、`offSound` | 玩家打开、关闭它时 |
| `UISlider` | `changeSound` | 玩家改变了值并松手，或用按键改变值 |

- 和颜色、图片一样，音效可以写在[主题](zh-cn/gui-controls.md#主题-统一外观)里，一次配好所有按钮。主题里有声音、某个控件不想要时，把它的属性设为空字符串。
- 音效库（`.zsnd`）把许多短音效放在一个文件里，用名字以 `Cue` 结尾的属性选择播放哪一个：`clickSound: '/assets/sounds/ui.zsnd', clickSoundCue: 'click'`。
- 只有玩家的操作会发声。脚本和绑定改变值时不发声，不可用的控件也不发声。
- 它们在 `UI` 总线上播放，`getEngine().audio.bus('UI').volume = 0.5` 可以整体调低。
- 每种语言可以用不同的音效，例如念出来的“好”和“OK”，见[多语言](zh-cn/gui-language.md#图片和字体)。

打开菜单之类的其他声音在脚本里播放：`getEngine().audio.play('/assets/sounds/open.wav', { bus: 'UI' })`。

---

## 文字

`UIText` 默认只有一行，不换行，超出也照样画。文字长度不固定时，按情况选一种处理：

- `wrap: true` 自动换行，`maxLines` 限制行数。中文、日文按各自的规则断行。
- `overflow: 'ellipsis'` 末尾显示省略号，适合列表里的名字。
- `overflow: 'shrink'` 自动缩小到能放下，最小到 `minFontSize`，适合需要翻译成多种语言的按钮。

画面背景杂乱时，用 `outlineWidth` 描边或 `shadowColor` 加 `shadowOffset` 投影保证能看清。

### 字体

没有指定字体时使用玩家系统里的字体：不用下载，各国文字都能显示，但每台机器上的样子和宽度略有不同，布局要留余量。

需要统一风格时设置 `font` 为字体文件，可以设在单个元素、整个文档（`document.font`）或全部界面（`getEngine().ui.font`）上。字体里没有的字自动改用系统字体，所以可以只为标题配一个小的英文字体。

- 只支持 `.ttf` 和 `.otf`，`.woff`、`.woff2` 需要先转换。
- 中文字体文件通常有几 MB 到十几 MB，发布前应裁剪出用到的字，或者只用系统字体。
- emoji 只显示轮廓，没有颜色。需要彩色图标时用图片。
- 每种语言可以有自己的字体，见[多语言](zh-cn/gui-language.md#图片和字体)。

---

## 主题：统一外观

几个界面之后，逐个控件写颜色就难以维护了。主题（`.ztheme` 文件）把“按钮长什么样”集中写在一处，界面里只写与它不同的部分：

```js
getEngine().ui.theme = '/assets/ui/game.ztheme';
```

设置后所有界面立即改变外观，运行中也可以切换，例如深色和浅色。同一类控件需要几种样子时用 `styleName` 区分，如 `button.styleName = 'danger'`。元素自己设置过的属性优先于主题。

主题在编辑器里制作，见[主题、图集与复用](zh-cn/editor/gui-theme-atlas.md#主题)。

---

## 限制与注意事项

- 重复的部件（背包格子、排行榜的一行）用 `UIInstance` 显示另一个 `.zui`，不要复制一份控件。
- 列表有几百项时，全部创建出来仍然会占用内存并在内容变化时重新布局。没有自动复用条目的虚拟列表，需要时分页显示。
- 界面图片总是平滑采样，像素风的小图放大后会变模糊。需要清晰的像素边缘时，先在图像软件里按整数倍放大再导入。
