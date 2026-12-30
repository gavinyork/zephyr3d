# Following Objects in the Scene

Health bars over enemies, names of characters, damage numbers and quest markers belong to an object in the scene, but should have the size and sharpness of the rest of the interface. `UINodeLayer` puts each of its children where a scene node is on the screen, and follows it in every frame.

Click near an enemy to try it:

<div class="showcase" case="tut-100"></div>

---

## Health Bars

Put a `UINodeLayer` that covers the screen into the root canvas of your HUD. Add it first, so that the rest of the HUD is drawn over the health bars:

<<< @/../src/tut-100/main.js#layer

Then add an element for each enemy, and say in its place which node it follows:

<<< @/../src/tut-100/main.js#enemy

- `node` is a scene node, or the name of one. Names can be saved in a `.zui`, which suits characters that are always there. For enemies that appear during the game, a script passes the node.
- `offset` is the distance from the origin of the node, in units and along the axes of the world. `[0, 2, 0]` is roughly above the head of a character whose origin is at its feet.
- `alignment` is the point of the element that is put there, by default the middle of its lower side.
- `maxDistance` is the farthest it is seen from, 0 for no limit.

**When a node is disposed, the elements that follow it are too**, after their `showEffect` if they have one. There is no need to remove the health bar of a dead enemy. Elements are hidden together with their node as well.

When it is more than a bar (an icon, a level, conditions), make it a `.zui` of its own in the editor, and add an instance for each enemy:

```js
const bar = await UIInstance.create('/assets/ui/enemy_bar.zui');
layer.addChild(bar, { node: enemy, offset: [0, 2, 0] });
bar.get('name', UIText).text = 'Goblin';
```

---

## Damage Numbers

Numbers that are shown once go into the same layer. The effect for going away makes them rise and fade, and they are disposed when it is over:

<<< @/../src/tut-100/main.js#hit

The effect is set after the element was added. The number is therefore there at once, and only its disappearance is animated.

---

## From the Scene to the Interface

When all you need is where a point of the world is on the screen, use `document.project()`. It returns `x` and `y` in units of the document and the distance from the camera, or `null` for a point behind the camera. The example uses it to find the enemy nearest to a click:

<<< @/../src/tut-100/main.js#project

It is also the way to make arrows that point to things off the screen: limit the position to the area of the screen, and turn the arrow towards the target. Do not forget the case of `null`: for a target behind the camera, put the arrow at the edge.

---

## Interface or Text in the Scene

| | `UINodeLayer` | [`TextSprite`, `MSDFTextSprite`](en/text-rendering.md) |
| --- | --- | --- |
| Size | The same at any distance | Smaller when farther away |
| Behind a wall | Still seen | Covered |
| Lighting and post effects | Do not change it | Change it |
| Content | Any elements, which can be clicked | Only text |

To hide a health bar behind a wall, check with a [physics ray](en/physics-scripting.md) and set `visible` of the element. A few times a second is enough; it does not have to be every frame.

---

## Limits and Pitfalls

- Elements are placed as `scene.mainCamera` sees the nodes.
- Every health bar that is seen is a group of elements. With hundreds of units in a scene, limit them with `maxDistance`, or show them only for units that were hit.
- The interface window of the editor has no scene. There, the children of this layer stand side by side in the middle, and only find their places in the game.
