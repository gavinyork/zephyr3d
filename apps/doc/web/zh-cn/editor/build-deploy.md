# 构建与部署

编辑器可以把项目构建成可部署的静态网页：一个 `index.html`，加上它需要的脚本、引擎模块和资源（JavaScript、WASM、纹理、模型、音频等）。构建产物可以放到任意静态网站托管上运行，例如 Nginx、GitHub Pages、对象存储的静态网站。桌面版还可以一步完成构建并上传到 Cloudflare R2。

---

## 构建项目

### 操作步骤

1. 在 **Project > Project Settings...** 中设置启动场景或启动脚本，否则无法构建。
2. 点击 **Project > Build Project**，先弹出 **Build Options** 对话框，选好后点 **Build**：
   - **Minify JavaScript**：压缩构建中的 JavaScript，默认关闭，见下文[压缩 JavaScript](#压缩-javascript)。
   - **Debug overlay on key**：在构建出的页面中按所选的键（F2、F4、F8 或 F9）显示或隐藏[调试浮层](zh-cn/performance.md#调试浮层)，包括帧率、CPU 和 GPU 时间以及最慢的 render pass。默认关闭；不开时页面仍支持 URL 参数 `?debugOverlayHotkey=<键>`。
   - **Open the dist folder when done**：构建完成后在系统文件管理器中打开 `dist` 文件夹，默认开启。只在桌面版出现，只读项目除外。

   这些选项按项目保存，下次构建时沿用，**Build and Upload to R2** 也使用同一套选项。
3. 构建产物的去向取决于项目在哪里：
   - **桌面版**：写入项目目录下的 `dist` 文件夹，覆盖上一次的构建。
   - **浏览器版，或以只读方式打开的项目**：构建完成后以 `<项目名>_dist.zip` 下载，解压即可使用。
4. 构建结束后弹出报告：脚本压缩前后的体积（开启了压缩时），以及资产压缩的统计。

构建读取的是已保存的文件，场景中未保存的修改不会进入构建。

### 压缩 JavaScript

开启 **Minify JavaScript** 后，构建中的每个 ES 模块（入口、引擎模块和项目脚本）都会在后台 Worker 中用 terser 压缩，下载的脚本体积小得多。

- 第一次压缩比较慢。结果按内容缓存在项目的 `/.cache/minified` 目录中，引擎模块占了大部分体积，只需压缩一次，之后的构建直接复用。这个目录可以随时删除，需要时会重建。
- 已经压缩过的文件和非模块脚本（KTX2 转码器、Draco 解码器的胶水代码）按原样发布。
- 个别文件压缩失败时，该文件按原样发布，构建不会中断，失败的文件列在控制台中。

调试已发布的页面时可以先关闭它，让浏览器开发者工具里的代码保持可读。

### 压缩资产

需要压缩的纹理和网格（见[资产压缩](zh-cn/editor/asset-compression.md)）以压缩副本发布，文件名带内容哈希，例如 `rock.1a2b3c4d.ktx2`，对应的源文件不会进入构建产物。不需要压缩的资产按原样发布。构建时会补齐尚未生成的压缩副本，所以第一次构建可能比较慢。

构建还会在输出根目录写入 `asset-manifest.json`，记录每个源路径对应的发布文件。引擎启动时会自动读取它，所以场景和脚本仍然使用原来的路径。这些文件运行时需要的解码器（KTX2 转码器和 Draco 解码器）也会自动打包进去。

构建报告显示纹理和网格各压缩了多少、下载体积的前后对比，以及节省的显存；每个资产的明细输出到控制台。压缩失败的资产会以源文件发布，并在报告中标出。

### Shader 预编译与预加载

项目录制过管线（场景视图工具栏中播放按钮旁的录制按钮）时，构建产物会带上 `pipeline-cache.json`，在启动画面背后预先编译这些管线，避免前几帧卡顿。构建还会记录每个场景需要的资源，并预加载启动场景的资源，让启动画面显示真实的进度。见[管线预编译与资源预加载](zh-cn/pipeline-cache.md)。

---

## 部署

- **本地预览**：用静态文件服务器（如 `http-server`、`live-server`）打开 `dist` 文件夹或解压后的目录，在浏览器中访问对应地址。不要直接双击打开 `index.html`：以 `file://` 打开时，浏览器不允许加载模块脚本和资源。
- **部署到线上**：把全部文件上传到静态网站托管环境，例如 Nginx/Apache 的静态目录、GitHub Pages / GitLab Pages、对象存储的静态网站托管（S3 + CloudFront 等），确保 `index.html` 可以直接访问。服务器需要为 `.js` 和 `.wasm` 返回正确的 Content-Type，否则浏览器会拒绝加载模块脚本和 WebAssembly。

---

## 上传到 Cloudflare R2（桌面版）

编辑器内置了 **Publish to Cloudflare R2** 插件，它在 **Project** 菜单中加入 **Build and Upload to R2...**：构建项目，再把构建产物上传到 Cloudflare R2 存储桶，只上传有变化的文件。

上传在桌面版的主进程中进行，所以只有桌面版有这个命令：R2 的 S3 接口不向网页返回 CORS 头，网页中无法直接上传。项目也必须是磁盘上的文件夹；保存在编辑器存储中的项目，先导出再以文件夹打开。

### 首次设置

1. 在 Cloudflare 后台的 **R2 > Manage API tokens** 创建一个 API 令牌，权限为对目标存储桶的 **Object Read & Write**。
2. 打开 **Project > Plugin Manager...**，在 **Built-in** 一栏点击 **Publish to Cloudflare R2** 前的 **Settings...**，填写：
   - **Account ID**：Cloudflare 账户 ID，在 R2 概览页可以看到；
   - **Access Key ID** 和 **Secret Access Key**：上一步创建令牌时显示的密钥。Secret Access Key 只在创建时显示一次。

Secret Access Key 由系统加密保存，与 LLM 的 API 密钥一样，不会以明文写入设置文件。

### 上传

1. 点击 **Project > Build and Upload to R2...**。
2. 在 **Upload to (bucket/folder)** 中填写存储桶，后面可以跟一个文件夹，例如 `my-bucket/demos/my-project`。构建产物放在这个文件夹下，页面是 `<文件夹>/index.html`。每个项目会记住上次填写的位置。
3. 需要时勾选 **Delete files in the folder that are no longer in the build**，删除该文件夹中新构建已经没有的文件。
4. 对话框显示当前的构建选项，可以通过 **Build Options...** 修改。点击 **Build and Upload** 开始。

编辑器先构建到项目的 `dist` 文件夹，再与存储桶中已有的文件逐一比较内容，相同的跳过，只上传有变化的文件，每个文件带上浏览器接受的 Content-Type。完成后显示上传和跳过的文件数，以及页面路径，可以用 **Copy Page Path** 复制。部分文件上传失败时，再上传一次即可，已经成功的文件会被跳过。

插件只负责上传。要让别人能访问页面，需要在 Cloudflare 后台为存储桶开启公开访问（r2.dev 子域名或自定义域名）。

---

## 功能待完善之处

1. **构建选项仍较少**
   - 目前只有 JavaScript 压缩和是否打开 `dist` 文件夹；
   - 尚不支持区分开发构建与发布构建（Debug/Release）、自定义输出目录结构等。

2. **环境与平台预设支持有限**
   - 当前构建流程主要面向通用 Web 环境；
   - 纹理格式不需要按平台选择：压缩纹理在加载时由各设备自行转码（详见[资产压缩](zh-cn/editor/asset-compression.md)）；
   - 暂未针对特定目标（如低性能设备）提供预设，例如项目级的压缩等级、多分辨率资源切换策略等。

3. **构建日志与错误提示不够详细**
   - 当构建失败或部分资源打包异常时，当前错误提示可能较为简单；
   - 未来计划增强：
     - 构建日志面板；
     - 更清晰的错误类型与定位信息（例如指明是哪个脚本/资源导致构建失败）。
