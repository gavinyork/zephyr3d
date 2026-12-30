# 自定义控件

圆形仪表、环形菜单、小地图这类没有现成控件的东西，可以自己写一个类。它和自带控件地位相同：参与布局、支持手柄、能放进 `.zui`。

下面的旋钮和围绕它的一圈按钮各是一个自定义类。拖动旋钮，或者用方向键操作：

<div class="showcase" case="tut-101"></div>

**先确认是否真的需要。** 换颜色、换图片、换状态样式，用控件自身的属性或[主题](zh-cn/gui-controls.md)就能完成；几个控件的固定组合做成单独的 `.zui` 再用 `UIInstance` 引用。只有形状、交互或排列方式与现有的都不同，才需要写类。

---

## 自己绘制的元素

从 `UIElement` 派生，按需要重写几个方法。示例中的旋钮用到了全部常用的方法：

<<< @/../src/tut-101/main.js#dial

| 方法 | 回答的问题 | 不重写时 |
| --- | --- | --- |
| `measure()` | 想要多大 | 大小为 0，只能由位置参数指定 |
| `paint(painter)` | 长什么样 | 什么都不画 |
| `hitTest(x, y)` | 哪里能点到 | 整个矩形 |
| `onPointer(ev)` | 鼠标和触摸做什么 | 只触发事件 |
| `navigate(ev)` | 方向键和摇杆做什么 | 移动焦点 |
| `onStateChanged()` | 焦点、悬停、按下变化时做什么 | 什么都不做 |

坐标都以元素左上角为原点，单位是文档单位；`actualWidth` 和 `actualHeight` 是布局后的实际大小。

几个要点：

- **`paint` 不是每帧调用的。** 引擎保留画过的内容，影响外观的数据变化后要调用 `invalidatePaint()`；影响大小时调用 `invalidateLayout()`。忘记调用时，界面会停在旧的样子。
- `interactive` 让元素接收鼠标和触摸，`focusable` 让键盘和手柄能选中它，两者默认都是关闭的。
- 焦点外框要自己画，条件是 `this.focused && this.document.focusVisible`，这样用鼠标时不会出现。
- 在元素上按下后，直到松开为止的移动事件都归它，指针离开元素也一样，所以拖动不需要额外处理。
- `navigate` 返回 `true` 表示已经处理。旋钮用掉左右键，上下键仍然移动焦点。如果四个方向都用掉，手柄玩家就离不开这个控件了。

`painter` 能画矩形和图片（`drawBox`，支持圆角、边框、九宫格）、圆环和扇形（`drawArc`）、文字（`drawText`）以及任意三角形（`drawMesh`），另有平移、旋转、缩放和裁剪。

---

## 自己排列子元素的容器

从 `UIPanel` 派生，重写 `measure` 和 `arrange`：前者询问每个子元素想要多大并给出自己的大小，后者把它们放到各自的位置。

<<< @/../src/tut-101/main.js#ring

焦点移动不用处理：引擎按子元素在屏幕上的实际位置寻找最近的一个，环形排列也能用方向键移动。

使用时与自带的类没有区别：

<<< @/../src/tut-101/main.js#use

---

## 动画

需要逐帧变化时，在 `onAttached` 中调用 `requestUpdate()`，之后每帧调用 `update(deltaTime)`，`deltaTime` 的单位是秒，返回 `false` 时停止：

```js
update(deltaTime) {
  this.angle += deltaTime * 90;
  this.invalidatePaint();
  return this.spinning;
}
```

停下来的元素没有每帧开销，所以动画结束时记得返回 `false`。

---

## 在编辑器里使用

使用编辑器的项目把类写成脚本文件的默认导出，用 `@scriptProp` 声明要在属性面板里调节的字段：

```ts
import type { UIPainter } from '@zephyr3d/scene';
import { scriptProp, UIElement } from '@zephyr3d/scene';

export default class Gauge extends UIElement {
  @scriptProp({ type: 'float', default: 0.5, minValue: 0, maxValue: 1 })
  value = 0.5;
  @scriptProp({ type: 'rgba', default: [0.2, 0.8, 0.4, 1] })
  color: ArrayLike<number> = [0.2, 0.8, 0.4, 1];

  measure() {
    return { width: 120, height: 120 };
  }
  paint(painter: UIPainter) {
    const r = this.actualWidth / 2;
    painter.drawArc(r, r, {
      innerRadius: r * 0.7,
      outerRadius: r,
      startAngle: -120,
      endAngle: -120 + 240 * this.value,
      color: this.color
    });
  }
}
```

保存后它出现在界面窗口左侧列表的 **Project** 下面，像其他元素一样拖进画布。修改脚本后画布随即更新。

编辑器只显示元素静止时的样子，不调用 `onAttached` 和 `update`，所以不要在 `onAttached` 里做决定外观的初始化。

---

## 限制与注意事项

- `paint` 里画的内容可以超出元素的矩形，但默认只有矩形内能点到。要让超出的部分也能点，重写 `hitTest`。
- 类似的绘制会合并提交；频繁切换图片会打断合并，图标多时放进同一张[图集](zh-cn/editor/gui-theme-atlas.md)。
- 其他脚本修改自定义字段时，字段本身不会通知界面。用 `set` 访问器包一层并在其中调用 `invalidatePaint()`，如示例中的 `value`。
