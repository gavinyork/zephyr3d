# Navigation in the Editor

Build a nav mesh in the editor, check where characters get to, and let them walk by themselves. How to choose the settings and what scripts can do is in [Navigation and Pathfinding](en/navigation.md); this page is about the steps in the editor.

---

## Building a Nav Mesh

1. Give the ground, the walls and the steps colliders that do not move (**Add Physics → Static Collider** in the context menu), which characters need anyway to stand on and bump into. In a scene without physics, skip this and set **Source** to `Meshes` in step 3.
2. Save the scene. The nav mesh file (`.znav`) is kept beside it.
3. Choose **Add → Nav Mesh Volume** from the main menu and adjust **Size** so that the box covers where the characters get around: from below the lowest floor to above the highest place they stand on.
4. Set **AgentRadius** and **AgentHeight** to the size of the characters. **StepHeight** and **MaxSlope** should not exceed the **StepHeight** and **SlopeLimit** of their character controller.
5. Click **Build Nav Mesh** in the property panel, then save the scene.

While the node is selected, the viewport shows the nav mesh. Green means that it fits the scene; **orange means that the scene has changed since**, and that it should be built again with **Rebuild Nav Mesh**. **NavMeshStatus** in the property panel tells as well whether it is out of date. **View → Show Nav Meshes** shows it all the time, without selecting the node.

If the area is smaller than expected, a floor may have no collider, the box may not reach far enough, or a passage may be too narrow. For grass and small props that should not be in the way, set **Walkability** to `Ignored`.

If the level changes during the game, with walls being built, rocks falling or bridges collapsing, turn on **Dynamic**: once the game runs, the nav mesh follows the scene and characters find another way. Crates and rocks with a rigid body also need **Walkability** set to `Obstacle`; characters walk around them once they lie still. While you edit, the nav mesh is not updated by itself, so **Rebuild Nav Mesh** is still needed. See [Levels That Change](en/navigation-dynamic.md).

---

## Trying a Way

Select the nav mesh node and click the edit button in the toolbar. Click the ground where a way starts and then where it leads: the viewport shows the way a character would take. If it does not get to the end, it stops at the nearest place that can be reached, and the panel says so. After changing the scene, use **Rebuild** in the panel to build again without leaving the tool.

---

## Marking Water and Forbidden Ground

Choose **Add → Nav Area Volume** in the main menu and put the box over the water, the mud or the edge of the cliff, so that it reaches into the ground. **Cost** is what walking there costs: with 3, one unit counts as three; characters go out of their way for ground below 1. With **Walkable** off nobody walks there. Give it an **Area** name, such as `water`, and add an entry with that name to **NavAgent → AreaCosts** of a character that is to count it differently, or to keep out.

Build the nav mesh again after a change. Ground that costs more is violet, ground that costs less is blue, and boxes nobody may enter have a red outline.

---

## Placing Ledges, Ladders and Doors

1. Choose **Add → Nav Link** in the main menu and click in the scene to put it down.
2. Select it, click the edit button in the toolbar, then click the ground where it starts and where it ends.
3. Set **Motion** to `Walk` (a door), `Jump` or `Climb` (a ladder). The line in the viewport is the way characters go. Turn **TwoWay** off where one can jump down but not back up; only one arrow is left then.

The color of the line tells whether it can be used: **blue is fine, red means that an end is not near the nav mesh** or that the two are too far apart, and gray that it is turned off. **LinkStatus** in the property panel says so too. Links work without building the nav mesh again, as soon as they are moved. Try a way as described above to see it lead over the link.

A doorway has to be closed for the nav mesh: give the shut door a collider that does not move, or put a **Nav Area Volume** with **Walkable** off into the doorway, and lead a link through it. For the script that opens the door, see [Open the Door First](en/navigation-links.md).

---

## Letting a Character Walk

1. Select the character's node and choose **Add Physics → Character** in the context menu. The origin of the model should be at the feet.
2. Find **NavAgent** in the property panel, create it, and adjust **Speed** and the others as needed. Hover a property to see what it does.
3. Attach a script to the character that tells it where to go:

```ts
import type { SceneNode } from '@zephyr3d/scene';
import { RuntimeScript } from '@zephyr3d/scene';

/** Goes after the player */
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

4. Click Play. While you edit, characters stay where you put them; they walk only while the game runs.

A **NavAgent** without a character controller takes its size from its own **Radius** and **Height**. With **View → Show Colliders** on, selecting the node shows them as a cyan cylinder.

The player's character may have a **NavAgent** too, with **MovesNode** turned off, so that others walk around the player.

---

## Exporting

When the scene has a nav mesh, or a script imports `@zephyr3d/navigation`, the exported game includes the navigation library (about 0.2 MB compressed) and the `.znav` files it uses. It is loaded at startup; scripts do not have to initialize it.
