# 骨骼动画

模型的每个顶点都受到若干关节(Joint)的影响而产生运动，这种动画称为骨骼动画。骨骼动画通常从模型或动画资源中载入，然后通过 `AnimationSet` 播放、混合、创建遮罩动画或在兼容的人形骨架之间重定向。

```javascript
// 载入动画模型
const model = await getEngine().resourceManager.instantiatePrefab(
  scene.rootNode,
  '/assets/CesiumMan.zprefab'
);

const animationNames = model.animationSet.getAnimationNames();

// 播放模型包含的动画
model.animationSet.playAnimation(animationNames[0], {
  // 循环次数，0为无限循环。默认值为0
  repeat: 0,
  // 速度因子，绝对值越大速度越快，如果为负值则反向播放。默认值为1
  speedRatio: 1,
  // 多个动画融合时此动画的权重，默认为1
  weight: 1,
  // 动画需要多长时间权值从0增长到weight，默认为0，表示无淡入效果，
  // 通常和stopAnimation()的fadeOut参数配合用于两个动画无缝切换
  fadeIn: 0
});

// ...

// 停止播放动画
model.animationSet.stopAnimation(animationNames[0]);
```

<div class="showcase" case="tut-24"></div>

## AnimationMask

`AnimationMask` 用于从已有骨骼动画中生成只影响部分关节的新 `AnimationClip`。生成后的动画仍然是普通动画片段，可以用 `playAnimation()` 播放，也可以和其他动画按权重混合。常见用法是把全身动作拆成上半身、下半身或单侧肢体动作，例如让角色下半身播放跑步，上半身播放射击或挥手。

通过 `AnimationSet.createSkeletalMaskedAnimation(sourceName, targetName, options)` 创建遮罩动画：

```javascript
// 从完整动作中拆出上半身和下半身动画
model.animationSet.createSkeletalMaskedAnimation('walk', 'walk_upper', {
  type: 'humanoid',
  preset: 'upperBody'
});

model.animationSet.createSkeletalMaskedAnimation('walk', 'walk_lower', {
  type: 'humanoid',
  preset: 'lowerBody'
});

// 两个互补遮罩动画可以同时播放，不会互相覆盖未包含的身体部位
model.animationSet.playAnimation('walk_upper');
model.animationSet.playAnimation('walk_lower');
```

人形骨架可以使用语义遮罩：

- `preset` 支持 `fullBody`、`upperBody`、`lowerBody`、`head`、`arms`、`leftArm`、`rightArm`、`legs`、`leftLeg`、`rightLeg`。
- `includeBody` / `excludeBody` 可以按 `HumanoidBodyRig` 语义关节增减选择范围。
- `includeLeftHand`、`includeRightHand`、`excludeLeftHand`、`excludeRightHand` 可以按手指语义关节控制手部。
- `includeDescendants` 表示被选中或排除的关节是否连同所有子关节一起生效。人形语义遮罩默认值为 `true`。

```javascript
import { HumanoidBodyRig } from '@zephyr3d/scene';

// 只保留左臂及其子关节，不包含根运动
model.animationSet.createSkeletalMaskedAnimation('attack', 'attack_left_arm', {
  type: 'humanoid',
  includeBody: [HumanoidBodyRig.LeftUpperArm],
  includeDescendants: true,
  rootMotion: 'exclude'
});
```

非人形骨架可以使用关节名遮罩：

```javascript
// 选择 Spine 及其子关节，但排除 LeftHand 分支
model.animationSet.createSkeletalMaskedAnimation('full_body', 'upper_without_left_hand', {
  type: 'joints',
  include: ['Spine'],
  exclude: ['LeftHand'],
  includeDescendants: true
});
```

`rootMotion` 控制根位移轨道如何复制，可选值为 `include`、`exclude`、`only`。未显式指定时，`fullBody` 和 `lowerBody` 人形遮罩默认包含根运动，其他遮罩默认排除根运动。`unsupportedTracks` 可设置为 `skip` 或 `error`，用于决定遇到非节点变换轨道时跳过还是创建失败。

## 骨骼动画重定向

骨骼动画重定向用于把一个人形角色的动画复制到另一个人形角色上。Zephyr3D 通过 `AnimationSet.copyHumanoidAnimationFrom()` 完成重定向，它按 `HumanoidBodyRig` / `HumanoidHandRig` 语义映射匹配关节，而不是按关节名称匹配，因此源模型和目标模型的骨骼命名可以不同。

使用条件：

- 源骨架和目标骨架都需要有 `humanoidJointMapping`。
- 源动画片段必须能解析到唯一的骨架。
- 目标 `AnimationSet` 中不能已经存在同名动画。
- 未映射的关节会被跳过；非根关节的平移轨道默认跳过，以保留目标骨架比例。

```javascript
// sourceModel 只提供动作，targetModel 是要播放动作的角色
const retargeted = targetModel.animationSet.copyHumanoidAnimationFrom(
  sourceModel.animationSet,
  'walk',
  'walk_retargeted',
  {
    // 默认值为 scaled，会按目标角色腿长缩放根运动
    rootMotion: 'scaled',
    // 锁定 Y 轴可避免根运动改变目标角色的绑定姿态高度
    lockRootMotionAxes: { y: true }
  }
);

if (retargeted) {
  targetModel.animationSet.playAnimation('walk_retargeted', {
    fadeIn: 0.2
  });
}
```

`rootMotion` 支持以下模式：

- `scaled`：默认模式，重定向根运动并按目标骨架尺寸缩放。
- `copy`：重定向根运动但不缩放位移。
- `locked`：写入目标骨架绑定姿态下的常量根位移。
- `none`：不生成根位移轨道。

`rootMotionScale` 可以设置为 `legLength`、`none` 或具体数字；`lockRootMotionAxes` 可以锁定 `x`、`y`、`z` 中的任意轴；如果确实需要保留非根关节平移轨道，可设置 `jointTranslations: 'preserve'`。

<div class="showcase" case="tut-55"></div>

## 根运动

很多动作的位移做在动画里：翻越时身体前移，爬上墙沿时身体上升。直接播放时，这段位移只出现在骨骼上，角色节点和它的角色控制器都留在原地，动作一结束身体就弹回去。播放时设置 `rootMotion`，根关节的位移就从姿态里取出来，交给你去移动角色：

```javascript
const animSet = model.animationSet;
animSet.play('climb_up', { repeat: 1, rootMotion: 'xyz' });

// 每个物理步把取出的位移交给角色控制器
const delta = new Vector3();
scene.physicsWorld.on('fixedupdate', () => {
  controller.move(animSet.consumeRootMotion(delta));
});
```

- `'xyz'`：全部取出，根关节停在片段首帧的位置。适合翻越、爬上这类一次性动作。
- `'xz'`：只取水平方向（世界 X、Z），上下起伏留在姿态里，重力仍由你处理。适合走、跑。
- `'none'`：默认值，不取出。

根关节指骨架的根关节（片段对它有平移轨道时），否则是人形骨架的髋部（Hips），例如 Mixamo 的动画。

`consumeRootMotion()` 返回自上次调用以来取出的世界空间位移，然后清零。不读取时位移会一直累积，所以开着根运动时要定期调用，用不上的丢掉即可。位移在 `AnimationSet` 更新时算出，早于当帧的物理步，因此在固定步里读取并交给 `move()`，一帧的位移会在该帧第一个物理步里走完。

多个片段同时播放时，根运动按姿态的混合权重混合。没开根运动、但也驱动同一关节的片段按零位移参与，所以交叉淡化时根运动随权重渐入渐出。

另外两个接口：

- `animSet.extractRootMotion(name, startTime, endTime)`：片段中两个时刻之间的根运动，按根关节父节点当前的世界变换换算到世界空间。可用来预先算出动作的落点或平均速度。
- `playback.previousTime`：上一次更新前的播放时间，和 `playback.time` 一起就是这一帧经过的片段区间。

注意：

- 这里的 `rootMotion` 与遮罩、重定向中的同名选项不是一回事：那两处决定复制哪些轨道，这里决定播放时是否取出位移。重定向时不要把 `rootMotion` 设为 `none` 或 `locked`，否则没有位移可取。
- 开了根运动的播放不走 `gpuAnimation` 的烘焙姿态路径。
- 只取平移，不取旋转。

### 扭曲到目标

动作里的位移是按固定场景做的：爬上墙沿的片段只爬得上那一个高度，翻越的片段只能从那一个距离起跳。`RootMotionWarp` 在片段的一个时间窗口内扭曲根运动，让角色在窗口结束时正好到达指定位置，同一个片段就能爬上不同高度的墙沿、翻过不同距离的矮墙：

```javascript
const playback = animSet.play('climb_up', { repeat: 1, rootMotion: 'xyz' });
// 片段 0.2–1.1 秒内对准目标，1.1 秒时角色站到墙沿顶上
const warp = new RootMotionWarp(playback, 0.2, 1.1, ledgeTop);
warp.ignoreVertical = false;

const delta = new Vector3();
scene.physicsWorld.on('fixedupdate', () => {
  animSet.consumeRootMotion(delta);
  warp.process(delta, character.getWorldPosition());
  controller.move(delta);
});
```

窗口内，片段到窗口末尾还剩的位移沿原路线伸缩，并朝目标切变：路线形状不变，终点落在目标上。如果片段在窗口内本身不动，角色就沿直线移到目标，先加速后减速。窗口之前的位移原样通过，窗口之后接着按片段走。

- 目标是窗口结束时角色位置（根运动移动的那个点，通常在脚底）应在的世界坐标。窗口内修改 `warp.target`，剩下的部分会转而对准新目标。
- `ignoreVertical` 默认为 true：只在水平方向对准，目标取角色自身的高度，窗口内片段的上下位移会被压平，适合在地面上移动的动作。爬上、跳下这类动作要设为 false，才会到达目标的高度。
- `maxSpeedClampRatio` 限制扭曲后的速度最多是片段原速度的几倍，0（默认）表示不限。目标远超片段时，宁可晚到也不猛冲。
- 扭曲作用于窗口内片段实际走的路线。原地晃动的片段（例如根运动取自髋部的待机动作）开着根运动时，晃动会朝目标放大，角色被拉着来回摆。原地动作用 `rootMotion: 'none'` 播放，扭曲会把它当作窗口内不动，沿直线把角色移到目标。
- 每次 `consumeRootMotion()` 读出的位移都要交给 `process()`，它按上次调用以来播放经过的区间算出这一段扭曲。播放过了窗口起点后，从下一次读取开始生效，生效期间替换所有播放的根运动；过了窗口末尾、播放停止或时间倒退（循环回到开头、往回跳）时结束，之后原样通过。`warp.state` 给出当前处在 `waiting`、`active` 还是 `ended`。
- 只扭曲平移，转向由脚本处理。
