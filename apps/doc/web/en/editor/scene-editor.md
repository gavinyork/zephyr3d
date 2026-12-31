# Scene Editing

## Scene Management

**Create a Scene**  
- Menu: `Scene → New Scene`

**Save a Scene**  
- Shortcut: `Ctrl + S`  
- Menu: `Scene → Save Scene`

---

## Creating Objects

Use the **Add** menu in the main menu bar to add objects to the scene:

- Built‑in meshes (Box, Sphere, Plane, Cylinder, Torus, Tetrahedron)  
- Lights (Directional Light, Point Light, Spot Light, Rect Light)  
- Cameras (perspective, orthographic)  
- Text (TextSprite, MSDFText, MSDFTextSprite)  
- Sprites  
- Particle systems  
- Water  
- Local fog, and spaces without fog (see [Fog](en/fog.md))  
- Nav meshes (see [Navigation in the Editor](en/editor/navigation.md))  
- Terrain  
- Foliage  

An object added from the Add menu follows the mouse at first; left-click in the viewport to place it, or press `Esc` to cancel.

You can also drag prefabs (such as models) from the **Content Browser** into the **Viewport** to add them to the scene.

<video src="https://cdn.zephyr3d.org/doc/assets/videos/add-object-1080p.mp4" controls width="640">
  Your browser does not support the video tag.
</video>

---

## Editing Transforms

### Move

- Activate: `W` key or the Move tool button on the toolbar  
- Features:
  - Drag an axis to move along a single axis  
  - Drag a plane handle to move freely within that plane  
  - Drag the center cube to perform surface snapping / placement  

### Scale

- Activate: `R` key or the Scale tool button on the toolbar  
- Features:
  - Drag an axis to scale along a single axis  
  - Drag the center cube to scale uniformly  

### Rotate

- Activate: `E` key or the Rotate tool button on the toolbar  
- Features:
  - Drag a rotation ring to rotate around a specific axis  
  - Click empty space to enter trackball‑style free rotation mode  

<video src="https://cdn.zephyr3d.org/doc/assets/videos/transform-object-1080p.mp4" controls width="640">
  Your browser does not support the video tag.
</video>

---

## Node Operations

- `Ctrl + D` or the duplicate button on the toolbar – duplicate the selected object  
- `Delete` – delete the currently selected node  

<video src="https://cdn.zephyr3d.org/doc/assets/videos/duplicate-object-1080p.mp4" controls width="640">
  Your browser does not support the video tag.
</video>

---

## Editing Properties

When an object is selected in the scene, you can edit its properties in the **Inspector** on the right:

- Transform  
- Visibility  
- Attached scripts  
- Animation settings  

Mesh nodes also have a few properties related to [levels of detail (LOD)](en/mesh-lod.md):

- **ForcedLod**: always uses one level of detail; -1 chooses by distance
- **MinLod**: the most detailed level used when choosing by distance

---

## Viewport Display

The switches in the **View** menu only affect the editor viewport and are not saved with the scene:

- **Grid**: shows the ground grid
- **Wireframe**: draws everything in the viewport as the edges of its triangles (meshes, particles, sprites, hair, terrain, water, grass), at the current level of detail. The edges of indexed geometry are built from data read back from the GPU and appear a few frames after turning it on
- **LOD Coloration**: shades meshes by level of detail (white, red, green, blue, yellow, fuchsia, cyan and purple for levels 0 to 7); meshes without levels of detail are white
- **Shadow Cache**: for a directional light with ShadowCaching on, tints the view by how its shadow was drawn this frame: red where cached objects were drawn again, blue where only moving objects were, green where the shadow came from the cache. See [Shadow Caching](en/shadow-intro.md#shadow-caching)
- **Show Nav Meshes**: shows all nav meshes of the scene without selecting them, green where they fit the scene and orange where they have to be built again

---

## Special Editing Modes

Some node types use dedicated editing tools.  
For example, terrain uses brush tools for sculpting height and painting surface textures.

For such nodes:

1. Select the node.  
2. Click the **Edit** button on the toolbar to enter the special editing mode.  
3. Click the same button again to exit the editing mode.

<video src="https://cdn.zephyr3d.org/doc/assets/videos/edit-object-1080p.mp4" controls width="640">
  Your browser does not support the video tag.
</video>
