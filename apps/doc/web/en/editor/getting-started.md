# Quick Start

## Open the Editor

- Online: [https://zephyr3d.org/editor/](https://zephyr3d.org/editor/)
- Desktop: download from [GitHub Releases](https://github.com/gavinyork/zephyr3d/releases); see [Desktop Editor](en/editor/desktop.md)

> **System Requirements (browser build)**
> - IndexedDB support  
> - WebGL2 or WebGPU support  
> - ES modules support  

### Create or Open a Project

On the home screen you can choose:

- **Create Project** – Create a new project. The project will be stored in IndexedDB.  
- **Open Project** – Open an existing project stored in IndexedDB.  
- **Open Remote Project** – Open a remote project in read‑only mode via URL (see below).  
- **Import Project** – Import a project from your local disk into IndexedDB.

<img src="https://cdn.zephyr3d.org/doc/assets/images/editor-main.png" width="1024"/>

### Starting from a Template

In the desktop app, the **Create Project** dialog also asks what the project starts as. **Empty** is a project with an empty scene; the templates start it as a small game that runs at once:

- **Third Person**: a character you walk, run and jump through a small yard with steps, a ramp and crates to push, followed by a camera that does not go through walls.
- **First Person**: the same kind of yard seen through your own eyes, with a pyramid of crates to push over with a click.
- **Showroom**: a model on a turning pedestal that you look around by dragging the mouse, for presenting your own models: replace **Display Model** under **Turntable** with yours.

A template is made of built-in meshes and materials, so it needs no downloads. It writes its scripts to `/assets/scripts`, makes the help on the screen as an interface file, `/assets/ui/hud.zui` (double click it to change it, see [Making an Interface](en/editor/gui.md)), saves its scene as `/assets/scenes/main.zscn`, sets that scene as the startup scene and opens it; press the run button on the toolbar to play it. The scripts are the project's own from then on, with their settings, such as walking speed or camera distance, in the Config section of the script on the node.

### The Fastest Start: Example Scenes

After creating a project, choose `Scene > Create Example Scene...`, pick **Cornell Box**, **Buildings** or **Terrain**, adjust its parameters if you like, and confirm; the editor builds a complete example scene. Save the scene and press the run button on the toolbar to see it running in the browser. The global illumination in Cornell Box needs WebGPU.

### Opening a Remote Project

**Open Remote Project** reads a project directory published on a static server, and that directory must contain `filelist.json`. Export the project with `Project > Export Project`, unpack the zip on a static server, then enter the directory's URL in Open Remote Project. The desktop app can also upload the project straight to Cloudflare R2 with **Upload the project folder** of `Project > Upload to R2...`; see [Build & Deployment](en/editor/build-deploy.md#the-project-folder).

A link can also be shared directly: `https://zephyr3d.org/editor/?project=<project directory URL>&remote&open` opens the project read-only in the editor.

### What You Can Do with a Project

Once a project is open, you can:

- Manage project assets  
- Edit scene content  
- Write and manage scripts  
- Configure project settings  
- Preview and publish your project  
