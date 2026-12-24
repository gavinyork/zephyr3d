# Build & Deployment

The editor builds a project into a deployable static web page: an `index.html` plus the scripts, engine modules and assets it needs (JavaScript, WASM, textures, models, audio and so on). The build runs on any static website hosting, such as Nginx, GitHub Pages or an object storage static website. The desktop app can also build and upload to Cloudflare R2 in one step, and upload the project folder or any folder to R2.

---

## Building a Project

### Steps

1. Set a startup scene or startup script in **Project > Project Settings...**; without one the project cannot be built.
2. Click **Project > Build Project**. The **Build Options** dialog comes up first; choose and click **Build**:
   - **Minify JavaScript**: minifies the JavaScript of the build, off by default; see [Minifying JavaScript](#minifying-javascript) below.
   - **Debug overlay on key**: pressing the chosen key (F2, F4, F8 or F9) in the build shows and hides the [debug overlay](en/performance.md#debug-overlay) with the frame rate, CPU and GPU times and the slowest render passes. Off by default; without it the page still takes the `?debugOverlayHotkey=<key>` URL parameter.
   - **Open the dist folder when done**: opens the `dist` folder in the system file manager when the build finishes, on by default. Shown in the desktop app only, except for read-only projects.

   These options are kept per project for the next build, and **Upload to R2** uses the same options when it uploads a build.
3. Where the build goes depends on where the project is:
   - **Desktop app**: written to the `dist` folder in the project's directory, replacing the previous build.
   - **Browser editor, or a project opened read-only**: downloaded as `<project name>_dist.zip` when the build finishes, ready to extract.
4. When the build finishes, a report shows the script size before and after minification (when it is on) and the asset compression statistics.

The build reads the saved files: unsaved changes to the scene do not go into the build.

### Minifying JavaScript

With **Minify JavaScript** on, every ES module of the build (the entry, the engine modules and the project's scripts) is minified with terser in background workers, which makes the scripts to download much smaller.

- The first minification takes a while. Results are cached by content in the project's `/.cache/minified` folder; the engine modules, the bulk of it, are minified once and later builds reuse them. The folder can be deleted at any time and is rebuilt when needed.
- Files minified already and non-module scripts (the glue code of the KTX2 transcoder and the Draco decoder) ship as they are.
- When a file fails to minify, it ships as it was and the build goes on; the failed files are listed in the console.

To debug a published page, turn it off first, so the code in the browser's developer tools stays readable.

### Compressed Assets

Textures and meshes set for compression (see [Asset Compression](en/editor/asset-compression.md)) are shipped as their compressed copies, under content-hashed names such as `rock.1a2b3c4d.ktx2`; their source files are left out. Assets that are not compressed are shipped as they are. Compressed copies that are still missing are produced during the build, so a build may take a while the first time.

The build also writes `asset-manifest.json` to the output root. It maps each source path to the file shipped for it, and the engine reads it at startup, so scenes and scripts keep using the original paths. The runtime decoders these files need (the KTX2 transcoder and the Draco decoder) are included automatically.

The build report shows how many textures and meshes were compressed, the download size before and after, and the GPU memory saved; per-asset details are written to the console. An asset that fails to compress is shipped as its source file and flagged in the report.

### Shader Precompilation and Preloading

If the project has recorded pipelines (the record button next to Play in the scene view toolbar), the build ships `pipeline-cache.json` and compiles those pipelines behind the splash screen, so the first frames do not stall. The build also records which assets each scene needs and preloads those of the startup scene, so the splash screen shows real progress. See [Pipeline Precompilation and Asset Preloading](en/pipeline-cache.md).

---

## Deployment

- **Local preview**: serve the `dist` folder or the extracted directory with a static file server (such as `http-server` or `live-server`) and open its URL in the browser. Do not open `index.html` by double-clicking it: from a `file://` URL, the browser does not load module scripts and assets.
- **Deploying online**: upload all the files to a static hosting environment, such as an Nginx/Apache static directory, GitHub Pages / GitLab Pages, or an object storage static website (S3 + CloudFront and so on), and make sure `index.html` can be reached directly. The server must send the right Content-Type for `.js` and `.wasm`, or the browser refuses module scripts and WebAssembly.
- **Embedding**: once the startup scene has been drawn, the page sets the `data-zephyr-started` attribute on its `<html>` element, so a page or test that embeds the build can tell when it is up.

---

## Uploading to Cloudflare R2 (Desktop)

The editor has a built-in **Publish to Cloudflare R2** plugin, which adds **Upload to R2...** to the **Project** menu. It uploads one of three things to a Cloudflare R2 bucket, each time sending only the files that changed:

- **A build**: builds the project and uploads the build, a page that can be visited directly.
- **The project folder**: uploads the project itself, which **Open Remote Project** can then open from the bucket.
- **Any folder**: uploads a folder on disk.

The upload runs in the main process of the desktop app, so only the desktop app has this command: R2's S3 API sends no CORS headers to web pages, so a page cannot upload to it directly. The first two need a project opened from a folder on disk; a project kept in the editor's storage has to be exported and opened as a folder first. With no project open, only a folder can be uploaded.

### First-Time Setup

1. In the Cloudflare dashboard, create an API token under **R2 > Manage API tokens**, with **Object Read & Write** permission on the target bucket.
2. Open **Project > Plugin Manager...** and, under **Built-in**, click **Settings...** in front of **Publish to Cloudflare R2**. Fill in:
   - **Account ID**: your Cloudflare account id, shown on the R2 overview page;
   - **Access Key ID** and **Secret Access Key**: the keys shown when the token was created. The Secret Access Key is shown only once, at creation.

The Secret Access Key is kept encrypted by the system, like the LLM API keys, and is never written to the settings file in plain text.

### Uploading

1. Click **Project > Upload to R2...** and choose what to upload at the top of the dialog:
   - **Build the project and upload the build**: builds and uploads the build;
   - **Upload the project folder**: uploads the project folder;
   - **Upload a folder**: uploads any folder; enter its full path under **Folder to upload**, or pick it with **Browse...**.
2. If needed, check **Pack into a zip archive** to pack the files into one zip archive and upload that; see [Packing into an Archive](#packing-into-an-archive) below.
3. In **Upload to (bucket/folder)**, enter the bucket, optionally followed by a folder, such as `my-bucket/demos/my-project`. The files go under that folder, keeping their relative paths. Each of the three remembers what was entered last: the build and the project folder per project, a folder per local folder chosen.
4. When not packing, you can check **Delete files in the folder that are no longer in the ...**, which removes the files in that bucket folder the upload no longer has. Keep the build and the project folder of a project in two folders neither of which holds the other, or the deletion removes the other's files; the dialog warns about it.
5. When uploading a build, the dialog shows the current build options, which **Build Options...** changes. Click **Build and Upload** or **Upload** to start.

The editor compares each file with what the bucket already holds, skips the identical ones and uploads only those that changed, each with a Content-Type browsers accept. When done, it shows the files uploaded and skipped and the page or folder path, which **Copy Page Path** or **Copy Folder Path** copies. If some files failed to upload, upload again: the files that made it are skipped.

The plugin only uploads. For others to reach the files, turn on public access for the bucket in the Cloudflare dashboard (an r2.dev subdomain or a custom domain).

#### The Build

The editor builds into the project's `dist` folder first, then uploads everything in `dist`; the page is `<folder>/index.html`. The build reads the saved files.

#### The Project Folder

The files uploaded are those **Export Project** exports: without the build in `dist`, the derived cache in `.cache`, the built-in assets in `assets/@builtins`, the installed packages in `libs`, and version control folders (`.git`, `.svn`, `.hg`). A `filelist.json` listing the project's files is added at the root, which **Open Remote Project** reads the project by. The upload reads the saved files.

Once uploaded, enter the folder's public URL (such as `https://<domain>/projects/my-project`) in **Open Remote Project** to open the project read-only. The editor reads the files from another domain, so the bucket needs a CORS rule letting the editor's site (such as `https://zephyr3d.org`) read them with GET; add it under **Settings > CORS Policy** of the bucket in the Cloudflare dashboard.

#### Any Folder

Every file in the chosen folder is uploaded, those in subfolders included, with nothing left out.

#### Packing into an Archive

With **Pack into a zip archive** checked, each of the three packs the files it would upload one by one into a zip archive and uploads only that:

- The archive holds the same files the upload would send, under their relative paths. The archive of the project folder is the zip **Export Project** makes, `filelist.json` included. Formats compressed already, such as PNG, JPEG, KTX2, audio and video, are stored as they are; the other files are deflated.
- **Archive name** is the archive's file name; `.zip` is added when it does not end in it. Left empty, it is `<project name>_dist.zip` for a build, `<project name>.zip` for the project folder and `<folder name>.zip` for a folder.
- The archive goes into the folder given in **Upload to**, replacing an archive of the same name and leaving the other files there alone, so there is no option to delete stale files when packing.
- The archive is written to the system's temporary folder first and deleted after the upload. When the bucket already holds an identical archive, nothing is sent. The archive records each file's modification time, so a new build is sent again even when its content has not changed.
- Archives over 64 MB are sent in parts; when cancelled or failed, the parts sent are dropped and the next upload sends the whole archive again. A file or an archive over 4 GB uses the ZIP64 format.
- Whether to pack and the archive name entered are remembered for each of the three.

---

## Limitations & Planned Improvements

1. **Few build options so far**
   - There are only JavaScript minification and whether to open the `dist` folder;
   - Separate development and release builds (Debug/Release) and a custom output layout are not supported yet.

2. **Limited environment and platform presets**
   - The build targets the general web environment;
   - Texture formats need no per-platform choice: compressed textures are transcoded by each device at load time (see [Asset Compression](en/editor/asset-compression.md));
   - There are no presets for specific targets (such as low-end devices) yet, for example a project-wide compression level or switching between asset resolutions.

3. **Build logs and error messages are basic**
   - When a build fails or some assets cannot be packed, the error message may be brief;
   - Planned improvements:
     - a build log panel;
     - clearer error types and locations (for example, naming the script or asset that made the build fail).
