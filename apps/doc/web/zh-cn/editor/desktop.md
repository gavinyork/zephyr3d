# 桌面编辑器

Zephyr3d Editor 除了浏览器版本，也提供基于 Electron 的桌面运行环境。桌面版复用同一套编辑器 UI 和项目工作流，但额外提供本地文件系统、系统插件目录、MCP 服务和内置 LLM Chat 能力。

浏览器版本适合快速体验和轻量编辑；桌面版本更适合真实项目开发、自动化集成和 AI 辅助编辑。

## 运行方式

桌面版安装包可以从 [GitHub Releases](https://github.com/gavinyork/zephyr3d/releases) 下载。

### 从源码运行（开发者）

需要完整的仓库，并先构建编辑器（`npm run build --prefix utility/editor`），再启动桌面编辑器：

```sh
npm run electron:start --prefix utility/editor
```

打包桌面应用：

```sh
npm run electron:dist --prefix utility/editor
```

Windows 开发环境也可以创建桌面快捷方式：

```sh
npm run electron:dev:install-shortcut --prefix utility/editor
```

桌面版通过受限的 preload bridge 暴露 `window.zephyrEditorDesktop`，渲染进程仍然通过编辑器的 VFS 抽象访问数据，不需要业务代码直接访问 Node.js API。

## 本地项目与插件

在浏览器版本中，项目和编辑器数据主要保存在 IndexedDB 中。桌面版本会把编辑器元数据、系统插件和项目数据保存到 Electron 用户数据目录下的 `editor-storage` 中（`app.getPath('userData')/editor-storage`）。Windows 免安装 zip 版从可写的解压目录运行时，会改用 `<exe 所在目录>/userdata`。

桌面运行时支持：

- 选择本地目录创建或打开项目。
- 在内容浏览器中通过系统文件管理器定位资源。
- 使用本地文件系统作为项目 VFS。
- 连接本地系统插件目录，便于插件开发和调试。

这使桌面编辑器更适合和现有源码仓库、素材目录、构建脚本以及版本控制流程配合使用。

## MCP 服务

桌面编辑器内置 MCP 服务。应用启动后，Electron 主进程会管理 MCP worker，并通过本地 HTTP 服务暴露给支持 MCP 的外部客户端。

默认 MCP 地址：

```text
http://127.0.0.1:47231/mcp?token=<token>
```

MCP 服务只绑定到 `127.0.0.1`，并且要求一个**访问令牌**：每次安装会生成一个令牌，请求必须带上 `?token=<token>` 查询参数，或 `Authorization: Bearer <token>` 请求头，否则会被拒绝。

在编辑器菜单 `Help > Editor Settings...`（仅桌面版）的 MCP Service 区域可以启用或关闭服务、修改端口、查看运行状态，并用 **Copy MCP URL** 复制带令牌的完整地址。**配置外部客户端时请直接粘贴这个地址**，下面示例中的 `<token>` 需要替换成实际令牌。启用状态、端口和令牌保存在 Electron 用户数据目录中。

自动化场景（无界面运行、CI 中的 Agent）可以设置环境变量 `ZEPHYR_EDITOR_MCP_TOKEN` 固定令牌。

`tools/list` 只公布七个工具：`editor_wait_ready`、`editor_status`、`editor_screenshot` 和四个工具搜索工具。其余编辑器工具按工具集分组，通过工具搜索工具使用：

- `list_toolsets`：列出所有工具集、各自的用途和所含工具名。
- `search_tools`：按英文关键词搜索工具。
- `describe_toolset`：返回一个工具集（或 `tool_names` 指定的工具）的说明、输入 schema 和输出 schema。输出 schema 列出工具结构化结果中的字段；以文本作答的工具（如指南与技能的读取工具）没有输出 schema。
- `call_tool`：按名字调用工具，例如 `{ "tool_name": "node_create", "arguments": { ... } }`。

公布的工具列表固定不变，新版本编辑器增加或修改的工具无需重连客户端即可找到。`tools/call` 仍可直接按名字调用任何工具。改过名的工具仍认旧名，例如 `shape_create_node`（现为 `mesh_create_shape`）、`asset_create_material` 与 `asset_clone_material`（现为 `material_create` 与 `material_clone`），以及 `editor_create_scene`、`editor_open_scene`、`editor_save_scene`（现为 `scene_create`、`scene_open`、`scene_save`）。如需在 `tools/list` 中公布全部工具，可用环境变量 `EDITOR_MCP_TOOL_SEARCH=0` 启动编辑器。

编辑器插件可以添加自己的工具集和技能，插件启用期间 Agent 能像使用编辑器自带的一样列出、搜索和运行它们，见[编辑器插件](zh-cn/editor/plugins.md)。

推荐的外部 Agent 连接顺序：

1. `initialize`
2. `tools/list`
3. 调用 `editor_wait_ready`
4. 调用 `editor_status`
5. 用 `search_tools` 或 `list_toolsets` 查找工具，用 `describe_toolset` 读取输入 schema，再用 `call_tool` 调用

直接访问编辑器内部的 `editor_call` 和 `editor_eval` 默认被禁用（无论经 `tools/call` 还是 `call_tool`），只有用环境变量 `EDITOR_MCP_ENABLE_UNSAFE_TOOLS=1` 启动编辑器时才可调用。

如果客户端在编辑器窗口尚未连接 MCP bridge 时就调用编辑器工具，早期调用可能失败。因此自动化客户端应先等待 `editor_wait_ready`。

### 指南、技能与场景概览

通过 MCP 连接的 Agent 既没有引擎源码也看不到项目文件，编辑器为此自带了它需要的资料：

- **指南**：`docs_list_guides`、`docs_search_guides` 和 `docs_read_guide` 搜索和阅读随编辑器打包的本站英文指南，涵盖编辑器和引擎。`docs_search_types` 等声明工具则查询 API 本身。
- **技能**：针对某类任务的 Markdown 说明，Agent 在开始任务前阅读。`skills_list` 列出技能，`skills_get` 读取全文。编辑器自带的技能涵盖运行时脚本的编写与运行测试、场景搭建、光照与画面效果、户外场景、物理、模型与动画。`skills_save` 为项目添加技能，例如项目的约定或该用的资产，保存在项目的 `/skills` 目录中，不会打包进游戏；与自带技能同名的项目技能在该项目中取代自带技能。Agent 被要求只在用户要求时才保存技能。每个技能同时也是一个 MCP prompt，Claude Code 等客户端会把它作为斜杠命令提供：以该技能的说明开启对话，给出任务时一并带上任务。
- **场景概览**：`scene_outline` 一次返回整棵节点树，每个节点一行，包括类型、局部变换、世界包围盒、材质和挂载的脚本；`node_find` 按名称、类型、脚本或材质查找节点。大场景按深度和节点数截断，也可以只列出某棵子树。
- **属性列表**：`node_`、`scene_` 和 `material_get_property_list` 可以按分组、名称或关键词只返回长列表的一部分，`compact` 去掉说明文字；每次结果都会列出所有属性分组。每个属性都带有当前值；当前不起作用的属性（例如不投射阴影的灯光的阴影设置）则标为 inactive。
- **资产**：`asset_search` 按路径中的词、类型（贴图、预制体、材质、待导入的模型等）以及引用关系查找项目资产，例如找出用到某张贴图的场景和预制体。`asset_info` 描述单个资产：贴图的尺寸和格式，网格的顶点数、三角形数和 LOD，预制体的节点数、三角形数、尺寸和动画，以及场景、预制体或材质引用的资产，缺失的会标出来。`texture_generate` 用脚本逐像素计算并写出 PNG，例如噪声遮罩、图案和无缝细节贴图，或由高度场生成法线贴图，并返回预览图。
- **移动与删除资产**：`asset_move` 一次移动或重命名多个资产，要么全部成功，要么都不动；旧路径继续有效，直到 `asset_sync_references` 把当前路径写入各文件。`asset_copy` 复制资产，`asset_delete` 在资产仍被引用时拒绝删除并列出引用者，除非强制。`asset_check_links` 查找断链。参见[资产管理](zh-cn/editor/content-browser.md)。
- **场景渲染**：`scene_capture_view` 只渲染场景本身，不含面板、gizmo、网格和灯光、相机的辅助图形，可以用编辑器视角，也可以指定位置和目标点，一次可渲染多个视角，且不移动编辑器相机。`editor_screenshot` 仍然截取整个编辑器窗口。

### 撤销、批量调用与检查点

Agent 通过编辑器工具所做的修改，与手工修改进入同一个撤销历史，**Edit > Undo** 同样可以撤销：

- `editor_undo` 和 `editor_redo` 在这个历史里后退和前进。默认遇到用户在编辑器里做的步骤就停下，Agent 只回退自己的修改；`editor_history` 列出各步骤及其来源。
- `batch` 按顺序执行多个工具调用，合成一个撤销步。某个调用失败时，之前的调用会被撤销，批量调用要么全部生效，要么让场景保持原样。
- `editor_run_script` 运行一段 JavaScript，在其中用 `tools.call` 调用编辑器工具，可以写循环和条件、用前一步的结果算下一步的参数，不必每次调用都往返一趟，比如沿一条线等距摆放一排灯。整段脚本是一个撤销步，出错或超时就撤销它做过的全部修改。脚本在独立的 worker 里运行，只能调用工具，碰不到引擎对象，死循环也会在时限到时被终止，不会卡住编辑器。
- `node_duplicate` 按偏移把节点复制若干份，合成一个撤销步。`editor_select` 在层级面板中选中节点，`editor_focus` 让编辑器相机飞到这些节点，方便你看到 Agent 正在处理哪些对象。
- 文件写入（脚本、材质、导入、保存场景）不进撤销历史，由 `scene_checkpoint` 兜底：建立检查点后，每个项目文件第一次被修改前都会保存一份原内容；`scene_restore` 把场景和项目文件一起恢复到检查点时的状态（包括手工做的修改），并作废比它更晚的检查点。

### 通过 MCP 运行游戏

`play` 工具集以 [Live Preview](./preview.md) 的方式运行场景，运行在一个由 Agent 控制的 play 窗口中，让 Agent 能检查脚本实际的运行效果：

- `play_start` 在 play 窗口中打开场景，默认打开当前场景；当前场景有未保存的改动时先保存。默认的 `step` 模式下画面不会自己推进，只有 `play_step` 按固定时钟推进帧，因此每次运行结果可复现。`realtime` 模式自行运行，供人观看。打开窗口前，编辑器会等视口把刚打开或刚改动的场景的着色器编译完，最多等 `settle_timeout_ms`（默认 30 秒）；等待情况写在结果的 `settle` 中。
- `play_step` 推进若干帧或若干秒，可以返回最后一帧的截图。`dt_ms` 可以让单次推进使用另一个帧率，用来检查脚本是否依赖帧率。
- `play_input` 向游戏的 canvas 发送键盘和指针事件，脚本通过 `getInput()` 读取。用 `key_down` 按下的键会在多次推进之间一直保持按下，直到 `key_up`。
- `play_walk_to` 让角色绕开障碍物走到指定的位置或节点旁，用来把玩家带到要测试的门、触发区或敌人那里，不必用按键一步步引导。场景里要有[导航网格](zh-cn/editor/navigation.md)。
- `play_query` 读取运行中节点的变换和属性，`play_logs` 读取游戏的控制台输出以及带堆栈的错误，`play_screenshot` 截取 canvas，`play_status` 返回会话状态。
- `play_stop` 关闭窗口。

`runtime-scripts` 技能会引导 Agent 按这种方式编写并检查脚本。

play 窗口使用为本次会话签发的令牌连接 MCP 服务，只能应答 play 请求：运行项目脚本的页面永远拿不到编辑器自己的令牌。无头模式下 play 窗口不显示。

### 模板、项目设置与构建

智能体无需用户打开任何对话框，就能从新建游戏一路做到构建：

- `project_create` 接受 `template` 参数：`third_person`、`first_person`、`showroom` 以 [Create Project 对话框](zh-cn/editor/getting-started.md#从模板开始)中的可玩模板创建项目，模板场景已打开并设为启动场景，可以直接 `play_start`；默认的 `empty` 创建空项目。
- `project_get_settings` 和 `project_set_settings` 读取和修改 **Project > Project Settings...** 中的设置：启动场景与启动脚本、页面标题、启动画面、渲染后端、渲染缩放以及默认构建选项。只修改给出的设置；只要有一项无效（例如启动场景不存在），就什么都不改。
- `project_build` 像 **Project > Build Project** 一样把项目构建到 `dist` 目录，打开的场景有未保存的修改时先保存。发布构建结果由用户自己完成。

构建完成后，`project_build` 会检查构建结果：在一个隐藏窗口里、用独立的浏览器会话加载它，直到启动场景画出第一帧，然后报告页面输出的错误和警告，以及它请求了却找不到的文件。引擎遇到加载不了的脚本或场景只会记录错误并继续运行，所以页面能启动不代表没问题；只有启动成功、且没有错误也没有缺失文件时，检查才算通过。检查只在桌面版编辑器中进行；检查期间编辑器会停止绘制视口，和打开预览窗口时一样。

### Codex 配置示例

```toml
[mcp_servers.zephyr-editor]
url = "http://127.0.0.1:47231/mcp?token=<token>"
```

等价命令：

```sh
codex mcp add zephyr-editor --url http://127.0.0.1:47231/mcp?token=<token>
```

### Claude Desktop 配置示例

```json
{
  "mcpServers": {
    "zephyr-editor": {
      "url": "http://127.0.0.1:47231/mcp?token=<token>"
    }
  }
}
```

如果在编辑器设置中修改了端口，外部 MCP 客户端配置也需要同步更新。连接被拒绝时，先确认地址里带了令牌。

## LLM Chat

桌面版底部面板包含 `Assistant` 标签页，用于和 LLM 进行项目上下文相关的对话。该功能只在桌面运行时可用，浏览器版本不会直接提供本地 LLM Chat 能力。

LLM 配置位于 `Help > Editor Settings...`：

| 设置 | 含义 |
| --- | --- |
| `Provider` | `OpenAI`、`Anthropic`，或 `Custom`（任意 OpenAI 兼容服务） |
| `Base URL` | LLM 服务入口。OpenAI-compatible 服务通常使用 `/v1` 根地址，或直接填写 `/chat/completions` 地址 |
| `Model` | 使用的模型名称。旁边的 `Fetch` 按钮可从服务端拉取可用模型列表 |
| `Temperature` | 回复随机性 |
| `Max Output Tokens` | 单次回复最大输出长度 |
| `Enable Tool Calling` | 允许模型调用编辑器工具 |
| `Require Tool Approval` | 工具调用前要求用户确认 |
| `Unlimited Tool Steps` / `Max Tool Steps` | 一次对话中模型最多可以连续调用多少次工具 |
| `API Key` | 保存当前 provider 的密钥；`Clear Stored API Key` 清除已保存的密钥 |

API Key 由 Electron 主进程保存，不写入项目文件。系统不支持密钥加密时，对话框会警告密钥将以明文保存。

同一对话框中的 `Default RHI` 选择编辑器启动时使用的渲染后端，下次启动生效。启用工具调用后，Assistant 可以围绕当前项目执行编辑器操作，例如查询项目、读取资源、创建节点、修改材质或运行受支持的生成任务。开启 `Require Tool Approval` 时，涉及工具调用的步骤会先出现在 Assistant 时间线中，等待用户批准或拒绝。

## 使用建议

- 普通浏览和文档体验优先使用 Web 版本。
- 真实项目开发、需要本地目录访问、插件开发或自动化控制时使用桌面版本。
- 连接外部 Agent 前先在桌面编辑器设置中确认 MCP 服务处于 Running 状态。
- 使用 LLM Chat 修改项目时建议开启工具审批，尤其是在批量创建、删除或覆盖资产前。
