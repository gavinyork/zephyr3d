
# 资产管理

## 资产视图

项目资产存储在IndexedDB中，以文件系统的形式展示，类似 Windows 资源管理器的文件夹视图。

<video src="https://cdn.zephyr3d.org/doc/assets/videos/content-browser-1080p.mp4" controls width="640">
  您的浏览器不支持 video 标签。
</video>

> 注意
> 
> `/assets/@builtins`为只读目录，存储引擎内建资产，不受用户管理

## 资产导入

直接从操作系统拖动文件到资产视图，即可上传资产文件。

<video src="https://cdn.zephyr3d.org/doc/assets/videos/import-asset.mp4" controls width="640">
  您的浏览器不支持 video 标签。
</video>

> 注意：
> 
> 上传的模型文件（glTF/GLB、VRM/VRMA、FBX、OBJ）需要选择 **Import as Prefab** 导入为预制体，引擎才能读取；选 **Copy to project** 则只把原文件复制进项目。导入为预制体时还有三个选项：**Rebuild prefab**、**Rebuild material** 重新生成已有的预制体或材质，**Source Reference** 只对带 Morph Target 的单文件模型（GLB/VRM/FBX）生效：源文件会一并复制进项目，Morph Target 数据在需要时从它重新读取，而不是存进生成的网格资产。
>
> 发丝曲线（Alembic `.abc`、`.hair`）拖入资产窗口时会打开单独的头发导入对话框，转换成 `.zhair` 资产，供 `HairNode` 使用。

导入模型的对话框中还有 **Compress Textures**、**Compress Vertices** 和 **Generate LODs** 三个选项，默认不勾选。勾选后，导入的纹理和网格会以压缩形式发布或生成 LOD，详见[资产压缩](zh-cn/editor/asset-compression.md)。项目中已有资产的压缩设置，可以通过右键菜单中的 **Texture Settings...** 和 **Mesh Settings...** 修改。

## 移动、重命名与删除资产

在资产视图中移动或重命名资产后，场景、材质、预制体和项目设置里的引用仍然有效。编辑器记下旧路径指向的新位置，读取旧路径时自动找到移动后的文件。脚本中的 `import` 语句则在移动时直接改写。导入设置（`.zmeta`）、距离场和 Impostor 会随资产一起移动。

- **旧路径暂时不能使用**：旧路径还指向移动后的资产，在那里新建、保存或复制文件都会报错。可以把资产移回原处，或者先同步引用。
- **同步引用**：**Project** 菜单中的 **Sync Asset References** 把各文件中的旧路径改写为当前路径，然后释放旧路径。执行前需要先保存当前场景。如果脚本中的字符串（例如 `'/assets/icon.png'`）仍在使用旧路径，编辑器不会改写脚本，而是保留该路径并列出用到它的脚本。
- **检查断链**：**Project** 菜单中的 **Check Asset Links** 列出引用了不存在的文件的资产。在编辑器之外移动、重命名或删除的文件不受保护，之后请用它检查。
- **删除**：资产仍被引用时，确认对话框会列出引用它的文件。桌面版编辑器把删除的文件放进系统回收站。

旧路径的记录保存在 `/assets/.redirects.json`，请和项目一起提交到版本库。没有同步引用也可以构建和发布，构建产物同样能识别旧路径。

## 第三方库管理

**安装`npm`包**：
1. 在资产视图中点击`📦`按钮安装npm包
2. 输入包名（可包含版本号）
3. 系统通过 esm.sh 自动导入 ESM 模块
4. 在脚本中直接引用使用

<video src="https://cdn.zephyr3d.org/doc/assets/videos/install-package.mp4" controls width="640">
  您的浏览器不支持 video 标签。
</video>

**删除`npm`包**：
1. 在`Project`菜单中选择`Project Settings`
2. 右键单击`npm`包列表中要删除的项，然后点击`Remove`

<video src="https://cdn.zephyr3d.org/doc/assets/videos/remove-package.mp4" controls width="640">
  您的浏览器不支持 video 标签。
</video>

