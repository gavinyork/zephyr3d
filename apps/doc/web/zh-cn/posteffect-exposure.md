# 曝光

色调映射之前乘到场景上的曝光决定了画面整体有多亮。固定的曝光只适合亮度不怎么变的场景：太阳落山、走进室内、入夜之后，画面会整体变黑或过曝。
**自动曝光**像人眼和相机一样，持续测量画面亮度并逐渐适应。**局部曝光**处理同一画面内的大反差，例如逆光时明亮的天空和阴影里的前景。
两者都在[色调映射](zh-cn/posteffect-tonemap.md)这一步完成。

## 示例

下面是物理光照模式下的一个小广场，太阳在房子后面，相机逆光。点 **Noon**、**Sunset**、**Night** 会让太阳瞬间跳到正午、日落和夜晚，可以看到曝光逐渐跟上：变亮快，变暗慢。关闭 **Enabled**（自动曝光）后，画面固定在相机自身的曝光，也就是晴天正午的 Sunny 16，日落后很快变黑，夜里只看得见路灯。

<div class="showcase" case="tut-96"></div>

自动曝光推荐配合物理光照模式使用，原因见下文“两种模式”一节：

<<< @/../src/tut-96/main.js#physical

## 自动曝光

<<< @/../src/tut-96/main.js#auto

开启后，每帧以中心加权的方式测量画面亮度的对数平均值，再向目标曝光逐渐靠近。`autoExposureSpeedUp`（默认 3）和 `autoExposureSpeedDown`（默认 1）分别是画面变亮、变暗时的适应速度，单位是每秒的指数速率：3 表示一秒内完成 95% 的变化，1 表示一秒内完成 63%。和人眼一样，从暗处到亮处适应得快，从亮处到暗处适应得慢。

开启自动曝光后，相机自身的曝光就不再影响画面，只作为适应的起点：物理模式下是光圈、快门、ISO 和 `exposureCompensation`，legacy 模式下是 `toneMapExposure`。要整体调亮或调暗，改用 `autoExposureBias`（单位为档，正值变亮）。

### 两种模式

| `autoExposureMode` | 画面亮度怎么定 |
| --- | --- |
| `'perceptual'`（默认） | 按人眼的感受：画面的绝对亮度越低，看起来越暗，晴天也比办公室更亮。之后再叠加补偿曲线 |
| `'curve'` | 先把每个画面都调到同样的中灰亮度，明暗差别全靠补偿曲线；没有曲线时，任何画面看起来都一样亮 |

`'perceptual'` 依赖物理单位（cd/m²）。legacy 模式下场景亮度不是物理量，`'perceptual'` 退化为把每个画面都调到中灰，补偿曲线也不起作用。`'curve'` 在 legacy 模式下仍会应用曲线，但曲线横轴的 EV100 是由 legacy 数值换算出来的，没有实际意义，只能靠反复试。

### 补偿曲线

`autoExposureCurve` 按画面亮度决定额外加减多少档。横轴是画面平均亮度的 EV100，范围 -10（星光下的夜晚）到 20（强烈阳光）；纵轴是档数，正值变亮。参考：晴天约 15，昏暗的房间约 3，月夜约 -4。

新建的相机自带默认曲线 `Tonemap.createDefaultAutoExposureCurve()`：EV100 8 以上（明亮的室内到白天）保持不变，更暗的画面逐渐压暗，深暮光（-5）压 2 档，星光夜晚（-10）压 5 档。人眼在暗处并不会完全适应，压暗后夜晚看起来才像夜晚。示例中的 **Night curve** 就是在这条默认曲线和 `null`（不补偿）之间切换。

自定义曲线用 `@zephyr3d/base` 的 `Interpolator`，输入是 EV100，输出是档数，按顺序给出控制点：

```javascript
import { Interpolator } from '@zephyr3d/base';

// 暮光以下压暗得比默认曲线更狠
camera.autoExposureCurve = new Interpolator(
  'linear',
  'number',
  new Float32Array([-10, -4, 6, 20]),
  new Float32Array([-6, -3, 0, 0])
);
```

编辑器中可以直接在曲线编辑器里拖动控制点（相机属性 **Curve**）。

### 适应范围

`autoExposureMinEV100`（默认 -10）和 `autoExposureMaxEV100`（默认 20）限定适应的范围。比下限更暗的画面按下限的亮度曝光，看起来就更暗；比上限更亮的画面按上限曝光，看起来就更亮。想让夜晚、洞穴保持黑暗，就调高下限；想让雪地、强光保持刺眼，就调低上限。

### 镜头切换

传送、切换相机、加载新场景这类镜头切换之后，调用 `camera.resetAutoExposure()`，下一帧会直接取新画面的曝光，不再经历一段适应过程。

## 局部曝光

<<< @/../src/tut-96/main.js#local

全局曝光只有一个值。逆光、日落、从室内看窗外这类画面里，亮区和暗区相差好几档，一个曝光值顾不了两头：按平均亮度曝光，天空过曝成白色，阴影里一片黑。

局部曝光把每个像素的亮度分成两部分：所在区域的整体亮度（基础层），以及区域内的细节。基础层向中间亮度靠拢，细节原样加回。这样大块的亮区被压暗、大块的暗区被提亮，纹理和轮廓的对比则保持不变。区域由双边网格求得，亮区和暗区之间的边界保持清晰。中间亮度在开启自动曝光时取适应的目标，否则取当前曝光下的中灰。

**新建的相机默认开启局部曝光**，高光和阴影对比度都是 0.8。在加入这项功能之前保存的场景，加载后两者为 1，即关闭。两个对比度和 `localExposureDetailStrength` 都为 1 时，局部曝光不会运行，不产生开销。局部曝光不依赖自动曝光，可以单独使用。

| 属性 | 默认值 | 作用 |
| --- | --- | --- |
| `localExposureHighlightContrast` | `0.8` | 大块亮区保留多少亮度：1 全部保留，越小越向中间亮度压暗 |
| `localExposureShadowContrast` | `0.8` | 大块暗区保留多少暗度：越小越提亮。要让夜晚、洞穴保持黑暗，设为 1 |
| `localExposureDetailStrength` | `1` | 区域内细节的对比度，大于 1 更锐利，小于 1 更柔和 |
| `localExposureBlurredLuminanceBlend` | `0.6` | 划分区域时宽模糊所占的比例：越高，区域之间的过渡越柔和宽广，但亮暗交界处可能出现光晕；越低，越贴合边缘 |
| `localExposureBlurredLuminanceKernelSizePercent` | `50` | 宽模糊的直径，占画面宽度的百分比 |
| `localExposureMiddleGreyBias` | `0` | 区域靠拢的目标亮度，单位为档，正值整体变亮 |
| `localExposureHighlightThreshold` / `localExposureShadowThreshold` | `0` | 比中间亮度高、低多少档以内保持原样 |
| `localExposureHighlightThresholdStrength` / `localExposureShadowThresholdStrength` | `1` | 越过阈值后处理切入的快慢：1 立即切入，越小越平缓 |
| `localExposureResolution` | `'quarter'` | 读取画面的分辨率。网格的一个单元在 `'quarter'` 下覆盖 256×256 像素，在 `'half'` 下覆盖 128×128 像素：`'quarter'` 的开销约为 `'half'` 的四分之一，`'half'` 更贴合亮暗区域的轮廓 |

调整建议：

- 从默认的 0.8 开始调。对比度压得太低，画面会发灰、失去层次，像处理过度的 HDR 照片。
- 只想压住天空、不想提亮阴影：`localExposureShadowContrast` 保持 1。
- 亮暗交界处（例如天空和屋顶的轮廓）出现光晕：降低 `localExposureBlurredLuminanceBlend`，或改用 `'half'`。

## 编辑器中的属性

自动曝光在相机属性的 **PostProcessing > ToneMap** 分组里：**Auto Exposure**、**Mode**、**Min EV100**、**Max EV100**、**Bias (EV)**、**Curve**、**Speed To Bright**、**Speed To Dark**。物理模式下的曝光补偿 `exposureCompensation` 也在这一组，名为 **Compensation (EV)**。

局部曝光在 **PostProcessing > LocalExposure** 分组里，属性名与上表对应，例如 **Highlight Contrast**、**Shadow Contrast**、**Resolution**。

## 限制与坑

- 两者都需要开启色调映射，并且设备能渲染到半精度浮点纹理：WebGPU 都可以，WebGL2 要看 `textureCaps.supportHalfFloatColorBuffer`。条件不满足时会静默关闭，画面回到相机自身的曝光。示例中做了检测：

  <<< @/../src/tut-96/main.js#caps

- 自动曝光会把暗处的一切一起提亮。如果暗场景里出现了不该有的亮斑或噪点，先关掉自动曝光，确认是不是光照本身的问题，例如全局光照还没收敛时残留的亮度。
- 开启自动曝光后，`exposureCompensation` 和 `toneMapExposure` 都不再影响画面，整体亮度改用 `autoExposureBias` 调整。
