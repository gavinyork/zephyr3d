# 水面、跳台、梯子和门

[导航网格](zh-cn/navigation.md)只知道哪里能站人。游戏里还有两类情况要另外告诉它：有的地方能走但最好别走，例如水和泥地；有的地方走不过去，但可以跳下去、爬上去，或者开门过去。前者用 `NavAreaVolume`，后者用 `NavLink`。

点击地面指挥蓝色角色，它嫌水会打湿脚，近的话才蹚过去；绿色角色把水当平地，橙色角色从不下水。左边的院子可以从门进，也可以爬梯子上台、再下台阶进去；锁上门，看看它们改走哪里：

<div class="showcase" case="tut-108"></div>

---

## 走起来更费劲的地面

`NavAreaVolume` 是一个盒子，盒子里的地面在比较路线长短时按 `cost` 倍计算：

<<< @/../src/tut-108/main.js#water

这条小溪宽 3 米，按 12 米计。多绕不到 9 米就能过桥时，角色会选桥。`cost` 小于 1 则相反，角色愿意为它多走一段，适合大路。把 `walkable` 设为 `false`，则谁都不能进去，适合悬崖边、岩浆和布景区。

盒子跟随节点旋转。边缘会再向外扩一个角色半径，这样角色的身体也不会探进去。盒子重叠时，代价高的说了算，禁行最优先。

> 盒子的内容会写进导航网格，改动后要重新生成；导航网格[跟着场景变](zh-cn/navigation-dynamic.md)时则自动更新。游戏运行中需要开关的通路，用下面的 `NavLink`。

代价决定**走哪条路**，不决定在一片空地上怎么走：开阔地上角色可能斜着穿过泥地的一角，也不会精确地沿着大路走。

### 不同角色，不同代价

给地面起个名字（`area`），就可以让单个角色有自己的算法，`Infinity` 表示绝不进去：

<<< @/../src/tut-108/main.js#costs

`areaCosts` 要整个替换，不要修改其中的某一项。直接查询时，`findPath` 等方法的选项里也有同名参数。

---

## 跳跃、梯子和门

`NavLink` 把两个走不通的地方连起来。`start` 和 `end` 是节点空间里的两个点，都放在地面上：

<<< @/../src/tut-108/main.js#links

`motion` 决定角色怎么过去：

| 取值 | 过去的方式 |
| --- | --- |
| `'walk'`（默认） | 直着走过去，适合门 |
| `'jump'` | 沿抛物线跳过去，最高处比较高的一端再高出 `jumpHeight` |
| `'climb'` | 先竖直向上，再跨上平台；下来时相反 |

只能下不能上的跳台，把 `twoWay` 设为 `false`。`cost` 的含义与地面相同，想让角色尽量少爬梯子就调大它；`area` 也可以写进 `areaCosts`，让不会爬梯子的角色不用梯子。

连接不写进导航网格，所以**不用重新生成**，随时可以移动、开关、增加和删除。锁门只要一行，正往这里走的角色会立刻另找出路：

<<< @/../src/tut-108/main.js#lock

两端各要落在导航网格附近（水平方向两个角色半径以内），而且不能离得太远（默认约 12 米）。不确定时查一下 `scene.navigation.isLinkConnected(link)`。

### 先开门，再过去

角色走到连接的一端时，连接和角色都会发出 `linkstart` 事件。用 `waitFor` 让它先等着，例如等门打开；等待期间别人会绕开它：

<<< @/../src/tut-108/main.js#door

过去之后发出 `linkend`。示例用这一对事件数出有几个人在用门，没人用了就关上。

门洞本身要在导航网格里**保持关闭**：示例生成导航网格时门是关着的。如果门洞是通的，角色会当作普通的路直接走过去，不理会门。

### 一次只过一个

梯子、独木桥这样窄的通路，把 `capacity` 设为 1，同一时间就只有一个角色在上面，两个方向合起来算。后到的在两端稍远处按先后顺序排队，不挡上下的人；它们会一直等，不会改走别的路。默认 0 表示不限人数。

### 换成自己的动作

要播放翻越动画，或者用自己的方式移动角色，就在 `linkstart` 里接管：

```js
agent.on('linkstart', (crossing) => {
  crossing.takeOver();
  // 自己把角色从 crossing.start 移到 crossing.end，然后让它继续走
  playVault(agent.node, crossing).then((done) => (done ? crossing.finish() : crossing.fail()));
});
```

没能过去就调用 `fail()`，例如半路被打了下来，或者前面有东西挡着。角色会从当前位置另找出路，5 秒内不再考虑这条连接，要改时间就传给 `fail`；别的角色不受影响。如果没有别的路，这次移动以 `'unreachable'` 结束。不接管也可以调用它，例如这个角色没有钥匙。

### 坐电梯

导航网格不包含会动的物体，所以电梯也用连接：两端放在两层楼的电梯口，`capacity` 设为 1，再由脚本带着角色走。角色站在电梯里时不用去移动它，[电梯会带着它走](zh-cn/physics-character.md)。下面的 `cabin.goTo` 和 `walkTo` 是你自己的函数，前者等电梯到达某个高度，后者每个物理步调用一次 `move`，直到走到：

```js
lift.on('linkstart', async (crossing) => {
  crossing.takeOver();
  const { node } = crossing.agent;
  await cabin.goTo(crossing.start.y);
  await walkTo(node, cabin.node.position);
  await cabin.goTo(crossing.end.y);
  await walkTo(node, crossing.end);
  crossing.finish();
});
```

只想切换动画时不必接管，看 `agent.crossing` 就行：它是正在过的连接，没有则为 `null`。

---

## 须知

- 角色过连接时不与任何东西碰撞，两端之间不要有障碍物。
- 走到一半时调用 `stop()` 或派它去别处，它会先到达对面，再停下或转身。
- 中途被关掉的连接，已经在上面的角色仍会走完。角色自己被移除或关闭时，`linkend` 照常发出，其中 `crossing.completed` 为 `false`；`fail()` 之后也是这样。
- 地面和连接的名字加起来最多 14 个。
- 追赶的目标正在跳跃或爬梯子时，追的角色会等它落地，再决定往哪走。
