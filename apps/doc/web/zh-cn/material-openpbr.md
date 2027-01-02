# OpenPBR 材质

`OpenPBRMaterial` 按 [OpenPBR Surface](https://academysoftwarefoundation.github.io/OpenPBR/) 规范描述表面：最下面是金属或非金属的基底，上面可以覆盖一层清漆，最外面再覆盖一层绒毛或灰尘。上层反射掉的光不会再到达下层，所以各层可以任意叠加，不会越叠越亮。

拉丝金属、车漆、上了油的木头、天鹅绒、陶土、烧蓝的钢，都用这一个材质表现。

## 示例

<div class="showcase" case="tut-112"></div>

六个球从左到右、从上到下依次是粗糙的黄金、拉丝钢、陶土、车漆、天鹅绒和烧蓝的钢，每个球有一个滑条，调的是对这种表面影响最大的那个属性。勾选 **glTF material** 会把它们换成 `PBRMetallicRoughnessMaterial` 里最接近的设置，可以来回切换对比。

> 下文代码取自这个示例，省略了 import 与应用初始化。

## 什么时候用它

`PBRMetallicRoughnessMaterial` 仍然是默认选择：导入 glTF 得到的就是它。遇到下面这些表面时换用 `OpenPBRMaterial`：

| 表面 | 换用后的区别 |
| --- | --- |
| 粗糙的金属 | 不会随粗糙度升高而变暗，颜色更饱满 |
| 金、铜等边缘有颜色的金属 | 可以单独设置边缘的颜色 |
| 陶土、石膏、混凝土、积灰的表面 | 受光面更平，不像塑料球那样向边缘逐渐变暗 |
| 车漆、上漆的木头、打湿的石头 | 漆面下的颜色会变深、变浓，底层的高光也会被粗糙的漆面模糊 |
| 布料、灰尘 | 绒毛有自己的颜色，并遮住下面的表面 |
| 肥皂膜、油膜、烧蓝的钢 | 按薄膜的真实厚度得到颜色，金属上同样有效 |
| 玻璃、液体、冰 | 磨砂玻璃后的东西贴近时清楚、远处模糊；影子是淡的；可以做窗玻璃、肥皂泡和牛奶，见[玻璃与液体](zh-cn/material-glass.md) |

次表面散射不在 `OpenPBRMaterial` 里，皮肤见[皮肤与次表面散射](zh-cn/material-skin.md)。

### 从 glTF 材质换过来

颜色贴图、法线贴图、金属粗糙度贴图可以原样使用，改的是属性名和几个默认值：

| `PBRMetallicRoughnessMaterial` | `OpenPBRMaterial` | 注意 |
| --- | --- | --- |
| `albedoColor`、`albedoTexture` | 相同 | |
| `metallic`（默认 1） | `baseMetalness`（默认 0） | 金属要显式设为 1 |
| `roughness`（默认 1） | `specularRoughness`（默认 0.3） | |
| `metallicRoughnessTexture` | `metalnessRoughnessTexture` | 通道相同：G 粗糙度，B 金属度 |
| `anisotropy`、`anisotropyDirection` | `specularRoughnessAnisotropy`、`anisotropyDirection` | 没有负值，要横过来就把方向转 90° |
| `clearcoat`、`clearcoatIntensity`、`clearcoatRoughnessFactor` | `coatWeight`、`coatRoughness` | `coatWeight` 大于 0 就开启，不需要单独的开关 |
| `sheen`、`sheenColorFactor`、`sheenRoughnessFactor` | `fuzzWeight`、`fuzzColor`、`fuzzRoughness` | 同上 |
| `iridescence`、`iridescenceFactor`、`iridescenceThicknessMax` | `thinFilmWeight`、`thinFilmThickness` | 厚度的单位是**微米**，不是纳米 |
| `transmission`、`transmissionFactor` | `transmissionWeight` | 大于 0 就开启，不需要单独的开关 |
| `thicknessFactor`、`thicknessTexture` | `geometryThickness`、`transmissionTexture` | 贴图通道相同：R 透射的强弱，G 厚度，两张合成一张 |
| `attenuationColor`、`attenuationDistance` | `transmissionColor`、`transmissionDepth` | `albedoColor` 不再给玻璃染色，颜色都放在 `transmissionColor` 里 |

## 环境决定了一半的效果

<<< @/../src/tut-112/main.js#environment

金属和漆面的样子就是周围环境的倒影。只有一盏灯、没有环境光照时，它们除了高光点以外几乎全黑，怎么调参数都不对。先放一个有明有暗的环境，再调材质。环境光照的设置见[间接光照](zh-cn/lighting-indirect.md)。

## 基底

### 金属

<<< @/../src/tut-112/main.js#metal

`albedoColor` 是正对着看时反射的颜色，`specularColor` 是边缘处反射的颜色。默认的白色表示边缘照常变亮，适合大多数金属；调暗或染色可以得到金、铜、钢的边缘。

`baseMetalness` 只在磨损的漆面边缘、灰尘边界这类地方取中间值，一般来自贴图，整块表面不是 0 就是 1。

### 拉丝金属

<<< @/../src/tut-112/main.js#brushed

高光沿 `anisotropyDirection` 拉长，方向与拉丝**垂直**：拉丝沿贴图 U 方向时设为 90。角度从网格的切线算起；网格没有切线时按贴图坐标推算，所以网格至少要有 UV。

`specularRoughness` 太小时看不出效果，从 0.3 以上开始调。

### 陶土与灰尘

<<< @/../src/tut-112/main.js#clay

`baseDiffuseRoughness` 为 0 时，受光面向明暗交界处逐渐变暗，像纸和塑料。越高越平，像陶土、石膏、月球表面。光从相机背后照过来时差别最明显。它只影响非金属。

### 非金属的高光

非金属的反射由 `specularIor` 决定，默认 1.5 适合塑料、木头、石头，水用 1.33，宝石用 1.76 以上。多数表面不需要改。想让表面完全没有高光，用 `specularWeight = 0`，不要只把粗糙度调到 1。

## 薄膜

<<< @/../src/tut-112/main.js#film

颜色由 `thinFilmThickness` 决定，`thinFilmIor` 决定颜色有多浓：它与下面那层的折射率差得越多，颜色越浓。两类常见用法的取值差别很大：

| 效果 | 基底 | `thinFilmIor` | `thinFilmThickness`（微米） |
| --- | --- | --- | --- |
| 烧蓝的钢、阳极氧化的钛 | 灰色金属 | 2.4 | 0.02 稻草黄，0.03 古铜，0.04 紫，0.05 蓝 |
| 肥皂膜、油膜、甲虫壳 | 黑色非金属 | 1.33～2 | 0.2～0.6 |

厚度超过 0.7 后颜色逐渐褪成浅粉和浅绿。用贴图让厚度缓慢变化，会比整块均匀的颜色自然得多。

## 清漆

<<< @/../src/tut-112/main.js#coat

清漆有自己的粗糙度和法线贴图。底层凹凸、漆面光滑（车漆、上漆的木纹），就只给底层法线贴图；漆面本身有橘皮纹或雨滴，再给 `coatNormalTexture`。

- 漆面下的颜色会自动变深、变浓，这是光在漆层里来回反射的结果，木头上油、石头打湿都是这个道理。需要保持原色时把 `coatDarkening` 调到 0。
- `coatColor` 给漆面下的东西染色，漆面自己的高光保持白色，适合琥珀色的清漆和糖果漆。
- `coatWeight` 取中间值表示漆面磨掉了一部分，一般来自贴图。

## 绒毛

<<< @/../src/tut-112/main.js#fuzz

`fuzzRoughness` 决定亮边从轮廓向内延伸多远：0.2 是缎面那样的窄边，0.5 是天鹅绒，1 是均匀覆盖整个表面的灰尘。底色用深色，绒毛用亮色，天鹅绒的感觉最明显。

## 贴图

每张贴图都与对应的属性**相乘**，所以挂上贴图后要把属性设为 1（或所需的最大值）。对应的层没有开启时，它的贴图不起作用。

| 贴图 | 通道 |
| --- | --- |
| `metalnessRoughnessTexture` | G 粗糙度，B 金属度 |
| `specularColorTexture` | RGB 颜色，A 强度 |
| `anisotropyTexture` | RG 方向（与法线贴图一样编码），B 强度 |
| `thinFilmTexture` | R 强度，G 厚度 |
| `coatTexture` | R 覆盖程度，G 粗糙度 |
| `coatNormalTexture` | 清漆的法线 |
| `fuzzTexture` | RGB 颜色，A 粗糙度 |

`specularColorTexture` 和 `fuzzTexture` 存的是颜色，按默认方式加载；其余存的是数据，加载时要传 `linearColorSpace: true`。

## 性能

没有开启的层不产生任何开销。只用基底时，它与 `PBRMetallicRoughnessMaterial` 的开销基本相同；同时有太阳和面光源时多约 12%～15%。

下面是让材质铺满 2560×1440 屏幕时，光照 pass 比只用基底多出的 GPU 时间，在 AMD Radeon 780M 集成显卡上测得：

| 开启的层 | 太阳 + 环境光 | 再加 24 盏点光源 |
| --- | --- | --- |
| 只用基底（总时间） | 1.9 ms | 4.5 ms |
| 漫反射粗糙度 | 几乎没有 | +1.4 ms |
| 各向异性 | 几乎没有 | +0.6 ms |
| 绒毛 | 几乎没有 | +0.5 ms |
| 清漆 | +0.4 ms | +1.8 ms |
| 薄膜（非金属） | +0.7 ms | +4.1 ms |
| 薄膜（金属） | +1.2 ms | +7.8 ms |

开销随表面占的屏幕面积和照到它的灯的数量增长。**薄膜对每盏灯都要单独计算颜色**，适合用在小面积的物件上；很多灯同时照到的大面积地面或墙面不要开薄膜。

## 限制

- **不要同时挂满所有贴图。** 一个着色器能用的贴图数量有限，阴影和环境光照也要占用。所有层同时开启并挂满贴图时，WebGPU 刚好到达上限，在 WebGL2 上会超出，材质会失效。需要用到的层很多时，把数值均匀的层改用属性控制，不挂贴图。
- **权重从 0 变为非 0 时要编译新的着色器**，第一次可能卡顿一下。要在运行中逐渐淡入清漆或灰尘，从 0.001 这样的小值开始，而不是 0。
- **[SSR](zh-cn/posteffect-ssr.md) 只追踪一层反射。** 有清漆时追踪的是漆面的反射，漆面下的底层仍然反射环境贴图；清漆磨损时按覆盖程度在两者之间过渡。

## 在编辑器中使用

`/assets/@builtins/materials/openpbr.zmtl` 是内置的 OpenPBR 材质。它是只读的：右键点击它，选 `Create Material Instance` 在自己的目录里创建一个实例，再编辑这个实例。属性名与上文一致，首字母大写。某一层的强度为 0 时，这一层的其他属性不可编辑。

## 相关

- [玻璃与液体](zh-cn/material-glass.md) —— 同一个材质的透射
- [网格及材质](zh-cn/mesh-material.md) —— 网格、材质和贴图的基本用法
- [间接光照](zh-cn/lighting-indirect.md) —— 环境光照与反射
- [皮肤与次表面散射](zh-cn/material-skin.md) —— 皮肤等光线会透入的表面
