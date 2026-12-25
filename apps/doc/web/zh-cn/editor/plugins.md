# 编辑器插件

## 概述

编辑器插件用于扩展 Zephyr3d Editor 本身。一个插件可以添加：

- 主菜单和右键菜单项
- 工具栏按钮
- 自定义编辑工具
- 自定义属性面板访问器
- 供通过 MCP 操作编辑器的 Agent 使用的工具与技能
- 插件设置与持久化状态

当前界面入口是 `Project -> Plugin Manager...`，用于管理安装的所有编辑器插件；这些插件保存在编辑器的全局数据库中，并在同一浏览器配置下对所有本地项目可见。

---

## 安装与管理

打开 `Project -> Plugin Manager...`，然后可以使用以下操作：

- `Install...`：从 `.zip` 插件包安装
- `Install Folder...`：从未打包的插件目录安装
- `Link...`：在桌面端将插件根目录直接链接到编辑器，供开发调试使用
- `New Template...`：在编辑器里生成一个起步模板插件

插件安装后，可以继续：

- 通过插件列表前的复选框启用或禁用
- 使用 `Browse Files...` 查看和编辑插件文件
- 使用 `Install Package...` 安装第三方 npm 依赖
- 使用 `Settings...` 配置插件暴露出的设置项
- 将插件从编辑器中移除

说明：

- `Install...` 和 `Install Folder...` 面向正式安装/发布使用
- `Link...` 仅用于桌面端开发模式，不适用于浏览器版编辑器
- `Link...` 链接的是插件根目录，不是 `src/`，也不是 `dist/`

### 内置插件

Plugin Manager 的 **Built-in** 一栏列出随编辑器提供的插件。它们始终启用，不能禁用或移除，有设置项的可以点 **Settings...** 配置。目前有 **Publish to Cloudflare R2**，在 **Project** 菜单中加入 **Upload to R2...**，可以上传项目的构建产物、项目目录或任意文件夹（仅桌面版），用法见[构建与部署](zh-cn/editor/build-deploy.md)。

---

## 插件目录结构

推荐使用带 `plugin.json` 清单文件的多文件插件包，清单位于插件根目录：

```text
my-editor-plugin/
  plugin.json
  index.ts
  icons/
    tool.svg
  utils/
    commands.ts
```

示例 `plugin.json`：

```json
{
  "id": "com.example.demo-plugin",
  "name": "Demo Plugin",
  "version": "0.1.0",
  "description": "Example editor plugin for Zephyr3d.",
  "entry": "index.ts"
}
```

清单字段说明：

- `id`：必填，且必须全局唯一
- `entry`：必填，表示插件入口模块的相对路径
- `name`、`version`、`description`：可选，但建议填写
- `dependencies`：可选，声明插件使用的第三方包

---

## 桌面端开发模式

桌面端开发模式支持让编辑器直接读取插件源码，而不是先构建 `dist` 再安装。

推荐目录结构如下：

```text
my-editor-plugin/
  plugin.dev.json
  plugin.json
  src/
    index.ts
  libs/
    deps.lock.json
    deps/
  dist/
    index.js
    plugin.json
```

其中：

- `plugin.dev.json`：开发态清单，供桌面端 `Link...` 使用
- `plugin.json`：发布态清单，供正式安装包或 `dist` 产物使用
- `src/`：插件源码入口
- `libs/deps/`：编辑器为开发态插件缓存的第三方依赖
- `dist/`：构建后的发布产物

开发态示例 `plugin.dev.json`：

```json
{
  "id": "com.example.demo-plugin",
  "name": "Demo Plugin",
  "version": "0.1.0",
  "description": "Example editor plugin for Zephyr3d.",
  "entry": "src/index.ts",
  "dependencies": {
    "nanoid": "^5.0.0"
  }
}
```

开发流程：

1. 启动桌面版编辑器开发环境
2. 打开 `Project -> Plugin Manager...`
3. 点击 `Link...`
4. 选择插件根目录
5. 修改源码后，手动点击 `Refresh`

开发态特点：

- 编辑器直接加载 `src` 下源码，不需要先执行 `npm install`
- 如果 `plugin.dev.json` 的 `dependencies` 声明了第三方包，编辑器会在首次需要时自动下载并缓存到 `libs/deps/`
- 后续刷新会优先复用本地 `libs/deps` 和 `libs/deps.lock.json`
- 开发态 `Refresh` 只会重新校验 `plugin.dev.json` 和入口依赖图，不会递归扫描整个插件目录

注意事项：

- 开发态第三方包必须声明在 `plugin.dev.json.dependencies` 中
- `Link...` 后插件源码变更不会自动热重载，需要手动点击 `Refresh`
- 如果首次下载依赖时离线，且本地又没有 `libs/deps` 缓存，则插件加载会失败

---

## 发布模式

发布时仍然建议使用传统的安装包/构建产物流程。

发布流程：

1. 安装插件构建依赖
2. 执行构建，生成 `dist/`
3. 确认 `dist/plugin.json` 与 `dist/index.js` 等产物完整
4. 使用 `Install...` 安装 `.zip` 包，或使用 `Install Folder...` 安装发布目录

发布态特点：

- 使用构建后的 JavaScript 产物，加载速度通常快于开发态源码模式
- 更适合分发给其他人或用于稳定版本交付
- `plugin.json` 应描述发布态入口，例如 `dist/index.js` 或发布目录内入口文件

---

## 最小插件示例

从 `@zephyr3d/editor/editor-plugin` 导入插件类型，并默认导出插件定义：

```ts
import type { EditorPluginDefinition } from '@zephyr3d/editor/editor-plugin';
import { SceneNode } from '@zephyr3d/scene';

const plugin: EditorPluginDefinition = {
  activate(ctx) {
    ctx.registerMenuItems({
      location: 'main',
      items: [
        {
          id: 'com.example.demo-plugin.menu',
          label: 'Demo Plugin',
          subMenus: [
            {
              id: 'com.example.demo-plugin.about',
              label: 'About...',
              action: async () => {
                await ctx.ui.message('Demo Plugin', 'The plugin is active.');
              }
            }
          ]
        }
      ]
    });

    ctx.registerMenuItems({
      location: 'scene-hierarchy',
      items: (menuCtx) => [
        {
          id: 'com.example.demo-plugin.add-empty-child',
          label: 'Add Empty Child',
          visible: () => menuCtx.target instanceof SceneNode,
          action: async () => {
            if (!(menuCtx.target instanceof SceneNode) || !menuCtx.scene) {
              return;
            }
            await menuCtx.scene.commands.addChildNode(menuCtx.target, SceneNode);
            menuCtx.scene.refreshProperties();
            menuCtx.scene.notifySceneChanged();
          }
        }
      ]
    });
  }
};

export default plugin;
```

---

## 插件 API

`EditorPluginContext` 是传给 `activate(ctx)` 的主入口对象。

常用能力包括：

- `ctx.project`：读写项目文件、创建目录、打开代码文件
- `ctx.system`：保存插件级的全局状态与设置
- `ctx.ui`：显示消息框、确认框，以及项目文件/目录选择器
- `ctx.registerMenuItems(...)`：注册菜单项
- `ctx.registerToolbarItem(...)`：注册工具栏按钮
- `ctx.registerEditTool(...)`：注册自定义场景编辑工具
- `ctx.registerPropertyAccessors(...)`：扩展属性面板
- `ctx.registerToolset(...)` 与 `ctx.registerSkill(...)`：经 MCP 给 Agent 提供工具和说明，见下文"面向 Agent 的工具"
- `ctx.on(...)`：监听编辑器事件，例如场景打开、选择变化、节点变化
- `ctx.log(...)`：输出插件日志

菜单贡献函数会收到 `EditorMenuContext`，其中包含：

- `scene`：场景相关菜单里可用
- `assets`：资源浏览器相关菜单里可用
- `target`：当前被点击的节点、文件或其他目标对象

如果你直接修改了场景数据，记得调用：

- `ctx.refreshProperties()`
- `ctx.notifySceneChanged()`

---

## 场景命令

涉及场景结构或可撤销编辑时，建议通过 `EditorSceneContext.commands` 操作。

内置命令辅助方法包括：

- `addChildNode()`
- `addShapeNode()`
- `instantiatePrefab()`
- `deleteNode()`
- `reparentNode()`
- `cloneNode()`
- `executeCommand()`
- `executeUserCallback()`

这个 API 会出现在带场景语义的上下文里，例如 `menuCtx.scene` 和 `editCtx.scene`。

示例：

```ts
await menuCtx.scene.commands.executeCommand(new MyCustomCommand(...));
```

如果只是一次临时的可撤销操作，也可以直接使用：

```ts
await menuCtx.scene.commands.executeUserCallback(
  async () => {
    target.visible = false;
  },
  async () => {
    target.visible = true;
  }
);
```

---

## 面向 Agent 的工具

Claude Code、Codex 这类 Agent 通过桌面版编辑器的 [MCP 服务](zh-cn/editor/desktop.md) 操作编辑器。插件可以用 `ctx.registerToolset(...)` 给它们提供自己的工具。插件启用期间，它的工具集与编辑器自带的工具集一样，出现在 `list_toolsets` 的列表里，能被 `search_tools` 搜到、用 `describe_toolset` 查看，其中的工具也同样经 `call_tool`、`batch` 和 `editor_run_script` 运行。

```ts
import type { EditorPluginDefinition } from '@zephyr3d/editor/editor-plugin';
import { Vector3 } from '@zephyr3d/base';
import type { Scene } from '@zephyr3d/scene';

const plugin: EditorPluginDefinition = {
  activate(ctx) {
    ctx.registerToolset({
      name: 'city',
      description: 'Lay out city blocks: rows of box buildings on a grid.',
      tools: [
        {
          name: 'city_add_block',
          description:
            'Add a block of rows x columns box buildings 12 m apart, starting at origin. Returns the ids of the buildings.',
          inputSchema: {
            type: 'object',
            required: ['rows', 'columns'],
            properties: {
              rows: { type: 'integer', minimum: 1, maximum: 10 },
              columns: { type: 'integer', minimum: 1, maximum: 10 },
              origin: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }
            },
            additionalProperties: false
          },
          outputSchema: {
            type: 'object',
            properties: { ids: { type: 'array', items: { type: 'string' } } }
          },
          async handler(args, toolCtx) {
            const scene = toolCtx.scene;
            if (!scene?.scene) {
              throw new Error('Open a scene first');
            }
            const [x, y, z] = args.origin ?? [0, 0, 0];
            const ids: string[] = [];
            for (let row = 0; row < args.rows; row++) {
              for (let column = 0; column < args.columns; column++) {
                const position = new Vector3(x + column * 12, y, z + row * 12);
                const box = await scene.commands.addShapeNode(scene.scene as Scene, 'box', position);
                ids.push(box.persistentId);
              }
            }
            return { ids };
          }
        }
      ]
    });
  }
};

export default plugin;
```

- **命名**：工具集名最多 32 个字符，由小写字母、数字和下划线组成，以字母开头；每个工具名都以"工具集名加下划线"开头，例如工具集 `city` 里的 `city_add_block`。与编辑器自带工具集同名、或含有与编辑器自带工具同名的工具的工具集不会被收录，编辑器控制台会说明原因。
- **描述**：Agent 只凭工具集和工具的描述来选用、调用工具，所以要写清工具做什么、需要什么、返回什么。
- **参数**：`inputSchema` 是一个对象的 JSON Schema。编辑器在运行 handler 之前按它检查参数，不符时把问题返回给 Agent，不进 handler；检查的关键字有 `type`、`enum`、`const`、`required`、`properties`、`additionalProperties`、`items`、`minItems`、`maxItems`、`minimum`、`maximum`、`minLength`、`maxLength`、`anyOf` 和 `oneOf`。不提供时，工具被描述为没有参数。
- **结果**：handler 返回一个可存为 JSON 的值，Agent 原样收到；不是对象的值以 `{ result }` 的形式送达。`outputSchema` 同样是一个对象的 Schema，告诉 Agent 结果里有什么。要表示失败，抛出错误或返回带 `err` 的对象，Agent 会收到这条信息。
- **撤销**：handler 经编辑器命令（`toolCtx.scene.commands`，包括 `executeCommand` 和 `executeUserCallback`）所做的修改合成撤销历史中的一步，标记为 Agent 所做，`editor_undo` 或 **Edit > Undo** 会整体撤回这次调用；handler 失败时这些修改会被撤销。在 `batch` 或 `editor_run_script` 中调用时，它们并入批处理或脚本的那一步。直接改场景对象的修改不在撤销历史里，改完要调用 `toolCtx.scene.notifySceneChanged()`，场景才会被保存。
- **只读工具**：不做任何修改的工具设 `readOnly: true`，内置助手运行它们时不再请求批准。
- **图片**：设 `image: true`，返回的对象在 `dataUrl` 里放一个 data URL（例如 `canvas.toDataURL()` 的结果）。Agent 会看到这张图，其余字段连同 `mime_type` 作为结果；在批处理或脚本中只保留这些字段。
- **时限**：一次调用最长运行 `timeoutMs`，默认 60 秒，最多 600 秒。
- `toolCtx.scene` 是当前打开的场景及其命令，没有打开场景时为 `null`。

`ctx.registerSkill(...)` 用来添加技能：Agent 在做某类任务前阅读的 Markdown 说明，例如何时用插件的工具、按什么顺序用。

```ts
ctx.registerSkill({
  name: 'city-layout',
  description: 'Laying out a city with the city tools',
  instructions: 'Block out the streets first, then fill each block with city_add_block...'
});
```

技能与编辑器自带的技能一样，出现在 `skills_list` 里，用 `skills_get` 读取，并作为 MCP prompt 提供。技能名由 1-64 个小写字母、数字和连字符组成。与自带技能同名的插件技能会取代自带技能，项目 `/skills` 目录里保存的同名技能又会取代这两者。

插件被禁用或移除时，它的工具集和技能随之消失。默认开启工具搜索时，Agent 能立即找到新注册的工具集；以 `EDITOR_MCP_TOOL_SEARCH=0` 启动编辑器时，`tools/list` 会包含插件工具，但已经列过工具的客户端要重新连接后才能看到新的工具。

---

## 设置与状态

插件可以在定义对象上声明设置结构：

```ts
const plugin: EditorPluginDefinition = {
  settings: {
    endpoint: {
      type: 'string',
      label: 'API Endpoint',
      description: 'Base URL used by the plugin.'
    },
    autoSync: {
      type: 'boolean',
      label: 'Auto Sync',
      default: true
    },
    apiKey: {
      type: 'string',
      label: 'API Key',
      secret: true
    }
  },
  activate(ctx) {
    // ...
  }
};
```

运行时可用：

- `ctx.system.getSettings()` / `ctx.system.saveSettings()`：保存插件级全局设置
- `ctx.system.getState()` / `ctx.system.saveState()`：保存插件级全局状态
- `ctx.project.getSettings()` / `ctx.project.saveSettings()`：保存项目级数据

跨项目共享的配置适合放在 `ctx.system`，只属于当前项目的数据适合放在 `ctx.project`。

密钥、令牌这类字符串设置加上 `secret: true`。桌面版中，这些设置由系统加密保存，与 LLM 的 API 密钥一样，不以明文写入插件的设置文件；浏览器版没有单独的加密存储，仍保存在设置文件中。`ctx.system.getSettings()` 返回的是解密后的值，插件按普通设置读取即可。

---

## 第三方包

如果插件需要 npm 包：

1. 打开 `Project -> Plugin Manager...`
2. 选中目标插件
3. 点击 `Install Package...`
4. 输入包名或版本声明，例如 `nanoid` 或 `nanoid@5`

安装完成后即可直接导入：

```ts
import { nanoid } from 'nanoid';
```

已安装包的版本会同步记录到 `plugin.json` 的 `dependencies` 字段中。

对于桌面端开发态插件：

- 优先在 `plugin.dev.json` 中声明 `dependencies`
- 点击 `Refresh` 时，编辑器会自动同步缺失依赖到 `libs/deps/`
- 一般不需要先手动执行 `npm install`

