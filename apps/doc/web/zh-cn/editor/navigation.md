# 编辑器中的导航

在编辑器里生成导航网格，检查角色能走到哪里，再给角色配上自动行走。各项设置的取舍和脚本用法见[导航与寻路](zh-cn/navigation.md)和[水面、跳台、梯子和门](zh-cn/navigation-links.md)，本页只讲操作。

---

## 生成导航网格

1. 给地面、墙壁和台阶加上不会动的碰撞体（右键菜单 **Add Physics → Static Collider**），角色站立和碰撞也需要它们。场景不用物理时跳过这一步，在第 3 步把 **Source** 改为 `Meshes`。
2. 保存场景。导航网格文件（`.znav`）放在场景文件旁边。
3. 主菜单选择 **Add → Nav Mesh Volume**，调整 **Size**，让盒子罩住角色活动的范围：下面低于最低的地面，上面高于最高的落脚处。
4. 把 **AgentRadius**、**AgentHeight** 设为角色的半径和身高，**StepHeight**、**MaxSlope** 不要超过角色控制器的 **StepHeight** 和 **SlopeLimit**。
5. 点击属性面板中的 **Build Nav Mesh**，然后保存场景。

选中该节点时，视口里会显示生成的导航网格。绿色表示与场景一致；**橙色表示场景在生成之后有了改动**，需要点 **Rebuild Nav Mesh** 重新生成。属性面板的 **NavMeshStatus** 也会写明是否过期。开启 **View → Show Nav Meshes** 可以不选中也一直显示。

生成的面积比预想的小，常见原因是：某处地面没有碰撞体，盒子没有罩住，或者通道太窄。地面上的草和小摆设不该挡路时，把它们的 **Walkability** 设为 `Ignored`。

关卡在游戏中会变（搭墙、落石、塌桥）时，打开 **Dynamic**：运行后导航网格会跟着场景更新，角色自己绕路。带刚体的木箱、石头还要把 **Walkability** 设为 `Obstacle`，停稳后才会被绕开。编辑时导航网格不会自动更新，仍要点 **Rebuild Nav Mesh**。用法和注意事项见[会变的关卡](zh-cn/navigation-dynamic.md)。

---

## 试走一条路

选中导航网格节点，点击工具栏中的编辑按钮，在地面上先点起点、再点终点，视口里会画出角色会走的路线。终点到不了时，路线停在能到的最近处，面板中有说明。改完场景后用面板中的 **Rebuild** 重新生成，不用退出工具。

---

## 标出水面和禁区

主菜单选择 **Add → Nav Area Volume**，把盒子罩在水面、泥地或悬崖边上，盒子要伸进地面。**Cost** 是走在上面的代价：3 表示一米顶三米，小于 1 的地方角色愿意多绕路去走；关闭 **Walkable** 则谁也不能进。给它起个 **Area** 名字（例如 `water`），再到角色的 **NavAgent → AreaCosts** 里添加同名的一项，就能让这个角色有自己的代价，或者绝不进去。

改动后重新生成导航网格。代价更高的地面显示为紫色，更低的为蓝色，禁行的盒子线框是红色。

---

## 放置跳台、梯子和门

1. 主菜单选择 **Add → Nav Link**，在场景里点一下放下。
2. 选中它，点击工具栏中的编辑按钮，在地面上先点起点、再点终点。
3. 把 **Motion** 设为 `Walk`（门）、`Jump`（跳）或 `Climb`（梯子），视口里的线就是角色会走的路线。只能跳下、不能跳回的地方关闭 **TwoWay**，箭头会随之只剩一个。

线的颜色说明它能不能用：**蓝色可用，红色表示有一端不在导航网格附近**或两端离得太远，灰色表示已关闭。属性面板的 **LinkStatus** 也会写明。连接不用重新生成导航网格，移动之后立即生效，用上一节的“试走一条路”就能看到路线从它上面经过。

门洞在导航网格里要保持关闭：给关着的门加上不会动的碰撞体，或在门洞里放一个关闭了 **Walkable** 的 **Nav Area Volume**，再用一个连接穿过去。开门的脚本见[先开门，再过去](zh-cn/navigation-links.md)。

---

## 让角色自己走

1. 选中角色节点，右键菜单 **Add Physics → Character**。角色模型的原点应在脚底。
2. 在属性面板找到 **NavAgent**，创建它，按需要调整 **Speed** 等属性。每一项的作用见鼠标悬停时的说明。
3. 给角色附加脚本，告诉它去哪里：

```ts
import type { SceneNode } from '@zephyr3d/scene';
import { RuntimeScript } from '@zephyr3d/scene';

/** 追着玩家走 */
export default class extends RuntimeScript<SceneNode> {
  private host: SceneNode | null = null;
  onAttached(host: SceneNode) {
    this.host = host;
  }
  onUpdate() {
    const player = this.host?.scene?.findNodeByName('Player');
    if (player) {
      void this.host!.navAgent?.moveTo(player, { stopDistance: 0.5 });
    }
  }
}
```

4. 点击 Play。编辑时角色停在摆放的位置，只在运行时行走。

没有角色控制器的 **NavAgent** 用自己的 **Radius** 和 **Height** 作为个头，开启 **View → Show Colliders** 后，选中节点会以青色圆柱线框显示。

由玩家操纵的角色也可以加一个 **NavAgent** 并关闭 **MovesNode**，这样其他角色会绕开玩家。

---

## 导出

场景里有导航网格，或脚本引用了 `@zephyr3d/navigation` 时，导出的游戏会带上导航库（压缩后约 0.2 MB）和用到的 `.znav` 文件，启动时自动加载，脚本不需要自己初始化。
