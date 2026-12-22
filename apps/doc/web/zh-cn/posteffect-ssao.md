# SSAO（屏幕空间环境光遮蔽）

物体之间的缝隙、物体与地面的接触处，环境光能照进来的方向更少，应当更暗。没有这层遮蔽，物体像浮在地面上。
`camera.SSAO` 从深度预通道算出这层遮蔽（GTAO，Ground Truth Ambient Occlusion），光照时用它压暗间接光。

## 最小示例

<<< @/../src/tut-29/main.js{56-57 js}

<div class="showcase" case="tut-29" style="width:600px;height:500px"></div>

`camera.SSAO = true` 打开。示例里的 "AO Only" 按钮打开 `camera.SSAODebugView`，直接显示光照读到的遮蔽项：

<<< @/../src/tut-29/main.js{69-70 js}

## 调参与取舍

- `SSAOOcclusionRadius`（默认 `0.25`，场景单位）：遮蔽能延伸多远。超过半径约 40% 之后，远处遮挡物的贡献逐渐衰减到 0。
  要随场景尺度调：0.25 适合人物、家具尺度的接触阴影，建筑尺度的场景用 1～5（示例场景用的是 2）。
- `SSAOIntensity`（默认 `1`）：对可见度取幂。2 左右遮蔽明显，低于 1 变淡。
- `SSAOBias`（默认 `0.05`，0～1）：仰角正弦低于这个值的遮挡物不计，用来消除低面数曲面上的自遮挡。
- `SSAOThickness`（默认 `0`，0～1）：薄物体补偿。调高后，杆子、植被这类薄遮挡物背后的区域压得轻一些。
- `SSAOQuality`（默认 `'auto'`）：

| 质量 | 切片 × 每侧步数 | 分辨率 |
| --- | --- | --- | --- |
| `low` | 1 × 2 | 半分辨率，按深度上采样 |
| `medium` | 2 × 2 | 全分辨率 |
| `high` | 3 × 3 | 全分辨率 |

`auto` 在开启 TAA（有运动向量）时选 `low`，由 SSAO 自带的时域累积把每帧不同的采样噪声平均掉；不开 TAA 时选 `medium`，只做空间去噪。

