# 水面

`Water` 是用于渲染大范围动态水面的场景节点。它会围绕摄像机使用 clipmap 网格，并通过 `WaterMaterial` 采样场景颜色和场景深度，用于折射和基于深度的水体着色。

它适合海洋、湖泊、水池、河流，或任何不适合直接铺满普通网格的大面积水面。

## 基本设置

```ts
import {
  FFTWaveGenerator,
  FBMWaveGenerator,
  GerstnerWaveGenerator,
  Water
} from '@zephyr3d/scene';
import { Vector2, Vector3 } from '@zephyr3d/base';

const water = new Water(scene);
water.parent = scene.rootNode;

// X/Z 缩放控制水面区域。
water.position.setXYZ(0, 0, 0);
water.scale.setXYZ(200, 1, 200);

water.gridScale = 1;
water.animationSpeed = 1;

const waves = new FBMWaveGenerator();
waves.amplitude = 0.8;
waves.frequency = 0.025;
waves.numOctaves = 5;
waves.wind = new Vector2(1, 0.35);

water.waveGenerator = waves;
```

`Water` 会根据节点变换计算水平区域。移动节点可改变水面中心，缩放 X/Z 可改变覆盖范围。

<div class="showcase" case="tut-66"></div>

## 自定义水面形状

clipmap 水面的范围是矩形，适合海面和大湖。圆形水池、不规则的池塘、护城河这类有明确轮廓的水体，可以给 `surfaceMesh` 指定一张网格，代替 clipmap 绘制水面：

```ts
import { getEngine, Water } from '@zephyr3d/scene';

const pool = new Water(scene);
pool.parent = fountain;
// 节点的世界高度就是水位
pool.position.setXYZ(0, 0.4, 0);
pool.surfaceMesh = await getEngine().resourceManager.fetchPrimitive('/assets/meshes/pool_surface.zmsh');
```

对网格的要求：

- **网格局部 y = 0 上的一张平面**（三角形列表）。顶点的 y 值会被忽略，网格总是按水平面绘制，水位由节点的世界高度决定。
- **镶嵌足够密**。网格的轮廓就是水的边界，波浪位移作用在顶点上，顶点间距应不超过想表现的最短波长的一半。法线逐像素计算，不受网格密度限制。
- **一个水体一个水位**。不同高度的水，比如喷泉的上碗和下池，用多个 `Water` 节点、多张网格。

这种网格可以在建模软件里制作，也可以程序化生成：圆形水池就是把 y = 0 上从外半径到圆心的一串点绕 Y 轴旋转一周，圆环则从外半径到内半径。

设置了 `surfaceMesh` 之后：

- 节点按完整的平移、旋转、缩放放置网格，父节点的变换也包括在内。缩放作用于网格本身，不再表示水面范围。只应绕 Y 轴旋转。
- `infinite`、`gridScale`、`wireframe` 不起作用。
- 焦散、水下判定和射线拾取都按网格的真实轮廓判断，轮廓外的地面不会出现焦散。
- 网格只有几米大小时，波浪生成器的尺度也要相应缩小，见 [Gerstner 波浪](#gerstner-波浪)。

把 `surfaceMesh` 设为 `null` 即恢复 clipmap。

## 材质控制

| 参数 | 含义 |
| --- | --- |
| `gridScale` | clipmap 网格间距，单位为世界坐标。在细节够用的前提下尽量取大 |
| `animationSpeed` | 波浪时间倍率 |
| `wireframe` | 以线框方式显示 clipmap 网格，便于调试 |
| `TAAStrength` | 水面使用的时间平滑强度。画面有噪点或闪烁时调高，出现拖影时调低 |
| `refractionScale` | 折射偏移的艺术缩放。1 为物理值，0 关闭折射，大于 1 为夸张 |
| `reflectionStrength` | Fresnel 反射率缩放。1 为物理值；掠射角下水面几乎全反射，调低可以牺牲反射换取水下内容的可见度 |

水面材质会使用场景颜色和场景深度，因此水面参与主场景渲染流程。调试最终效果时需要同时考虑透明物体和后处理。

## 水体介质

水体的颜色由**吸收**和**散射**两个系数决定，都是每米、每 RGB 通道的物理系数（单位 1/m）。

```ts
// 澄清的池水：吸收低、散射低，能看清池底。
water.material.absorption = new Vector3(0.08, 0.03, 0.02);
water.material.scattering = new Vector3(0.01, 0.02, 0.03);

// 浑浊的海水：高散射让水体呈雾状蓝色。
// water.material.absorption = new Vector3(0.4, 0.14, 0.09);
// water.material.scattering = new Vector3(0.06, 0.12, 0.15);
```

| 参数 | 含义 |
| --- | --- |
| `absorption` | 光在水体中衰减的速度。越高、水越深，透过的光越少，水体越暗 |
| `scattering` | 光被水体甩回眼睛的量。越高水体越呈雾状、越不透明，同时也越能从内部发光 |
| `absorptionScale` / `scatteringScale` | 整体倍率，用于在不改动 RGB 比例的前提下快速调节浑浊度 |

> 1.0 移除了旧版渐变贴图介质：`mediumMode`、`scatterRampTexture`、`absorptionRampTexture` 都已删除，介质只由上面两组系数决定。

这两个系数是**共享的**：折射、焦散、方向性散射、折射模糊都读同一组值，改动会同时影响这几项。

## 折射

`refractionMode` 决定水下内容如何定位。

| 取值 | 效果与代价 |
| --- | --- |
| `march`（默认） | 水下物体的位置正确：物体不漂移、轮廓不撕裂。代价是每个水面像素约 24 次深度纹理采样 |
| `offset` | 不做深度检索，折射的方向和量级大致正确但落点错误，水下物体的边缘会糊开而不是保持不动。适合无法承担 `march` 的低端硬件 |

```ts
// 低端设备：放弃深度检索，换取性能。
water.material.refractionMode = 'offset';
water.material.cheapRefractionDepth = 1;
```

`cheapRefractionDepth`（米）只在 `offset` 模式生效，表示廉价模式假设的水深，决定扭曲的强度。

## 焦散

焦散是水面把阳光折射、聚焦到水下物体和池底的光斑网。它需要**投射阴影的方向光**和 WebGL2/WebGPU 设备，缺少任一者会自动关闭；太阳接近地平线时也会自动关闭。

```ts
water.causticsEnabled = true;
water.causticsDepth = 4;
water.causticsRange = 60;
water.causticsIntensity = 1;
```

| 参数 | 含义 |
| --- | --- |
| `causticsEnabled` | 总开关，默认 `true`。不需要焦散时设为 `false`，可省去整套光子投放与时间累积。水下光柱读取焦散贴图，关闭焦散后光柱也会随之消失 |
| `causticsDepth` | 焦散最清晰的深度（米）。偏离该深度的接收面会逐渐**失焦**而不是发生位移，因此应设为池底/海床等主要接收几何所在的深度 |
| `causticsRange` | 焦散贴图从摄像机出发覆盖的最远距离（米）。这是上限而非固定范围，贴图会拟合到范围内实际有水面的部分。调大可照亮更多场景，代价是分辨率下降 |
| `causticsIntensity` | 焦散对比度。0 表示完全不调制光照，1 为默认的物理强度 |
| `causticsSceneDepth` | 让光子落在真实场景上而不是固定深度平面。默认 `true`；WebGPU 下无额外开销，WebGL2 下会退化为平面，此时 `causticsDepth` 就是接收面深度 |
| `causticsFadeDistance` | 贴图边缘淡出带的宽度（米）。0 表示自动从 `causticsRange` 推导 |

## 方向性散射

方向性散射让水体具有**方向相关**的颜色：它按光源计算，因此阴影落在水面上会同时压暗水体，低角度的太阳会为水体染色。关闭后水体只由环境光照亮，会失去方向感。

```ts
water.sunScatteringIntensity = 1;
water.scatterAnisotropy = 0.7;
```

| 参数 | 含义 |
| --- | --- |
| `sunScatteringIntensity` | 阳光从水体内部散射到眼睛的强度。1 是介质系数隐含的物理值，0 关闭，更大即为夸张 |
| `scatterAnisotropy` | 单次散射的相位各向异性，取值 [0, 0.95]。0 为各方向均匀，0.7（默认）接近海水的前向散射。水体越厚会越向各向同性靠拢，因此**实际可见的各向异性总是小于这个值** |

## 次表面散射

次表面散射让**逆光的浪尖发亮**：阳光从浪的背面进入，穿过薄薄的水墙向观察者散射出来。

```ts
water.subsurfaceIntensity = 0.5;
water.subsurfaceCrestHeight = 1.5;
water.subsurfaceTint = new Vector3(0.86, 0.98, 0.71);
```

| 参数 | 含义 |
| --- | --- |
| `subsurfaceIntensity` | 发光强度，0 关闭。这是一个艺术量，不随光源强度缩放，调亮太阳不会改变它。仅对方向光生效 |
| `subsurfaceTint` | 发光的基础颜色，之后还会被浪尖门控按介质消光系数染色。默认是偏暖的黄绿色：门控在波谷会吃掉红色分量，tint 在浪尖上把它补回来，让浪尖读作透过水的阳光而不是有色的奶 |
| `subsurfaceCrestHeight` | 浪尖水墙随高度变薄的尺度，单位米：每升高此值，光穿过的路径缩短为 1/e。浪尖薄而透光；波谷要走完整的介质路径，只剩带色相的余光 |

## 水下渲染

把摄像机移到水面以下，水就会接管整个画面：介质作用于整个场景、天空被水体取代、水面本身也改为从下方观察。无需手动开启——摄像机进入水面区域即自动生效。

```ts
water.underwaterEnabled = true;
water.underwaterAmbientIntensity = 1;
water.underwaterGodRays = true;
```

| 参数 | 含义 |
| --- | --- |
| `underwaterEnabled` | 总开关，默认 `true`。对于摄像机不会进入的水体可关闭 |
| `underwaterAmbientIntensity` | 充满水体的天空下行光缩放。远处的水最终收敛到这个颜色，因此它也决定了水下雾气的亮度 |
| `underwaterGodRays` | 穿过水体的阳光光柱，默认 `true`。依赖焦散：`causticsEnabled = false` 时光柱不显示 |
| `underwaterGodRayIntensity` | 光柱强度，1 为介质隐含的物理值 |
| `underwaterGodRaySteps` | 每条视线的采样数，默认 24。当光柱看起来像颗粒而不是光束时调大 |
| `underwaterGodRayShadow` | 让立在水中的几何体遮断光柱。默认 `false`；每个 march 步额外一次 shadow map 采样 |
| `underwaterHysteresis` | 入水判定在水面附近的迟滞带半宽（米） |

> 水下介质只作用于**不透明几何**。
>
> 入水判定针对水体的**静止平面**而非位移后的水面，因此当摄像机与水面的距离在一个波高以内时，判定可能与实际波形不符。

## 折射模糊

水越浑浊、越深，透过水看到的东西越模糊。

```ts
water.material.refractionBlur = 1;
```

`refractionBlur` 是这一模糊量的倍率：1 为介质系数隐含的物理量，0 让背景在任何深度都保持锐利。模糊的宽度由散射系数和路径长度决定，因此改动 `scattering` 也会改变模糊。这个效果几乎不额外消耗性能。澄清池水基本不模糊，浑浊水体在水下几米处就糊成一片——这是两者观感差异的主要来源之一。

## 波峰泡沫

波峰泡沫来自破碎浪尖的水面折叠，由 `waveGenerator` 提供折叠数据，材质将其映射为覆盖率。

```ts
water.material.foamAmount = 1;
water.material.foamFalloff = 1.5;
water.material.foamColor = new Vector3(0.92, 0.95, 0.97);
```

| 参数 | 含义 |
| --- | --- |
| `foamAmount` | 折叠量到覆盖率的缩放，0 关闭波峰泡沫 |
| `foamFalloff` | 覆盖率的幂次。大于 1 会把轻微折叠压向无泡沫，只让真正破碎的浪尖显示，避免强风海面整体发白 |
| `foamColor` | 泡沫的漫反射反照率，与近岸泡沫共用。略偏白偏蓝（水加空气），纯白会读起来像雪 |

开阔海面上破碎浪尖留下的泡沫不会立刻消失，而是随风漂移、逐渐消散：

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `foamFadeRate` | `0.8` | 泡沫每秒消散的速度。越低，浪后的白色拖尾越长 |
| `foamTrailStrength` | `1` | 破碎浪尖留下多少泡沫继续漂移、消散。0 表示只在浪尖破碎时有泡沫 |
| `foamDrift` | `0.03` | 泡沫漂移速度占风速的比例，自然界约为 0.03 |
| `foamFieldSize` | `128` | 摄像机周围泡沫场最精细一级的边长（米）。更粗的级别覆盖到 8 倍远，再往外泡沫只在浪尖破碎时出现 |

泡沫是**被光照亮的**：它会抑制其下的高光和从水体中透出的颜色，并像磨砂表面一样响应太阳和环境光。

## 近岸浪

近岸浪是从外海涌向岸边、在浅水处变陡、破碎并冲上沙滩的浪列。它叠加在 `waveGenerator` 产生的波浪之上，不论岸线是什么形状，浪峰都正对岸线推进；船等漂浮物也会随它起伏。

**默认关闭**，`shoreWaveHeight` 大于 0 时开启。仅 WebGPU。

```ts
water.shoreWaveHeight = 0.6; // 浪峰到浪谷的高度（米），0 关闭
water.shoreWavePeriod = 6;   // 相邻两道浪的间隔（秒）
water.shoreWaveLength = 8;   // 影响区外缘的浪峰间距（米），越靠岸越密
water.shoreWaveZone = 20;    // 从水线向外多远开始隆起（米）
```

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `shoreWaveHeight` | `0` | 浪峰到浪谷的高度（米）。0 关闭近岸浪，相关的岸线场和泡沫计算也一并不运行 |
| `shoreWaveLength` | `8` | 影响区外缘的浪峰间距（米），向岸边逐渐收拢 |
| `shoreWavePeriod` | `6` | 相邻两道浪的间隔（秒） |
| `shoreWaveZone` | `20` | 浪从水线向外多远开始隆起（米） |
| `shoreWaveSharpness` | `0.7` | 浪峰在岸边变尖的程度，0 为正弦，趋近 1 为尖角 |
| `shoreWaveLean` | `0.5` | 浪峰向岸倾斜的程度，0 为直立，1 为陡峭的前坡 |
| `shoreWaveIrregularity` | `0.6` | 0 为等间距的平行浪峰；越大，每道浪的周期和弯曲越各不相同 |

ShoreWave 的岸线取自场景中第一个地形的高度图：围绕摄像机分 4 级，每级是上一级的两倍大，覆盖 1024 米见方，岸浪约 450 米外渐隐，与泡沫场范围一致；岸上的道具、码头不影响岸浪形状。墙边泡沫仍取自场景 SDF，只在摄像机周围约 50 米内出现，因此需要开启场景 SDF。场景没有地形时，岸浪也改用场景 SDF，范围同样约 50 米。仅 WebGPU。选择 `Shore field levels`（`'shoreLevels'`）可查看各点由哪一级回答：红、绿、蓝、黄依次为由近到远的四级，级间交接处颜色渐变，最远一级边缘渐暗；明暗条纹每 2 米一条，标出到水线的距离，跨越交接处时应连续不断。

### 近岸泡沫

岸浪的泡沫随浪涨落：每道碎浪带着一层白沫向岸推进，浪峰过后逐渐变淡；冲上沙滩后，泡沫随上冲水层一起爬升，水退去后留在沙面上再慢慢消散。水中与沙滩上的泡沫是同一个泡沫场，水越浅，泡沫越不容易被水带走，消散也越慢，因此岸边与海面的泡沫连成一片。

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `shoreWaveFoamStrength` | `1` | 碎浪产生泡沫的量 |
| `shoreWaveFoamCoverage` | `0.55` | 浪中有多大比例会产生泡沫，0..1，越大越多 |
| `shoreWaveShallowFoamDepth` | `0.65` | 水深小于此值（米）的浅水会产生泡沫 |
| `shoreWaveShallowFoamStrength` | `2` | 浅水产生泡沫的量 |
| `surfFoamDuration` | `1.5` | 每道碎浪带来的泡沫持续多久（秒）。越大，浪峰后的白色拖尾越长，冲上沙滩的泡沫也留得越久 |
| `foamSettleDepth` | `0.02` | 水深（米）小于此值时泡沫不再漂移，留在原处直到消散。越大，浅水和沙滩上铺开的泡沫带越宽 |
| `foamDriftDepth` | `0.3` | 水深（米）大于此值时泡沫随水自由漂移；介于两者之间时，水越浅漂得越慢 |
| `settledFoamFade` | `0.25` | 停留在浅水和沙滩上的泡沫相对开阔海面的消散速度。越小，退水后沙滩上的泡沫留得越久；1 表示与海面一样快 |

水冲击立在水中的墙、礁石和码头时，会在它们周围形成一圈泡沫。墙边泡沫只在近岸浪开启时出现，取自场景 SDF（见上文）。

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `wallFoamStrength` | `1` | 墙边泡沫的不透明度，0..1 |
| `wallFoamMinSpeed` | `0.2` | 水流撞墙的速度低于此值（米/秒）时不产生泡沫 |
| `wallFoamMaxSpeed` | `1.5` | 撞墙速度达到此值（米/秒）时泡沫最多 |
| `wallFoamDrift` | `0.3` | 泡沫从墙边向外漂开的速度（米/秒），越大泡沫圈越宽 |

### 调试视图

在编辑器的 `Debug Output` 中选择 `Shore regions (geometry)`，或设置 `water.debugOutput = 'shoreRegions'`，可查看近岸几何区域：蓝色为基础水面，青色为海侧 ShoreWave 影响区，橙色为岸内湿润涌浪区，紫色为岸内干燥承载区。蓝色与近岸颜色之间的渐变表示 ShoreWave 影响权重。ShoreWave 与基础水面共用一张位移网格；这些颜色表示区域，而不是独立网格。

此模式在颜色和深度通道中都绕过干湿裁剪、泡沫着色和贴地深度修正，保留真实几何及其与地形的遮挡关系，因而会显示正常渲染中隐藏的干燥承载面。可配合 `wireframe` 检查网格覆盖；切回 `None`（`'none'`）恢复正常渲染。

另有三个 RGB 视图保留正常干湿裁剪和地面深度处理，用于诊断湿区泡沫。`swashHandover` 的红、绿、蓝分别表示网格湿覆盖率、重建地面湿覆盖率和地面替换权重；`swashFoamSources` 分别表示水面泡沫密度、地面处的泡沫场密度和地面上碎浪带来的泡沫密度；`swashFoamCuts` 分别表示水面纹理裁切后的泡沫覆盖率、地面泡沫覆盖率和地面替换权重。可临时将 `animationSpeed` 设为 0，在同一波浪相位对照密度、裁切和最终交接结果，检查后恢复原速度。

`swashVisibility` 显示正常会被裁剪或遮挡的片元：红色表示干湿裁剪，绿色表示所选深度落在不透明场景后方，蓝色表示投影地面泡沫密度。`swashGroundSupport` 的红、绿、蓝分别表示海滩床面掩码、泡沫场覆盖率和地面湿覆盖率。两者都绕过干湿裁剪，在床面掩码有效处使用地面深度，因而会显示干燥承载区，可用于区分网格缺失与着色支持被拒绝。

## 波浪生成器

`waveGenerator` 属性控制顶点位移、法线计算、泡沫数据和水面反馈查询。

| 生成器 | 用途 |
| --- | --- |
| `FBMWaveGenerator` | 快速程序化波浪，适合作为默认选择 |
| `GerstnerWaveGenerator` | 多层方向波，可手动控制每一组波 |
| `FFTWaveGenerator` | 海洋谱模拟，适合大范围海面，开销更高 |

### FBM 波浪

```ts
const waves = new FBMWaveGenerator();
waves.amplitude = 1.2;
waves.frequency = 0.018;
waves.numOctaves = 6;
waves.wind = new Vector2(0.8, 0.4);

water.waveGenerator = waves;
```

### Gerstner 波浪

```ts
const waves = new GerstnerWaveGenerator();
waves.numWaves = 4;

waves.setWaveDirection(0, 0.2);
waves.setWaveAmplitude(0, 0.1);
waves.setWaveLength(0, 18);
waves.setWaveSteepness(0, 0.6);

water.waveGenerator = waves;
```

把某个波设为 omni，它就从一点向四周扩散成同心圆，适合喷泉落水处的涟漪：

```ts
// 小水池：波长几厘米到几十厘米，振幅一两毫米
waves.setOmniWave(1, true);
waves.setOrigin(1, 0, 0); // 世界坐标 XZ
waves.setWaveLength(1, 0.12);
waves.setWaveAmplitude(1, 0.0015);
waves.setWaveSteepness(1, 0.3);
```

`FBMWaveGenerator` 的噪声基础尺度是几十米，几米大小的水池只能看到整体起伏，看不到涟漪；小水池建议用短波长的 Gerstner 波。

### FFT 海面

```ts
const waves = new FFTWaveGenerator();
waves.wind = new Vector2(32, 18);
waves.foamWidth = 0.4;
waves.foamContrast = 1.5;

water.waveGenerator = waves;
```

`FFTWaveGenerator` 会分配 GPU 资源，更适合大范围海面而不是小水池。它的波谱由三层级联构成，各层尺寸随风速自动确定（可用 `getWaveLength` 读取），每层可用 `setWaveStrength` / `setWaveCroppiness` 调节，`foamWidth` / `foamContrast` 控制浮沫的宽度与对比度。它在 WebGPU 和 WebGL2（需支持半浮点颜色缓冲）下可用，其余设备会静默回退到没有波浪的平面。

## 查询水面高度

如果玩法或工具需要获取扰动后的水面高度和法线，可以使用 `getSurfacePoint()`。

```ts
const query = [new Vector3(10, 0, 12)];
const positions = [new Vector3()];
const normals = [new Vector3()];

await water.getSurfacePoint(query, positions, normals);

boat.position.y = positions[0].y;
// 如果物体需要随波浪倾斜，可在自己的控制逻辑中使用 normals[0]。
```

这个方法会在下一帧运行一次 GPU feedback pass，因此是异步的。应把多个查询点合并到一次调用中，而不是每个对象单独调用一次。

## 水体交互

`WaterInteraction`：落物激起的波纹、船体后的尾迹、踏水的水花。它是在 GPU 上、在水面一块方形窗口内积分的二维波动方程。

```ts
import { WaterInteraction, WaterDisturber } from '@zephyr3d/scene';

const interaction = new WaterInteraction();
interaction.windowSize = 64;   // 场覆盖的米数
interaction.resolution = 512;  // 每边纹素数，此处为 12.5 cm
interaction.waveSpeed = 1.5;   // m/s，会被钳制到网格可稳定积分的范围
interaction.damping = 1;       // 1/s
water.interaction = interaction;

// 落石：一次脉冲。负值把水面压下去。
interaction.addImpulse(x, z, 1 /* 半径，米 */, -0.25 /* 峰值，米 */);

// 水中的物体跟随节点，足迹为球、胶囊或盒。
const hull = new WaterDisturber(boatNode, 'box');
hull.size = new Vector3(1.6, 1, 3.6);
hull.strength = 0.5;
interaction.addDisturber(hull);

const piling = new WaterDisturber(pilingNode, 'capsule');
piling.radius = 0.35;
piling.halfLength = 6;
piling.blocking = true; // 波在此止步并反射
interaction.addDisturber(piling);
```

扰动源按其形状排开的水柱的变化量直接压低（或放回）水面，`strength` 就是形状完全没入时把水面压下的米数。静止的物体不扰动水面；移动的物体在前方压水、在后方回水，这就是尾迹，走得越快尾迹越强；入水的物体则在整片足迹上压水。在河流里，水流过静止的物体也算移动：河中的石头会拖出 V 形尾迹，随水漂流的物体则不起波。`blocking` 的扰动源同时是障碍：波在其足迹处止步并反射。

窗口默认对准相机所看的那片水（`followMode: 'camera'`），也可以跟随某个节点（`'node'` 配合 `followNode`，适合第一人称）或固定不动（`'fixed'` 配合 `center`，适合泳池和小池塘）。窗口边缘内侧有一圈吸收带，向外传播的波在那里衰减，边缘不会露出来；调试输出 `interaction` 单独显示该场，并把窗口外压暗。

扰动同时会留下泡沫：物体经过处、落石处、以及场自身陡而快的浪脊上。泡沫按 `foamDecay` 衰减，与波峰泡沫、近岸泡沫用同一套着色。`interaction.foamAmount` 是水被充分搅动处每秒生成的覆盖率，默认 3，0 关闭这部分泡沫；`foamDecay`（默认 0.6，单位 1/s）决定它消散得多快。

该场需要可过滤的浮点或半浮点渲染目标；`interaction.isOk()` 报告设备是否支持，不支持时水面退回到只用波浪生成器。教程 `tut-75` 演示了开船穿过该场并让浮标浮在叠加后的表面上。

### 漂浮物体

`WaterSurfaceSampler` 在固定格点上批量查询高度并在格点间插值，整个场景的漂浮物每批只需一次水面查询。`BuoyancyVolume` 把高度函数转换成盒形船体受到的浮力与力矩，与具体的积分器无关；`FloatingBody` 是围绕它的一个小型刚体，供没有物理库的应用使用。

```ts
import { WaterSurfaceSampler, FloatingBody } from '@zephyr3d/scene';

const sampler = new WaterSurfaceSampler(water, { spacing: 2, cols: 25, rows: 25, updateHz: 30 });
const buoy = new FloatingBody({
  node: buoyNode,
  size: new Vector3(1.3, 1.3, 1.3),
  mass: 200,
  submergedFraction: 0.5
});
buoy.reset(10, 4, water.position.y);

app.on('tick', (deltaMs) => {
  const delta = deltaMs / 1000;
  sampler.update(delta);
  const level = water.position.y;
  buoy.update(delta, (x, z) => sampler.sampleWorldYRaw(x, z) - level, level);
});
```

刚体应读取 `sampleWorldYRaw`；带缓动的 `sampleWorldY` 适合直接放在水面高度上的物体。如果使用物理库，则在其步进中调用 `BuoyancyVolume.computeForces()`，把力与力矩施加到刚体上。

<div class="showcase" case="tut-75"></div>

浮力采样默认排除所有 `WaterDisturber` 产生的波，仅保留环境波和 `addImpulse` 外部交互波，避免漂浮物反馈造成持续振荡。渲染仍包含全部波动。需要完整视觉表面时，可设置 `WaterSurfaceSampler` 的 `includeDisturbers: true`；`Water.getSurfacePoint` 默认查询完整表面，第四个参数传 `false` 可排除物体造波。交互启用时额外维护一组波场纹理，并在每个模拟步增加一次波动更新。

## 序列化

`Water` 已注册到序列化系统中，其中包含水面材质相关参数、内置 `FBMWaveGenerator` / `FFTWaveGenerator` / `GerstnerWaveGenerator` 的设置、`surfaceMesh` 引用的网格资源，以及它的 `WaterInteraction` 和其上注册的扰动源（每个扰动源记录所跟随节点的持久 id，场景加载完成后再绑定）。因此，通过编辑器创建的水面节点和保存后的水面参数，可以通过 `loadScene()` 或 `instantiatePrefab()` 恢复。

如果给水面材质设置了自定义纹理，序列化前需要确保这些纹理在 `ResourceManager` 中有稳定的 asset id。

## 性能建议

在细节满足需求的前提下，尽量使用更大的 `gridScale`。水面区域应贴近实际可见范围，避免创建多个互相重叠的大范围水面节点。

- **小型装饰水面**：几十米以上的水面用 `FBMWaveGenerator` 即可；几米的水池用短波长的 `GerstnerWaveGenerator`。
- **轮廓不规则的水体**：用 `surfaceMesh`，不要用覆盖整个包围矩形的 clipmap。网格只画在轮廓内，焦散和水下判定也按轮廓计算。
- **海面 / 大范围波浪**：用 `FFTWaveGenerator`，尤其是在需要浮沫或浪尖折叠时。它会分配多张 FFT 纹理并每帧更新，GPU 成本随分辨率显著上升。
- **低端硬件**：把 `refractionMode` 设为 `offset`，省去每像素 24 次深度采样。
- **焦散**：需要投射阴影的方向光，默认开启。不需要时设为 `causticsEnabled = false`。
- **近岸浪**：开启后每帧维护岸线场（地形高度图分 4 级，或场景 SDF），并让泡沫场随之模拟。保持 `shoreWaveHeight = 0`（默认）时这部分完全不运行。
- **折射模糊 / 方向性散射**：几乎无额外成本，是与介质系数联动的高性价比效果。
- **水下渲染**：摄像机在水面之上时零成本——该 pass 根本不会被构建进帧。入水后是两次全屏绘制；开启光柱时每像素额外增加 `underwaterGodRaySteps` 次焦散贴图采样，再打开 `underwaterGodRayShadow` 则再增加同样次数的 shadow map 采样。优先调小采样数，而不是直接关闭光柱。
