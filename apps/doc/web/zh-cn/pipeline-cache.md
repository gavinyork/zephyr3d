# 管线预编译与资源预加载

一次绘制第一次用到某种新的 shader 与渲染状态组合时，浏览器要先编译管线（PSO），这一帧会一直等它。材质和效果多的场景里，表现为新东西第一次出现在屏幕上时卡顿。加载场景还有第二个问题：资源没拉取完之前，谁也不知道还剩多少，进度条动不起来。

Zephyr3D 用提前录制的两份记录解决这两个问题：

| 记录 | 文件 | 用途 |
| --- | --- | --- |
| 管线缓存 | `/pipeline-cache.json` | 在需要它们的绘制之前预先编译录制下来的管线 |
| 预加载列表 | 每个场景旁的 `<场景>.zscn.zpreload` | 先拉取场景的资源，总量已知，进度条准确 |

编辑器负责录制，构建产物自动使用。直接基于 Scene API 编写的应用也可以通过 `getEngine().pipelineCache` 和 `getEngine().assetPreloader` 使用同样的文件。

> 本页代码为片段示意，省略了 import 与应用初始化。

## 在编辑器中录制

**录制管线。** 场景视图工具栏上的录制按钮（在播放按钮旁边）会在新标签页中运行项目，并把用到的每个管线录制到项目根目录的 `/pipeline-cache.json`。录制期间右上角显示红色标记。文件每隔几秒写入一次，标签页隐藏时也会写入，录完直接关闭标签页即可。

只有画出来的东西才会被录制，所以要把重要的内容都走一遍：到每个区域去，触发各种效果，切换应用会切换的材质和设置。每次录制都在已有记录上追加，多次短录制与一次长录制效果相同。

文件里每个后端各存一份记录。用 WebGPU 录制不会录下 WebGL2 需要的管线，构建产物可能回退到 WebGL2 时，要在两个后端各录一次。

**为其他浏览器录制（仅 WebGPU）。** 不同浏览器的 WebGPU 支持的特性和限制值不同，引擎会据此走不同的渲染路径，用到不同的管线。只在 Chrome 中录制的缓存，会缺少 Firefox 或 Safari 用到的管线。点击录制按钮后先弹出 **Record Pipelines** 对话框，在 **Device** 中选择为哪个浏览器录制：

- **This browser**：录制当前浏览器用到的管线。
- 导入的设备配置：录制期间预览被限制为该浏览器的特性和限制值，于是走它会走的路径，录下它会用到的管线。

导入设备配置的步骤：

1. 在对话框中点击 **Copy Capture Script**，复制采集脚本。
2. 在目标浏览器中打开任意一个启用 WebGPU 的页面，例如已发布的构建，打开开发者工具的控制台（F12），粘贴并运行脚本。它把该浏览器的名称、特性和限制值复制到剪贴板。
3. 回到编辑器，点击 **Import from Clipboard**。

对话框会列出所选配置与当前浏览器的差别：缺少哪些特性、哪些限制值更低。导入的配置和上次的选择按项目保存。

各次录制都写进同一个 `/pipeline-cache.json`，每个管线记下它是在哪些配置下录到的。启动时，设备只编译与自己最接近的配置下的管线：缺少的特性最少，其次多出的特性最少，再次限制值不同的最少。需要本设备没有的特性的管线无论如何都会被跳过。所以给每种目标浏览器各录一次，一份缓存就能同时服务它们。

**预热相机。** 玩家较晚才能到达的地方容易漏录。在场景层级中右键点击一台非当前激活的相机，勾选 `Pipeline Warmup Camera`。录制期间，场景第一次显示时，它的每台预热相机会在后台渲染几帧，把看到的内容也录下来，屏幕上显示的画面不受影响。

**预加载列表。** 录制期间，每个被加载的场景还会把它拉取的资源记录到自己的预加载列表里。构建项目时，编辑器会把每个场景再加载一遍，记录它启动时需要的资源，并在列表中写入每个文件的大小，使加载进度按字节加权。有些节点要在场景文件读完后才知道自己要加载什么，例如植被层的 prefab、模型和 impostor；加载场景会等它们加载完（`Scene.whenAssetsLoaded()`），所以它们同样会被记录，并随场景一起显示。

**设置。** `Project Settings → Precompile Recorded Pipelines`（默认开启）决定构建产物是否带上管线缓存并在启动时编译。`Project → Clear Pipeline Cache...` 删除全部记录，例如在材质大改之后，让下一次录制从头开始。

## 构建产物的启动过程

编辑器构建的项目按以下顺序启动：

1. 并行编译录制的管线、预加载启动场景的资源。内置的启动画面把两者合成一个进度条显示。
2. 加载启动场景，此时它的资源已在缓存中；随后释放预加载持有的资源。
3. 渲染第一帧，期间编译没有被录制到的管线，然后隐藏启动画面。

缺少管线缓存或预加载列表都不算错误：此时构建产物按需编译管线，场景加载时没有已知的总量。

## 在代码中使用记录

在自己的启动代码里做同样的事，配合自己的加载界面：

```ts
const engine = getEngine();
const progress = new LoadingProgress(myLoadingScreen);

const loading: Promise<unknown>[] = [];
if (await engine.VFS.exists(PIPELINE_CACHE_FILE)) {
  const pipelines = engine.pipelineCache.createTask();
  progress.trackPipelines(pipelines, 1);
  loading.push(pipelines.run());
}
const assets = engine.assetPreloader.createTask(['/assets/main.zscn.zpreload']);
progress.trackPreload(assets, 2);
loading.push(assets.run());
await Promise.all(loading);

const scene = await engine.loadSceneFromFile('/assets/main.zscn');
assets.release();
// ... make the scene renderable and run the application
await progress.finish();
```

`LoadingProgress`、`PIPELINE_CACHE_FILE` 和各个任务类来自 `@zephyr3d/scene`。

- **`LoadingProgress`** 把带权重的多个阶段合成一个只进不退的进度条。`myLoadingScreen` 实现 `LoadingScreen` 接口：必须有 `setProgress(fraction)`，可选 `setMessage(text)`、`showError(message)` 和 `hide()`。加载界面应写在页面标记里，这样在任何脚本加载之前就能显示。`addStage()` 可以添加自己的阶段，例如加载场景。
- **`pipelineCache.createTask()`** 默认读取 `/pipeline-cache.json`；也可以传入其他路径或已经读出的记录。其他后端的记录会被跳过。`run({ priority: 'background' })` 每次只编译少量管线并分摊到多帧，适合在当前关卡运行时准备下一关；默认的 `'foreground'` 在加载界面后以最快速度编译。
- **`assetPreloader.createTask()`** 通过资源管理器拉取记录的每个资源，之后加载场景时直接命中缓存。任务会持有加载的资源直到调用 `release()`；场景加载完成后调用它，没有被其他地方引用的资源随即释放。

## 检查覆盖情况

`getEngine().pipelineCache.getStats()` 报告管线是如何产生的：

| 字段 | 含义 |
| --- | --- |
| `precompiled` | 预先编译的管线数 |
| `precompiledUsed` | 其中被绘制或计算调度用到的 |
| `onDemand` | 绘制时才编译、造成卡顿的管线数 |
| `onDemandPrograms` | 最近按需编译的管线所属的程序 |

运行中 `onDemand` 持续增长，说明录制有遗漏：把那一段重新录一遍，或在那里加一台预热相机。`precompiledUsed` 远小于 `precompiled`，说明缓存里有应用已不再使用的管线；清空后重新录制。

## 不用编辑器录制

录制由设备本身完成。`getDevice().getPipelineRecorder()` 返回录制器（设备没有可录制的管线时为 null）；在第一帧之前调用 `begin()`，渲染之后用 `export(tag)` 得到要保存的 `PipelineCacheData`。`pushTag()`/`popTag()` 用于分组，例如每个关卡一个标签。录制必须在第一帧之前开始：render bundle 重放绘制时不会再次请求管线，只在更早录好的 bundle 里用到的管线会被漏掉。

要为另一种浏览器录制，创建 `Application` 时传入 `deviceProfile`。它是一个 `DeviceProfile`（来自 `@zephyr3d/device`）：`name` 是名称，`features` 是允许启用的特性，`limits` 是各项限制值的上限，与编辑器采集脚本输出的格式相同。只对 WebGPU 后端有效。

```ts
const app = new Application({
  backend: backendWebGPU,
  canvas,
  // 采集脚本在目标浏览器中输出的 JSON
  deviceProfile: JSON.parse(firefoxProfileJson)
});
```

## 限制与坑

- 记录只对录制时的 shader 有效。升级引擎或修改材质后 shader 会变，旧记录不再匹配：它们会被跳过，或白白编译、只耗时间不起作用。发布前重新录制。
- 在特性更多的设备上录制的缓存，包含特性较少的设备无法创建的管线，例如用到它没有的 shader 扩展或存储纹理格式。预编译会逐个检查，跳过这类管线，计入进度的 `skipped`。这些设备上引擎本来就走另一条路径，它需要的管线只能在它的配置下录制，见上文[为其他浏览器录制](#在编辑器中录制)。
- 设备配置只能去掉特性、降低限制值，不能添加当前浏览器没有的特性。目标浏览器有而当前浏览器没有的特性，对话框会单独列出，这部分管线要换一个支持它们的浏览器录制。
- 设备配置只模拟特性和限制值。浏览器之间不以特性体现的差异（运行时检测的行为差异）不会被模拟，少数管线可能仍然对不上，在目标浏览器中表现为按需编译，可以用 `getStats()` 检查。
- WebGL2 下缓存编译的是 shader 程序；其余状态设置开销很小，不做缓存。
- 带有无法保存的选项（例如回调或自定义 VFS）的拉取不会被记录进预加载列表，这些资源在场景请求时才加载。
- 预加载的资源在 `release()` 之前一直占用内存。很久以前录制的列表可能包含场景已不再使用的资源，它们只浪费加载时间，在释放时被回收。
