# 屏幕空间反射（SSR）

环境光（IBL）提供的高光反射来自预先烘焙的天空，里面没有场景中的物体：光滑地面上的方块、柱子不会在地面上留下倒影。
屏幕空间反射（Screen Space Reflections，SSR）在当前画面里追踪反射光线，找到它命中的可见像素，用那里的颜色代替环境反射。
它只能反射屏幕上看得见的东西，追不到的部分仍然回退到环境反射。

## 最小用法

<<< @/../src/tut-49/main.js#camera

TAA 不是必需的，但推荐同时开启：SSR 的光线逐帧随机，时域累积之后剩下的噪点由 TAA 抹掉。

下面的示例中，地面上的物体在 SSR 开启时有倒影，关闭后地面只反射天空。左上角面板可以调地面的粗糙度和 SSR 的几项主要参数；左键拖动旋转视角，滚轮缩放。

<div class="showcase" case="tut-49"></div>

SSR 代替的是环境光的反射，所以场景必须有环境光。示例用大气散射天空烘焙 IBL：

<<< @/../src/tut-49/main.js#environment

## 工作方式

了解这几步，后面的参数才好理解：

1. **追踪**：每个接收 SSR 的像素按自己的粗糙度，从 GGX 分布里抽一条反射光线，在深度金字塔中逐步推进，直到命中可见表面或走完步数。默认半分辨率，每 2×2 像素追一条，负责追踪的像素逐帧轮换。
2. **解析**：每个像素复用周围像素的光线，按自身的 BRDF 加权求平均。粗糙表面的反射因此是按物理规律变模糊的，不需要单独的模糊滤波。没有命中的光线取环境反射。
3. **时域累积**：结果与按运动矢量重投影的历史混合，逐帧降低随机光线带来的噪点。

## 哪些表面接收 SSR

`camera.SSR` 只是总开关。像素是否接收 SSR 由材质的 `receiveSSR` 决定（默认 `true`，编辑器中为材质属性 **ReceiveSSR**），并且只对满足以下条件的材质生效：

- 不透明（`blendMode` 为 `'none'`），且不读取场景颜色（折射、透射材质不接收，透过它们看到的表面也还没有加上 SSR 的反射，见[玻璃与液体](zh-cn/material-glass.md#限制)）；
- 使用 PBR 光照模型：`PBRMetallicRoughnessMaterial`、`PBRSpecularGlossinessMaterial`、`OpenPBRMaterial`、编辑器中的 PBR 蓝图材质和地形。Lambert、Blinn-Phong、无光照材质和草地不接收。

关闭 `receiveSSR` 的表面保留自己的环境反射。如果一帧中可见的表面都不接收 SSR，这一帧会整个跳过 SSR，不产生它的开销。示例面板里的 **Floor receives SSR** 就是在切换地面材质的这个属性：

<<< @/../src/tut-49/main.js#controls

水面的反射由水面材质自己追踪，不受 `camera.SSR` 和本页参数影响，见[水面](zh-cn/water.md)。

## 调参与取舍

| 属性 | 默认值 | 作用 |
| --- | --- | --- |
| `ssrMaxRoughness` | `0.55` | 粗糙度超过这个值的表面不追踪，保留环境反射；低于它 0.1 的区间内逐渐交给环境反射，不会出现分界线 |
| `ssrMaxDistance` | `64` | 光线最远追踪多远（场景单位）。更远的物体不会出现在反射里 |
| `ssrIterations` | `96` | 每条光线的步数。步数不够时，细小物体会被跳过 |
| `ssrThickness` | `0.9` | 光线穿到表面后方多深仍算命中（场景单位）。只在 `ssrTraceMethod` 为 `'hierarchical'` 时使用；默认的 `'march'` 每步落到深度后方、且不超过一步的深度就算命中，不看这个值 |
| `ssrHalfResolution` | `true` | 每 2×2 像素追一条光线，追踪开销约为全分辨率的四分之一 |
| `ssrTemporal` | `true` | 时域累积 |
| `ssrTemporalWeight` | `0.95` | 历史所占比例的上限，0～1 |
| `ssrBRDFBias` | `0.3` | GGX 分布边缘有多大比例不采样，0～0.95 |

编辑器中这些参数在相机属性的 **PostProcessing > SSR** 分组里，名称去掉了 `ssr` 前缀（如 **MaxDistance**、**Thickness**），只有 `ssrMaxRoughness` 显示为 **RoughnessThreshold**、`ssrIterations` 显示为 **MaxSteps**。

按症状调整：

- **反射断裂、物体倒影上有缝或条纹**：光线从物体后方穿过时没有算作命中。`ssrTraceMethod` 为 `'hierarchical'` 时增大 `ssrThickness`；细杆、栏杆这类细小物体还要增大 `ssrIterations`。
- **倒影拖出一条尾巴，或出现物体背面不该有的颜色**：光线从物体背后经过也算作命中了。`ssrTraceMethod` 为 `'hierarchical'` 时是 `ssrThickness` 太大，减小它。
- **远处的物体没有倒影**：增大 `ssrMaxDistance`。以厘米为单位建模的场景需要按比例放大 `ssrMaxDistance` 和 `ssrThickness`。
- **粗糙表面噪点多**：保持 `ssrTemporal` 开启并打开 TAA；提高 `ssrBRDFBias` 能继续降噪，代价是粗糙反射看起来比实际略清晰。
- **物体移动或光照变化时反射跟得慢、有残影**：降低 `ssrTemporalWeight`。镜面在历史中保留的帧数本来就比粗糙表面少，残影主要出现在粗糙表面上。
- **镜面反射不够锐利、边缘闪烁**：关闭 `ssrHalfResolution`，追踪开销约增至 4 倍。
- **更粗糙的表面也想反射物体**：提高 `ssrMaxRoughness`。粗糙表面的光线方向分散，噪点更多，而它的反射本身就很模糊，换成环境反射往往看不出差别，所以默认只追到 0.55。

## 限制与坑

- **只反射屏幕上看得见的东西**。画面外、被前景挡住、在相机背后的物体都不会出现在反射里。这些位置回退到环境反射，靠近画面边缘的反射会渐隐。
- **场景必须有环境光**。`scene.env.light.type` 为 `'none'` 时 SSR 不运行，也没有警告。`'ibl'`、`'constant'`、`'hemisphere'` 都可以，光线没有命中时取对应的环境反射。
- **WebGL2 和 WebGPU 都支持**。Firefox 161 的 WebGPU 在回放 render bundle 时忽略模板参考值，而 SSR 正是靠模板标记接收表面，所以在这类浏览器上 SSR 画不出来。可以用设备能力检测，检测到时关闭 SSR，表面回到自己的环境反射：

  <<< @/../src/tut-49/main.js#caps

- **已废弃的属性**：`ssrStride`、`ssrCalcThickness`、`ssrBlurScale`、`ssrBlurDepthCutoff`、`ssrBlurKernelSize`、`ssrBlurStdDev`、`ssrRoughnessFactor` 属于旧版逐步追踪加模糊的实现，现在设置了也没有效果，可以从代码中删掉。
- `camera.HiZ` 不再是 SSR 的前提：SSR 会自己生成需要的深度金字塔。
