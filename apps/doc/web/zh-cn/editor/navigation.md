# 编辑器中的导航

在编辑器里生成导航网格，检查角色能走到哪里，再给角色配上自动行走。各项设置的取舍和脚本用法见[导航与寻路](zh-cn/navigation.md)，本页只讲操作。

---

## 生成导航网格

1. 给地面、墙壁和台阶加上不会动的碰撞体（右键菜单 **Add Physics → Static Collider**），角色站立和碰撞也需要它们。场景不用物理时跳过这一步，在第 3 步把 **Source** 改为 `Meshes`。
2. 保存场景。导航网格文件（`.znav`）放在场景文件旁边。
3. 主菜单选择 **Add → Nav Mesh Volume**，调整 **Size**，让盒子罩住角色活动的范围：下面低于最低的地面，上面高于最高的落脚处。
4. 把 **AgentRadius**、**AgentHeight** 设为角色的半径和身高，**StepHeight**、**MaxSlope** 不要超过角色控制器的 **StepHeight** 和 **SlopeLimit**。
5. 点击属性面板中的 **Build Nav Mesh**，然后保存场景。

选中该节点时，视口里会显示生成的导航网格。绿色表示与场景一致；**橙色表示场景在生成之后有了改动**，需要点 **Rebuild Nav Mesh** 重新生成。属性面板的 **NavMeshStatus** 也会写明是否过期。开启 **View → Show Nav Meshes** 可以不选中也一直显示。

生成的面积比预想的小，常见原因是：某处地面没有碰撞体，盒子没有罩住，或者通道太窄。地面上的草和小摆设不该挡路时，把它们的 **Walkability** 设为 `Ignored`。

---

## 试走一条路

选中导航网格节点，点击工具栏中的编辑按钮，在地面上先点起点、再点终点，视口里会画出角色会走的路线。终点到不了时，路线停在能到的最近处，面板中有说明。改完场景后用面板中的 **Rebuild** 重新生成，不用退出工具。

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
