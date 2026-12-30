# 布局与屏幕适配

同一个界面要出现在 16:9 的显示器、21:9 的带鱼屏、平板和竖着拿的手机上。界面系统用两件事解决这个问题：**整体缩放**让大小合适，**容器和锚点**让每样东西待在该待的地方。

下面用一个方框代替屏幕，点上方的按钮换成别的比例，看各部分怎么移动：

<div class="showcase" case="tut-98"></div>

---

## 设计尺寸与缩放

所有位置和大小都以文档的设计尺寸为单位（`designWidth` × `designHeight`，默认 1920×1080）。实际屏幕与它不同时，整个文档按 `scaleMode` 缩放：

| `scaleMode` | 缩放依据 | 适合 |
| --- | --- | --- |
| `scaleToFit`（默认） | 设计区域完整放进屏幕 | 只在横屏运行的游戏 |
| `shortestSide` | 屏幕短边 | 横屏竖屏都要支持的游戏 |
| `longestSide` | 屏幕长边 | 很少单独使用 |
| `horizontal`、`vertical` | 只看宽或只看高 | 固定占满宽度的条、列表 |
| `none` | 不缩放，一个单位是一个 CSS 像素 | 工具类界面 |

**屏幕比例与设计不同时，多出来的空间会给界面，而不是留黑边**。所以画布的宽度不一定是 1920，不要用 `x = 1920 - 200` 这样的坐标把东西放到右边，而要挂到右侧的锚点上。

`scaleToFit` 在竖屏手机上会把界面缩得很小：1920 宽的设计放进 390 像素宽，20 号字只剩约 4 像素。游戏要支持竖屏时改用 `shortestSide`，并让内容能在窄屏上排下。

另有 `scaleFactor` 在此基础上再乘一个系数，可以直接接到设置里的“界面大小”。

---

## 画布和锚点

`UICanvas` 是最外层最常用的容器，每个子元素挂在画布的一个点上。

<<< @/../src/tut-98/main.js#corners

- `anchor` 是画布上的点：`[0, 0]` 左上角，`[1, 1]` 右下角，`0.5` 正中。
- `alignment` 是元素自身的哪个点对准那里，写法相同。通常与 `anchor` 一致：挂在右上角的元素，用它自己的右上角去对。
- `position` 是从锚点往右、往下的距离，所以挂在右侧或底部的元素要用负数。
- `size` 给定大小，或者用 `autoSize: true` 由内容决定。

两个锚点不同时，元素在它们之间**拉伸**，`offsets` 的含义随之变成到两侧的距离：

<<< @/../src/tut-98/main.js#stretch

铺满整个画布的背景是最常见的情况：`{ anchorMax: 1, offsets: 0 }`。

---

## 排列内容的容器

画布适合摆放互不相干的几块；一块里面的内容交给会自动排列的容器，文字变长或屏幕变窄时不需要重新计算坐标。

| 容器 | 排列方式 | 子元素可设置的位置 |
| --- | --- | --- |
| `UIVBox`、`UIHBox` | 一列、一行，间隔为 `spacing` | `padding`、`hAlign`、`vAlign`、`fill` |
| `UIGrid` | 表格，按 `columns` 自动换行 | 同上，另有 `column`、`row`、`columnSpan`、`rowSpan` |
| `UIOverlay` | 叠在一起 | `padding`、`hAlign`、`vAlign` |
| `UIBox` | 与 `UIOverlay` 相同，带底色、边框或图片 | 同上 |
| `UIScrollView` | 一列（`horizontal` 为 true 时一行），放不下时滚动 | 与 `UIVBox` 相同 |

<<< @/../src/tut-98/main.js#containers

最容易弄混的是两种“填充”：

- `hAlign`、`vAlign` 决定元素在**分给它的空间**里怎么放，默认 `fill`，也就是撑满。按钮里的文字没有居中，多半是因为少写了 `hAlign: 'center', vAlign: 'center'`。
- `fill` 决定一行或一列中**剩余空间**怎么分，默认 0，只占内容需要的大小。上例中列表的 `fill: 1` 让它占满标题之外的高度，两个元素分别是 1 和 2 时按 1:2 分配。

网格的列宽同理，`columnFill` 依次给出各列的份额，最后一个数字用于其余所有列：`[1]` 是各列等宽；`[0, 1]` 是第一列按内容、第二列占满剩余，适合“标签 + 控件”的表单。

滚动视图支持滚轮、触摸拖动、滚动条、手柄右摇杆，焦点移动时也会自动滚到可见位置。它自己的大小必须由外面限定（锚点、`size` 或 `fill`），否则它会和内容一样长，没有东西可滚。

---

## 手机的刘海和圆角

手机屏幕的边缘可能被摄像头、圆角和底部横条遮住。`UISafeArea` 是会避开这些区域的画布，在其他屏幕上与普通画布相同：

```js
hud.root.addChild(background, { anchorMax: 1, offsets: 0 });
const edges = hud.root.addChild(new UISafeArea(), { anchorMax: 1, offsets: 0 });
edges.addChild(score, { anchor: [0, 0], position: [32, 28], autoSize: true });
```

铺满屏幕的背景放在安全区外面，贴边的内容放在里面。

浏览器只有在页面声明了 `viewport-fit=cover` 时才会提供这些数值。编辑器导出的页面已经带有这个声明，自己写页面时需要加上：

```html
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
```

在电脑上调试时，给 `getEngine().ui.safeInsets` 赋值可以模拟刘海（单位是 CSS 像素），设回 `null` 恢复为浏览器提供的值：

```js
getEngine().ui.safeInsets = { left: 47, top: 0, right: 47, bottom: 21 };
```

---

## 限制与注意事项

- 默认情况下，子元素超出容器的部分照样画出来。需要裁掉时设置容器的 `clipping`，滚动视图总是裁剪。
- 隐藏的元素（`visible = false`）不占位置，后面的内容会补上来。要保留它的位置，用 `visibility = 'hidden'`。
- 后添加的子元素画在上面；画布的子元素还可以用 `zOrder` 改变次序。
- 从屏幕像素换算到文档单位用 `document.cssPixel`：`ev.offsetX * hud.cssPixel`。
- 同一套布局在手机竖屏和宽屏上都好看并不总能做到。差别太大时做两个 `.zui`，按屏幕比例打开其中一个，往往比一套复杂的布局省事。
