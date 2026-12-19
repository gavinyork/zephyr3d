# 性能优化

> 本页代码仅作示意，省略了 import 和应用初始化。

本页先介绍如何找出性能瓶颈，再介绍 Zephyr3D 中用来提升渲染速度、缩短加载时间、降低内存占用的几种手段：**实例化渲染**、**BatchGroup 合批**、**纹理压缩**、**顶点压缩**、**网格 LOD**和**降低渲染分辨率**。对每一项，分别说明它能节省什么、有什么代价和局限，以及在编辑器和代码中怎么使用。

## 性能诊断

优化之前先确认时间花在哪里：CPU（draw call、剔除、脚本）还是 GPU；如果是 GPU，又是哪个 pass。下面几种工具由浅入深。

### 调试浮层

任何基于 `Application` 的页面都内置一个调试浮层：帧率、帧时间、CPU 和 GPU 时间，以及最耗 GPU 时间的 10 个 render pass 和其中的主要部分，每半秒按平均值刷新一次。在页面 URL 后加上 `?debugOverlayHotkey=<键>`，或者在创建应用时设置热键，之后按这个键切换显示：

```ts
const app = new Application({
  backend: backendWebGPU,
  canvas,
  // KeyboardEvent.key 的值，如 'F2'
  runtimeOptions: { debugOverlayHotkey: 'F2' }
});
```

编辑器发布的页面同样支持 URL 参数，也可以在[构建选项](zh-cn/editor/build-deploy.md)中用 **Debug overlay on key** 固定一个键，此时以它为准，不再看 URL 参数。本文档中的示例已设置为 `` ` `` 键（在 URL 中写作 `%60`）。

GPU 时间来自 WebGPU 的时间戳查询；在 WebGL2 或不支持时间戳查询的设备上，只显示帧率和 CPU 时间。浮层显示期间会打开 render graph 的逐 pass 计时，本身有少量开销。

读法：

- **GPU 时间接近帧时间**：瓶颈在 GPU。看排在前面的 pass，对照本页后面的手段，例如[降低渲染分辨率](#降低渲染分辨率)，或关掉对应的后处理、降低阴影设置。
- **CPU 时间接近帧时间，GPU 时间明显更短**：瓶颈在 CPU，通常是 draw call 和剔除，见[实例化渲染](#实例化渲染)和 [BatchGroup 合批](#batchgroup-合批)。
- **偶发的长帧**：多半是首次使用的管线在当场编译，见[管线预编译与资源预加载](zh-cn/pipeline-cache.md)，用 `getEngine().pipelineCache.getStats()` 的 `onDemand` 确认。

### 编辑器中的工具

- **View > Profiler**：逐 pass 的 GPU 时间表，比浮层更详细，包括每个 pass 下的子范围。需要 WebGPU。
- **View > Shadow Cache**：按本帧阴影的绘制方式给画面着色，红色多说明阴影缓存没有起作用，见[阴影缓存](zh-cn/shadow-intro.md#阴影缓存)。
- **View > LOD Coloration**、**Wireframe**：检查 LOD 的切换距离和三角形密度，见[细节层次（LOD）](zh-cn/mesh-lod.md)。

### 遮挡了多少

`camera.measureVisibilityAsync()` 统计相机下一帧画了多少东西、其中多少真正出现在画面上：通过剔除的物体按渲染分辨率画进一张物体 ID 缓冲，读回后检查每个物体有没有至少一个像素可见。

```ts
const stats = await camera.measureVisibilityAsync();
if (stats) {
  console.log(`画了 ${stats.drawnDrawables} 个物体、${stats.drawnTriangles} 个三角形，` +
    `其中可见 ${stats.visibleDrawables} 个、${stats.visibleTriangles} 个三角形`);
  // 被完全挡住、三角形最多的节点
  console.table(stats.hidden);
}
```

可见比例很低时，说明大量几何体画了却被挡住：考虑用 LOD 降低远处的面数，或把被墙挡住的内容按区域显示和隐藏。这次测量要多画一个全分辨率的 pass 并读回，只在诊断时调用。只有 `gpuPickable` 为 true（默认）的节点参与统计；GPU 实例剔除之后才丢弃的实例仍计为已绘制。

### 帧捕获与 GPU 资源

- **`?gpumarkers`**：在编辑器或发布页面的 URL 中加上它，GPU 命令会按 render graph pass、性能计时范围和阴影级联分组命名，在 PIX、RenderDoc 等工具的帧捕获中一眼就能看出每段命令属于哪里。只对 WebGPU 有效。自己的应用中设置 `device.debugGroupsEnabled = true` 即可。
- **`?gpustats`**：仅编辑器。每 10 秒在控制台输出 WebGPU 后端的 GPU 对象计数：各类缓冲区的数量和大小、纹理、绑定组（按标签和创建位置）、等待中的映射、在途帧数。用来查显存持续增长或设备丢失。

### 通过 MCP 测量

桌面编辑器的 [MCP 服务](zh-cn/editor/desktop.md#mcp-服务)提供几个测量工具，适合让 AI 助手做 A/B 对比（改一项设置、测量、改回）：

| 工具 | 测量内容 |
| --- | --- |
| `editor_frame_timing` | 接下来若干帧的 GPU、CPU 和帧时间（均值、中位数、p90 等）；`passes: true` 时还给出每个 render pass 的 GPU 时间 |
| `scene_visibility_stats` | 当前相机的绘制量与可见量，即上文的 `measureVisibilityAsync()` |
| `shadow_cache_stats` | 每个方向光级联在若干帧内各种绘制方式的次数，以及整个重绘的原因 |
| `gi_stats`、`sdf_stats` | 全局光照和 SDF 的状态，例如哪些网格的材质还没有进入体素场景 |

---

## 实例化渲染

### 作用

共用同一个图元、并使用同一材质的实例的网格，会合并成一次实例化绘制，而不是每个网格各发一次 draw call。每个网格仍然有自己的变换和材质实例参数（颜色、数值等），这些数据打包成逐实例数据。这样可以大幅降低 CPU 发出 draw call 的开销，而场景中有大量重复物体（植被、岩石、道具、模块化建筑）时，瓶颈通常就在这里。

合批是自动的：渲染队列每帧把可见的网格分组。网格要参与合批，需要满足：

- 材质是**材质实例**，即用 `material.createInstance()` 创建的；直接使用材质本身的网格会逐个绘制；
- 和其他网格使用**同一个图元**和**同一个核心材质**；
- 没有变形目标（Morph Target）；如果是骨骼网格，每个顶点最多 4 个骨骼影响；
- 设备是 WebGL2 或 WebGPU。

### 在编辑器中

选中网格，在属性中开启 **Geometry Instance**：网格会改用其材质的实例，和其他同样开启的网格合批。

### 在代码中

```ts
const shape = new BoxShape();
const material = new PBRMetallicRoughnessMaterial();
for (let i = 0; i < 1000; i++) {
  // 同一个图元、同一材质的实例：全部合成一次 draw call
  const mesh = new Mesh(scene, shape, material.createInstance());
  mesh.position.setXYZ(Math.random() * 100, 0, Math.random() * 100);
  // 逐实例的参数不影响合批
  mesh.material.albedoColor = new Vector4(Math.random(), Math.random(), Math.random(), 1);
}
```

加载的模型默认不使用实例化，可以在加载时开启：

```ts
const tree = await getEngine().resourceManager.fetchModel('/models/tree.glb', scene, {
  enableInstancing: true
});
```

### 局限

- CPU 仍然要每帧剔除和排序每一个网格。网格多到上万个时，这部分逐网格的开销会成为瓶颈，这时应改用 [BatchGroup](#batchgroup-合批)。
- 同一批实例在一次调用中绘制，透明实例无法按远近排序，需要配合[顺序无关透明（OIT）](zh-cn/oit.md)。
- 逐实例数据放在 64 KB 的 uniform 缓冲中，批次过大时会自动拆成多次 draw call。
- 带 LOD 的网格按当前所用级别分成多个批次，所以 LOD 会增加 draw call。

更多内容见[几何体实例化](zh-cn/instancing-intro.md)。

---

## BatchGroup 合批

### 作用

`BatchGroup` 会缓存其下网格的批次，而不是每帧重建。CPU 不再逐个剔除、排序、打包这些网格，而是把整个组当作一个对象处理。在 WebGPU 上，缓存的绘制还会录制成 render bundle，重放时几乎没有 CPU 开销。

在 WebGPU 上，组还会把部分工作交给 GPU（属性 `gpuInstanceCulling`，默认开启）：

- **GPU 实例剔除**：每个视图绘制前，由一个 compute pass 去掉该视图看不到的实例，主相机和每个阴影级联都会剔除。
- **GPU 选取 LOD**：设备支持 `indirect-first-instance` 时，同一个 pass 还会为每个实例选取 LOD 级别，网格换级不会导致缓存重建。

移动网格、修改材质实例参数，都会直接更新缓存的批次。只有组的内容变化时才会重建缓存：增加或移除网格、显示或隐藏网格、更换图元或材质。

### 在编辑器中

在场景层级视图中右键点击节点，选择 **Create Batch Group**，再把网格拖到它下面。网格最好开启 **Geometry Instance**，这样它们才能彼此合批。

### 在代码中

```ts
const group = new BatchGroup(scene);
for (let i = 0; i < 10000; i++) {
  const rock = new Mesh(scene, rockShape, rockMaterial.createInstance());
  rock.parent = group;
  rock.position.setXYZ(Math.random() * 500, 0, Math.random() * 500);
}
// WebGPU：逐实例的 GPU 剔除和 LOD 选取（默认开启）
group.gpuInstanceCulling = true;
```

### 局限

- 内容变化会重建整个组的缓存：不要每帧增删或隐藏组内的网格，频繁变化的物体应放在组外。
- 没有 GPU 剔除时（WebGL，或关闭了 `gpuInstanceCulling`），只要组可见，就会绘制组内全部网格，包括视野外的。很大的区域应拆成多个组，让整组可以被剔除。
- 在 WebGL 上，以及 GPU 路径不覆盖的网格，LOD 由 CPU 逐网格选取，网格换级会重建缓存；有滞回，这种情况很少发生。
- GPU 选级没有平滑过渡：网格正好处在切换距离附近时，相机移动可能让它在两级之间来回切换。

---

## 纹理压缩

### 作用

纹理通常是下载量和显存占用中最大的部分。压缩纹理在 GPU 上保持压缩状态：块压缩纹理的显存只有 RGBA8 的四分之一到八分之一，采样时的带宽也相应减少，渲染也会更快。Zephyr3D 使用 **Basis Universal** 编码的 **KTX2** 文件：一个文件适用于所有设备，加载时转码为 GPU 支持的最佳格式（桌面端 BC7 或 BC1/BC3，移动端 ETC2 或 ASTC，最后退回 RGBA8）。

| 存储格式 | 用途 |
| --- | --- |
| ETC1S | 文件最小，用于颜色纹理 |
| UASTC | 质量最高，用于法线贴图、遮罩、打包通道 |

### 在编辑器中

- 导入模型时勾选 **Compress Textures**。
- 项目中已有的纹理，在资产视图中右键选择 **Texture Settings...**，设置用途、压缩方式（**Auto** 会给颜色纹理选 ETC1S，给法线和遮罩选 UASTC）、质量、最大尺寸和 mipmap。

编辑器在后台编码，视口中显示的就是压缩后的效果，构建时发布 KTX2 副本。详见[资产压缩](zh-cn/editor/asset-compression.md)。

### 在代码中

KTX2 文件和其他纹理一样加载；可以事先用 `basisu`、`toktx` 等工具编码：

```ts
const albedo = await getEngine().resourceManager.fetchTexture('/textures/rock-albedo.ktx2');
const normal = await getEngine().resourceManager.fetchTexture('/textures/rock-normal.ktx2', {
  linearColorSpace: true
});
```

带 `KHR_texture_basisu` 扩展的 glTF 模型会自动加载其 KTX2 纹理。编辑器构建的项目通过资产清单分发，代码里加载 `/assets/rock.png` 时会自动拿到压缩副本，不用改代码；见[资源加载](zh-cn/asset-loading.md)。

### 局限

- 压缩是有损的；ETC1S 在渐变和法线贴图上会出现块状瑕疵，需要按纹理选择用途和格式。
- 转码在加载时于 Web Worker 中进行；第一次加载 KTX2 纹理时需要下载转码器。
- 编辑器只压缩 PNG、JPEG、WebP；TGA、HDR、EXR 按原样发布。
- 暂不使用双通道法线贴图格式（BC5、EAC RG）。

---

## 顶点压缩

### 作用

顶点压缩可以缩小网格文件；顶点属性量化后，GPU 上的顶点缓冲也会变小：

- 编辑器把网格存为 **meshopt** 压缩的二进制 `.zmsh`：法线和切线用八面体编码成 8 或 16 位整数，顶点色和骨骼权重量化为 8 位。顶点越小，显存占用和绘制时的带宽都越少。
- 运行时，glTF 导入器支持 `EXT_meshopt_compression` / `KHR_meshopt_compression`、`KHR_draco_mesh_compression` 和 `KHR_mesh_quantization`。

### 在编辑器中

- 导入模型时勾选 **Compress Vertices**。
- 项目中已有的网格，右键 `.zmsh` 文件选择 **Mesh Settings...**，把 **Compression** 设为 **meshopt**，并选择 **Normal Precision**（默认 12 位，肉眼看不出差别）。

### 在代码中

用 `gltfpack`（meshopt 和量化）或 `gltf-transform`（Draco 或 meshopt）等工具压缩 glTF 文件，然后照常加载，解码器随引擎提供：

```ts
const model = await getEngine().resourceManager.fetchModel('/models/city.glb', scene);
```

### 局限

- 加载时解码要占用 CPU 时间，与网格大小成正比；meshopt 的解码速度远快于 Draco。
- Draco 只减少下载量：数据会被解码为全精度。只有量化的属性（`KHR_mesh_quantization`，或编辑器的 meshopt 编码）才能减少显存。
- 编辑器不量化顶点位置和纹理坐标。
- 8 位法线在平滑的低面数表面上能看出来；除非更在意显存，否则保持默认的 12 位。

---

## 网格 LOD

### 作用

带 LOD 的网格在屏幕上变小时会换用简化版本，所以远处物体的三角形和顶点开销更少，主视图和阴影贴图都受益。各级 LOD 是同一组顶点上的不同索引段，骨骼网格和变形目标在每一级都能正常工作。

### 在编辑器中

- 导入模型时勾选 **Generate LODs**，并设置 **Min Triangles**、**Triangles Per Level**、**Pixel Error**。
- 项目中已有的网格，打开 **Mesh Settings...** 开启 **Generate LODs**。LOD 在后台生成，构建时一起发布。
- 形状资产（球体、立方体等）的属性中有 **GenerateLODs**。
- 网格节点有 **ForcedLod** 和 **MinLod**，可以固定或限制所用的级别。

### 在代码中

```ts
// 加载模型时生成 LOD
const model = await getEngine().resourceManager.fetchModel('/models/tree.glb', scene, {
  generateLods: true // 或 { lodMinTriangles: 200, lodReduction: 0.5, lodPixelError: 8 }
});

// 形状随几何体一起生成 LOD
const sphere = new SphereShape({ radius: 1, verticalDetail: 32, horizonalDetail: 64, lod: {
  lodMinTriangles: 100, lodReduction: 0.5, lodPixelError: 8
} });

// 在低端设备上更早切换到简化版本
camera.lodDistanceScale = 2;
```

`SharedModel.generateLods`、手动设置 LOD 以及调试视图，见[细节层次（LOD）](zh-cn/mesh-lod.md)。

### 局限

- LOD 减少的是三角形，不是内存：所有级别都常驻，还额外增加了各级的索引。
- 级别直接切换，没有淡入淡出，切换时可能看到跳变；如果明显，可以降低 Pixel Error 或 `camera.lodDistanceScale`，让切换发生在更远处。
- 简化时不考虑骨骼权重，也不减少骨骼数量。
- 只有三角形列表网格能生成 LOD。加载时生成在主线程进行，大模型会比较耗时；优先在编辑器中生成，LOD 随构建发布，没有加载时的开销。
- 实例化网格按当前所用级别分成多个批次，draw call 会增加；在 WebGPU 的 BatchGroup 中，改为在 GPU 上逐实例选级。

---

## 降低渲染分辨率

### 作用

GPU 的开销大多与像素数成正比：光照、后处理、半透明叠加都是逐像素计算。`camera.resolutionScale`（0.25～1，默认 1）让场景按输出分辨率的这个比例渲染，像素数随它的平方减少，0.75 时只剩 56%，0.5 时 25%。开着 [TAA](zh-cn/posteffect-taa.md) 时，抖动的低分辨率帧被累积回输出分辨率，大部分细节能恢复；TAA 之后的效果（Bloom、色调映射、FXAA 等）仍在输出分辨率下运行。

画面卡在 GPU 上时（尤其是高 DPI 屏幕和集成显卡），这是最直接的手段；CPU 是瓶颈（draw call、剔除）时它没有帮助，应该看前面几节。

### 在编辑器中

在相机属性中设置 **ResolutionScale**，同时打开 **PostProcessing > TAA** 分组的 **Enabled**。

### 在代码中

```ts
camera.TAA = true;
// 按输出分辨率宽高各 75% 渲染，约 56% 的像素
camera.resolutionScale = 0.75;
```

### 局限

- 没开 TAA 时只是双线性拉伸，画面明显变糊。
- 比例越低，运动中和刚露出的区域越模糊，静止后才完全收敛；低于 0.5 只适合应急。
- 阴影贴图的分辨率不随它变化，阴影的开销要通过阴影本身的设置降低。
- 降低分辨率时，材质纹理会向更精细的 mip 级别偏移，纹理带宽不会随像素数同比例下降。

取舍和纹理 mip 偏移的细节见 [TAA](zh-cn/posteffect-taa.md#降低渲染分辨率)。
