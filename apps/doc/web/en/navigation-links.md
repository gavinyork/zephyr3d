# Water, Ledges, Ladders and Doors

A [nav mesh](en/navigation.md) only knows where one can stand. Games need to tell it two more things: that some ground can be walked on but had better not be, such as water or mud, and that some places can not be walked to, but jumped down to, climbed up to, or reached through a door. `NavAreaVolume` is for the first, `NavLink` for the second.

Click the ground to send the blue character. It does not like getting wet and wades through the water only when that is much shorter; to the green ones water is like any other ground, and the orange ones never go in. The yard on the left can be entered through the door, or up the ladder and down the stairs. Lock the door and see where they go instead:

<div class="showcase" case="tut-108"></div>

---

## Ground That Is Harder to Walk On

A `NavAreaVolume` is a box. When ways are compared, the ground in it counts `cost` times its length:

<<< @/../src/tut-108/main.js#water

This stream is 3 units wide and counts as 12, so characters take the bridge when that is less than 9 units longer. With a `cost` below 1 they go out of their way for it instead, as for a road. With `walkable` set to `false` nobody walks there at all: the edge of a cliff, lava, the set behind the stage.

The box turns with its node. It reaches one agent radius further out on each side, so that no part of the body gets in either. Where boxes overlap, the higher cost counts, and forbidden ground above all.

> The boxes become part of the nav mesh, which has to be built again after a change, or does so by itself if it [follows the scene](en/navigation-dynamic.md). For ways that open and close during the game, use a `NavLink`, below.

Costs decide **which way** characters take, not the line they follow across open ground: there they may cut a corner of the mud, and they do not keep to the middle of a road.

### Different Costs for Different Characters

Give the ground a name, its `area`, and single characters can count it their own way. `Infinity` keeps them out:

<<< @/../src/tut-108/main.js#costs

Replace `areaCosts` as a whole instead of changing an entry of it. The options of `findPath` and the other queries have a parameter of the same name.

---

## Jumps, Ladders and Doors

A `NavLink` joins two places between which nobody can walk. Its `start` and `end` are points in the space of the node, both on the ground:

<<< @/../src/tut-108/main.js#links

`motion` is how characters get across:

| Value | How they go |
| --- | --- |
| `'walk'` (default) | Straight, as through a door |
| `'jump'` | In an arc that rises `jumpHeight` above the higher end |
| `'climb'` | Straight up, then onto the ledge; the other way around on the way down |

For a ledge one can only get down from, set `twoWay` to `false`. `cost` means the same as for ground: raise it if characters should rather not climb. `area` works in `areaCosts` too, for characters that can not use ladders.

Links are not part of the nav mesh. They can be moved, turned on and off, added and removed at any time, **without building it again**. Locking the door takes one line, and those on their way there look for another way at once:

<<< @/../src/tut-108/main.js#lock

Both ends must be near the nav mesh, within two agent radii sideways, and not too far apart, about 12 units by default. When in doubt, ask `scene.navigation.isLinkConnected(link)`.

### Open the Door First

When a character gets to one end, both the link and the agent send a `linkstart` event. `waitFor` keeps it there until something is done, such as the door opening. Others walk around it meanwhile:

<<< @/../src/tut-108/main.js#door

Once it is across, `linkend` follows. The example counts with the two events how many are using the door, and shuts it when nobody is.

The doorway itself must be **closed for the nav mesh**: in the example, the door is shut while that is built. If the doorway is open, characters walk through it like anywhere else and take no notice of the door.

### One at a Time

For a narrow way such as a ladder or a log across a stream, set `capacity` to 1. Then only one character is on it at once, whichever way it goes. Those who come later stand in line a little way off its ends, out of the way of who gets on and off, and go in the order they came. They wait for as long as it takes and do not go another way. The default of 0 lets any number on it.

### Moves of Your Own

To play an animation of climbing over, or to move the character yourself, take over in `linkstart`:

```js
agent.on('linkstart', (crossing) => {
  crossing.takeOver();
  // Get the character from crossing.start to crossing.end, then send it on
  playVault(agent.node, crossing).then((done) => (done ? crossing.finish() : crossing.fail()));
});
```

When it does not get across, as it was knocked off or something is in the way, call `fail()`. The character looks for another way from where it is, and leaves this link aside for 5 seconds, or for as many as you pass to `fail`. Others are not affected. If there is no other way, the move ends as `'unreachable'`. You can also call it without taking over, such as for a character that has no key.

### Taking a Lift

What moves is not part of the nav mesh, so a lift is a link as well. Put its ends in front of the doors on the two floors, set `capacity` to 1, and have a script get the character across. While it stands in the lift there is no need to move it: [the lift takes it along](en/physics-character.md). Below, `cabin.goTo` and `walkTo` are functions of your own. The one waits until the lift is at some height, the other calls `move` in every physics step until the character is there:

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

Just to choose another animation there is no need for that. Look at `agent.crossing`, the link it is on, or `null`.

---

## Good to Know

- On a link, characters collide with nothing. Leave no obstacles between its ends.
- A character stopped or sent elsewhere halfway gets to the other end first.
- Who is on a link when it is turned off still gets across. When the character itself is removed or turned off, `linkend` is sent as well, with `crossing.completed` set to `false`, as it is after `fail()`.
- There is room for 14 names of ground and links together.
- A character after somebody who is jumping or climbing waits for them to land before it decides where to go.
