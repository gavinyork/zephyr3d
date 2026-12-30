# 场景编辑

## 场景管理

**创建场景**：
- 菜单路径：`Scene → New Scene`

**保存场景**：
- 快捷键：`Ctrl+S`
- 菜单路径：`Scene → Save Scene`

## 创建对象
- 在主菜单Add子菜单中可向场景添加：
  - 内置网格对象(Box, Sphere, Plane, Cylinder, Torus, Tetrahedron)
  - 灯光(平行光，点光源，聚光灯，矩形面光源)
  - 摄像机(透视、正交)
  - 文本(TextSprite、MSDFText、MSDFTextSprite)
  - Sprite
  - 粒子系统
  - 水体
  - 局部雾，以及没有雾的空间(参见[雾](zh-cn/fog.md))
  - 导航网格(参见[编辑器中的导航](zh-cn/editor/navigation.md))
  - 地形
  - 植被(Foliage)
- 从 Add 菜单添加的对象会先跟随鼠标移动，在视口中单击左键放下，按 `Esc` 取消。
- 可在资产视图中拖动预制体(模型等)到Viewport将其添加到场景。

<video src="https://cdn.zephyr3d.org/doc/assets/videos/add-object-1080p.mp4" controls width="640">
  您的浏览器不支持 video 标签。
</video>

## 编辑节点变换
- 平移变换
  - 激活：`W` 键或工具栏平移按钮
  - 功能：
    - 拖拽坐标轴进行单轴平移
    - 拖拽平面进行平面内自由平移
    - 拖拽中心立方体实现表面放置效果

- 缩放变换：
  - 激活：`R` 键或工具栏缩放按钮
  - 功能：
    - 拖拽坐标轴进行单轴缩放
    - 拖拽中心立方体进行均匀缩放

- 旋转变换：
  - 激活：`E` 键或工具栏旋转按钮
  - 功能：
    - 拖拽坐标轴圆环进行轴向旋转
    - 点击空白区域进入轨迹球自由旋转模式

<video src="https://cdn.zephyr3d.org/doc/assets/videos/transform-object-1080p.mp4" controls width="640">
  您的浏览器不支持 video 标签。
</video>

## 节点操作
- `Ctrl + D`或使用工具栏的复制粘贴按钮可以复制当前选中对象
- `Delete`删除当前选中节点

<video src="https://cdn.zephyr3d.org/doc/assets/videos/duplicate-object-1080p.mp4" controls width="640">
  您的浏览器不支持 video 标签。
</video>

## 编辑属性

当选中场景对象，可以在右侧Inspector编辑属性：
- Transform；
- 可见性；
- 绑定脚本；
- 动画属性；

网格节点还有几项与[细节层次（LOD）](zh-cn/mesh-lod.md)相关的属性：

- **ForcedLod**：固定使用某一级 LOD，-1 表示按距离自动选择
- **MinLod**：按距离选择时允许的最精细一级

## 视口显示

主菜单 **View** 中的开关只影响编辑器视口，不会保存到场景：

- **Grid**：显示地面网格
- **Wireframe**：把视口里所有对象（网格、粒子、精灵、头发、地形、水体、草）画成三角形的边，跟随当前的 LOD。带索引几何的线框需要从 GPU 读回数据后生成，打开后会晚几帧出现
- **LOD Coloration**：按 LOD 级别给网格着色（白、红、绿、蓝、黄、品红、青、紫依次对应第 0 到第 7 级），没有 LOD 的网格为白色
- **Shadow Cache**：对开启了 ShadowCaching 的平行光，按本帧阴影的绘制方式给画面着色：红色为重画了缓存的物体，蓝色为只重画了会动的物体，绿色为直接来自缓存。见[阴影缓存](zh-cn/shadow-intro.md#阴影缓存)
- **Show Nav Meshes**：显示场景中所有的导航网格，不必选中它们。绿色为与场景一致，橙色为需要重新生成

## 特殊编辑

某些节点需要特殊的编辑方式，例如地形需要使用笔刷编辑地貌和地表纹理。对于这类节点，选中后可通过点击工具栏中的编辑按钮进入特殊编辑模式，再次点击该按钮则退出特殊编辑模式

<video src="https://cdn.zephyr3d.org/doc/assets/videos/edit-object-1080p.mp4" controls width="640">
  您的浏览器不支持 video 标签。
</video>
