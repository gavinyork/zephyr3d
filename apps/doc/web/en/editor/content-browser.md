# Asset Management

## Content Browser

Project assets are stored in IndexedDB and displayed in a virtual file system, similar to the folder view in Windows Explorer.

<video src="https://cdn.zephyr3d.org/doc/assets/videos/content-browser-1080p.mp4" controls width="640">
  Your browser does not support the video tag.
</video>

> **Note**  
> The `/assets/@builtins` directory is read‑only and contains engine‑built‑in assets.  
> It is not managed or modified by the user.

---

## Importing Assets

You can import assets by dragging files directly from your operating system into the **Content Browser**.

<video src="https://cdn.zephyr3d.org/doc/assets/videos/import-asset.mp4" controls width="640">
  Your browser does not support the video tag.
</video>

> **Note**  
> Uploaded model files (glTF/GLB, VRM/VRMA, FBX, OBJ) must be imported with **Import as Prefab** for the engine to load them; **Copy to project** only copies the original file into the project. Importing as a prefab offers three more options: **Rebuild prefab** and **Rebuild material** regenerate an existing prefab or material, and **Source Reference** only applies to single-file models with morph targets (GLB/VRM/FBX): the source file is copied into the project as well, and morph target data is rebuilt from it on demand instead of being stored in the generated mesh assets.
>
> Hair curves (Alembic `.abc`, `.hair`) dropped into the asset view open a separate hair import dialog that converts them to a `.zhair` asset for `HairNode`.

The model import dialog also offers **Compress Textures**, **Compress Vertices** and **Generate LODs**, all off by default. They mark the imported textures and meshes for compressed shipping or levels of detail; see [Asset Compression](en/editor/asset-compression.md). Settings for assets already in the project are under **Texture Settings...** and **Mesh Settings...** in the right-click menu.

---

## Moving, Renaming and Deleting Assets

References in scenes, materials, prefabs and project settings keep working after an asset is moved or renamed in the asset view. The editor remembers where each old path leads, and reading an old path finds the file where it is now. `import` statements in scripts are rewritten right away. Import settings (`.zmeta`), distance fields and impostors move along with their asset.

- **Old paths stay taken**: an old path still leads to the moved asset, so creating, saving or copying a file there is an error. Move the asset back, or sync the references first.
- **Syncing references**: **Sync Asset References** in the **Project** menu writes the current paths into every file that names an old one, then frees the old paths. Save the open scene first. Strings in scripts, such as `'/assets/icon.png'`, are not rewritten: their old paths are kept, and the scripts using them are listed.
- **Checking links**: **Check Asset Links** in the **Project** menu lists the assets that reference missing files. Files moved, renamed or deleted outside the editor are not taken care of, so run it afterwards.
- **Deleting**: when an asset is still in use, the confirmation lists the files that reference it. The desktop editor puts deleted files into the system trash.

The old paths are stored in `/assets/.redirects.json`; commit it to version control with the project. Projects can be built and published without syncing, as builds know the old paths too.

---

## Managing Third‑Party Libraries

### Installing an `npm` Package

1. In the **Content Browser**, click the `📦` button to install an npm package.  
2. Enter the package name (you can include a version specifier).  
3. The system uses **esm.sh** to automatically pull the package as an ESM module.  
4. You can then import and use it directly in your scripts.

<video src="https://cdn.zephyr3d.org/doc/assets/videos/install-package.mp4" controls width="640">
  Your browser does not support the video tag.
</video>

### Removing an `npm` Package

1. Open **Project → Project Settings** from the menu.  
2. In the npm package list, right‑click the package you want to remove and choose **Remove**.

<video src="https://cdn.zephyr3d.org/doc/assets/videos/remove-package.mp4" controls width="640">
  Your browser does not support the video tag.
</video>
