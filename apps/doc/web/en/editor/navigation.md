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

---

## Trying a Way

Select the nav mesh node and click the edit button in the toolbar. Click the ground where a way starts and then where it leads: the viewport shows the way a character would take. If it does not get to the end, it stops at the nearest place that can be reached, and the panel says so. After changing the scene, use **Rebuild** in the panel to build again without leaving the tool.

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
