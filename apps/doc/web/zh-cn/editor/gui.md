# 制作界面

HUD、菜单、设置页都可以在编辑器里用鼠标摆出来，存成 `.zui` 文件，由脚本决定按钮做什么。本页先做一个能用的主菜单，再介绍界面窗口的各部分。元素和布局的概念见[游戏界面](zh-cn/gui-intro.md)一章。

---

## 做一个主菜单

目标：游戏开始时显示标题和两个按钮，**Start** 关闭菜单，**Full Screen** 进入全屏。

### 1. 新建文件

在资产视图的 `/assets` 下新建目录 `ui`，进入后右键选择 **Create New → User Interface...**，名字填 `menu`。界面窗口随即打开，中间的方框就是屏幕，默认 1920×1080。以后双击 `menu.zui` 可以再次打开。

### 2. 铺满屏幕的底色

1. 从左上方的列表把 **Box** 拖到画布上。
2. 右侧面板顶部是元素的名字，改成 `shade`。
3. 点名字下方的锚点按钮（画着小方框的方形按钮），**按住 Ctrl** 点右下角的 **Fill**。盒子铺满整个屏幕，换成别的屏幕比例也一样。不按 Ctrl 时只改变锚点，元素留在原处。
4. 在下方属性里把 **Color** 改成半透明的黑色，**CornerRadius** 改成 0。

### 3. 一列内容

1. 保持 `shade` 选中，**双击**列表里的 **Column (VBox)**。双击会把新元素放进选中的容器。
2. 在 **In Box** 下把 **HAlign** 和 **VAlign** 都改成 **Center**，让这一列位于屏幕正中。
3. 把 **Width** 设为 420，**Spacing** 设为 24。此时列里没有内容，高度为 0，画布上只看到一条线。

### 4. 标题和按钮

1. 保持 `column` 选中，双击 **Text**。把 **Text** 改成游戏的名字，**FontSize** 改成 72，**Align** 改成 **Center**。
2. 双击 **Button**。标题不是容器，所以按钮加在它后面，仍在同一列里。把名字改成 `start`，**Height** 设为 72。
3. 按 `Ctrl+D` 复制一份，名字改成 `fullscreen`。这里不要再次双击 **Button**：按钮自己也是容器，新按钮会放到它里面。
4. 按钮上的字是它里面的 Text。在左下方的元素树里选中两个按钮下面的 Text，分别改成 `Start` 和 `Full Screen`。

**元素的名字很重要**，脚本靠名字找到它们。

### 5. 菜单的行为

点画布以外的空白处取消选择，右侧显示整个文档的属性：

- 勾选 **Modal**：菜单打开时，游戏收不到输入。
- **DefaultFocus** 填 `start`：用键盘或手柄时最先选中它。

在 `/assets/ui` 下新建脚本 `menu.ts`（**Create New → Typescript...**），内容如下：

```ts
import type { UIDocument } from '@zephyr3d/scene';
import { RuntimeScript, UIButton } from '@zephyr3d/scene';

export default class extends RuntimeScript<UIDocument> {
  onAttached(menu: UIDocument) {
    menu.get('start', UIButton).on('click', () => menu.close());
    menu.get('fullscreen', UIButton).on('click', () => document.documentElement.requestFullscreen());
  }
}
```

回到界面窗口，在文档属性最下面点 **\<Add Script\>** 旁的加号，展开新出现的 **Scripts[0]**，把 `menu.ts` 从资产视图拖到它的文件框里。按 `Ctrl+S` 保存。

### 6. 随场景显示

在场景层级中选中场景根节点，在属性面板的 **User Interface** 组里点 **\<Add UI File\>** 旁的加号，把 `menu.zui` 拖到文件框里。保存场景后点工具栏上的运行按钮，菜单就出现在游戏画面上。用方向键和 Enter 也能操作。

---

## 从脚本打开

不是一开始就显示的界面由脚本打开。例如按 Esc 打开暂停菜单，把这个脚本挂到场景上：

```ts
import type { Scene } from '@zephyr3d/scene';
import { getEngine, getInput, RuntimeScript } from '@zephyr3d/scene';

const MENU = '/assets/ui/pause.zui';

export default class extends RuntimeScript<Scene> {
  onUpdate() {
    if (getInput().keyPressed('Escape')) {
      getEngine().ui.open(MENU);
    }
  }
}
```

菜单是模态的，打开后脚本收不到按键，所以不会重复打开。菜单自己的脚本监听 `cancel` 事件，在再次按 Esc 时关闭：`menu.on('cancel', () => menu.close())`。

> 第一人称游戏锁定鼠标时，浏览器把 Esc 用于解除锁定，脚本收不到这次按键。这类游戏换用别的键，如 `KeyP` 或 `Tab`。

---

## 界面窗口

**左侧**上方是可以添加的元素，拖到画布或元素树上，或者双击加进选中的容器。项目里自己写的元素类列在 **Project** 下面。下方是元素树，拖动可以改变从属和次序，靠下的画在上面。

**中间**是画布。滚轮缩放，按住中键或空格拖动平移，`F` 显示整个屏幕。

| 操作 | 方式 |
| --- | --- |
| 移动、改变大小 | 拖动元素或它的控制点。按住 Shift 只沿一个方向，按住 Alt 暂时不吸附 |
| 微调 | 方向键移动 1，Shift + 方向键移动 10 |
| 多选 | Ctrl 或 Shift 点击。修改属性时对所有选中的元素生效 |
| 选中外层容器 | Esc |
| 复制、粘贴、就地复制、删除 | `Ctrl+C`、`Ctrl+V`、`Ctrl+D`、`Delete`，可以跨文件粘贴 |
| 对齐 | 工具栏的 Left、Center、Right、Top、Middle、Bottom。选中一个时相对于画布，选中多个时相互对齐 |
| 套上容器 | 右键 → **Wrap In** |
| 添加图片 | 从资产视图把图片、图集或另一个 `.zui` 拖到画布上 |

**右侧**依次是名字、样式、在容器中的位置、[数据绑定](zh-cn/gui-data.md)和元素的属性。属性名旁有链条图标的已经绑定，这里填的只是样例。被容器排列的元素（在一列、一行、网格中）没有 X 和 Y，拖动它改变的是次序。

工具栏上还有：

- **屏幕大小**：点开后选择 21:9、4:3、手机横屏和竖屏等，检查布局是否仍然合适。手机屏幕会用阴影标出刘海和底部横条占用的区域，贴边的内容应放在 **Safe Area** 里避开它们。
- **语言**：项目有[多种语言](zh-cn/gui-language.md)时，选择用哪一种显示。
- **虚线框按钮**：显示所有元素的轮廓，找不到某个元素时很有用。
- **播放按钮**：在窗口里试用，按钮、滑块、输入框都会有反应，**但不运行脚本**。按 Esc 返回。完整的行为要运行游戏才能看到。

---

## 限制与注意事项

- 界面窗口的修改与场景分开保存，有各自的撤销记录。
- 画布里的文字默认使用本机的系统字体，玩家机器上的样子和宽度会略有不同，见[字体](zh-cn/gui-controls.md#字体)。
- 文件是启动时读取的，修改 `.zui` 后需要重新运行游戏。
- 移动或重命名 `.zui` 后，场景和其他界面中的引用仍然有效；脚本里写的路径见[资产管理](zh-cn/editor/content-browser.md)中的说明。

---

## 接下来

- 多个界面共用一套外观，按钮和窗口使用图片：[主题、图集与复用](zh-cn/editor/gui-theme-atlas.md)。
- 滑块、输入框、标签页的事件：[控件与外观](zh-cn/gui-controls.md)。
- 金币、血量、背包自动跟着数据变：[数据绑定](zh-cn/gui-data.md)。
- 把界面翻译成几种语言：[多语言](zh-cn/gui-language.md)。
- 背包的拖放：[拖放](zh-cn/gui-drag.md)；手机上的摇杆：[触摸屏上的操作](zh-cn/gui-touch.md)。
- 血条和名字标签：[跟随场景物体](zh-cn/gui-scene.md)。
