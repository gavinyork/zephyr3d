# 触摸屏上的操作

按钮、滑块、滚动列表在手机上不用改就能用手指操作。走路、转视角、跳跃则需要屏幕上的摇杆和按钮。引擎提供的摇杆**对游戏来说就是手柄**：已经支持手柄的角色脚本，加上界面就能在手机上玩。

在电脑上可以用鼠标推动摇杆，手机上可以同时用两只手：

<div class="showcase" case="tut-103"></div>

---

## 摇杆和按钮

游戏逻辑只读动作，不关心它来自键盘、手柄还是屏幕：

<<< @/../src/tut-103/main.js#actions

HUD 里放一个 `UITouchControls`，把摇杆和按钮放进去：

<<< @/../src/tut-103/main.js#hud

- `UIVirtualStick` 相当于手柄的摇杆，`stick` 选择左（`LS`）或右（`RS`）。元素的矩形是手指可以按下的范围，应当**比摇杆大得多**，通常占屏幕左侧的一大块。手指按在哪里，摇杆就出现在哪里；`floating = false` 让它固定不动。
- 任何 `UIButton` 设置 `padButton` 后就相当于手柄上的那个键。手指按住后滑出按钮仍然算按着，适合开火、加速。
- 需要的只是一个值时，不必经过手柄：读 `stick.value`，或监听它的 `change` 事件。

模态菜单打开时，摇杆和按钮自动松开。

---

## 转动视角

没有按在控件上的手指会进入 `{ pointer: 'delta' }`，与鼠标移动相同，所以右手在屏幕空白处滑动就能转视角，与左手的摇杆互不影响。双指张开、合拢是 `{ pointer: 'pinch' }`，张开为正。

第一人称游戏通常在点击后锁定鼠标。触摸时不能锁定，也不需要，判断一下指针类型：

```js
myApp.on('pointerdown', (ev) => {
  if (ev.pointerType === 'mouse') {
    getInput().requestPointerLock();
  }
});
```

---

## 什么时候显示

`UITouchControls` 里的东西只在需要时出现，由 `getEngine().ui.touchControls` 决定，编辑器里是 **Project Settings → Touch Controls**：

| 值 | 显示时机 |
| --- | --- |
| `auto`（默认） | 手机和平板上一开始就显示。之后跟随玩家：碰屏幕就出现，用键盘、鼠标或手柄就消失 |
| `always` | 一直显示，在电脑上调试布局时用 |
| `never` | 不显示 |

按键提示也应当跟着换。`getInput().lastDevice` 是玩家最后使用的设备，取值 `keyboardMouse`、`gamepad` 或 `touch`：

<<< @/../src/tut-103/main.js#device

`UITouchControls` 同时是[安全区](zh-cn/gui-layout.md#手机的刘海和圆角)，里面的控件会避开刘海和圆角。

---

## 外观

| 属性 | 作用 | 默认 |
| --- | --- | --- |
| `baseSize`、`thumbSize` | 底盘和摇杆头的直径 | 220、100 |
| `idleOpacity` | 不使用时的不透明度 | 0.5 |
| `restPosition` | 不使用时底盘在范围内的位置，`[0, 0]` 是左上角，`[1, 1]` 是右下角 | `[0.5, 0.5]` |
| `color`、`image`、`borderColor` 等 | 底盘的外观，与其他盒子相同 | 半透明的圆 |
| `thumbColor`、`thumbImage` | 摇杆头的外观 | 白色的圆 |

这些都可以写进[主题](zh-cn/editor/gui-theme-atlas.md#主题)。

---

## 项目模板

编辑器的第三人称和第一人称模板已经带有这套操作。把 **Touch Controls** 改成 **Always** 可以用鼠标试，或者构建后在手机上打开。HUD 是 `/assets/ui/hud.zui`，可以直接改。

---

## 限制与注意事项

- 页面上的画布要设置 CSS `touch-action: none`，否则浏览器会把滑动用来滚动和缩放页面；再加上 `user-select: none` 和 `-webkit-user-select: none`，避免按住不动时选中文字。编辑器导出的页面都已经设置好。
- 两个控件不要使用同一个摇杆或按键，否则其中一个松开时另一个也会失效。
- 屏幕上的手柄不会移动界面的焦点，菜单用手指直接点。
- 手指比鼠标粗，按钮在手机上至少要有 44 像素。用界面窗口里的手机尺寸检查。
- 触摸屏上没有悬停，只在鼠标移上去时才出现的说明，要给手指另外准备入口。
