# Word 插件（写作主场）

在 Windows 桌面 Word 里直接划词核验、改写、人机双写，并在任务窗格实时显示证据卡片。
证据链、回验、缓存和模型调用全部由本机 Evidence Writer 服务完成；网页端退居项目管理后台。

## 双宿主架构：浏览器沙箱优先，Word 平移

同一份任务窗格代码跑在两种宿主上，靠 `word.ts` 里的 `HostKind` 分流：

| 宿主 | 进入方式 | 文档来源 | 用途 |
| --- | --- | --- | --- |
| `word` | Word 内「Evidence Writer → 证据核验」 | Office.js / Word 文档对象 | 生产环境 |
| `plain` | 浏览器打开 `taskpane.html?shell=plain` | 页面内 `contenteditable` 沙箱文档 | 开发验证、功能演示 |
| `none` | 其他入口 | 无 | 给出明确提示，不白屏 |

设计意图：**先在浏览器里把交互与回写链路跑通，再原样迁到 Word**。
因为两态共用同一套面板组件、同一套 API 调用、同一套标记逻辑，
浏览器里验证通过的行为在 Word 里就是同一份代码，不存在「网页能跑、插件不能跑」的漂移。

沙箱模式额外提供两个演练按钮（仅在 `plain` 下出现）：
「演练：高亮+批注」不调用模型，直接验证 `markSelection` 的回写链路；
「清除标记」验证 `clearMarks`。这样在模型未配置时也能证明写回是通的。

## 当前文档 ↔ 项目库

任务窗格顶部有「当前文档 · 项目」面板，把正在编辑的 Word 文件与网页端的项目绑定：

| 状态 | 含义 |
| --- | --- |
| 未关联 | 打开 Word 只做查找，不创建项目（避免开一次 Word 就多一个空项目） |
| 已关联 | 点了「纳入项目库」后，文档路径写入项目，重开仍对应同一个项目 |

绑定后到网页端「项目」页上传材料，核验时「项目库」一档就只来自该项目。
「解除关联」只断开路径，项目与材料仍留在网页端。

接口：`POST /api/projects/resolve`（`create:false` 纯查找）、`POST /api/projects/detach`。
详见 [word-project-binding.md](./word-project-binding.md)。

## 功能范围

- **常驻选区操作条**：在 Word 中选中文字，任务窗格顶部的六个动作自动激活：
  核验 / 改写 / 续写 / 问AI / 人机双写 / 生成段落。
- **实时证据卡片**：选区变化后约 0.4 秒触发本地检索（不调用模型），立即列出候选片段；
  点「核验」才调用 `/api/verify` 给出判定、理由与可回验证据卡片。
- **人机双写**：输入自然语言指令（如「压缩成一句」「改成公文语体」），四种写入模式——
  替换选中区 / 插到选中前 / 插到选中后 / 追加文末。只有「替换」改动选中区域。
  提交时重新读取选区前后文；替换前核对选区未变化，避免覆盖作者刚改的文字。
- **改写 / 续写 / 生成段落**：分别调用 `/api/polish`、`/api/continue`、`/api/draft`，
  结果先展示在可编辑文本框，确认后再回填 Word。
- **问AI**：带选中内容与证据上下文的连续对话，回答附带可回验证据。
- **证据卡片**：显示卡片自身立场、客观证据强度、真实文件名出处、行号/页码；
  支持「一键采纳」修改建议，并把状态写回服务。
- **高亮与批注**：判定支持→绿、冲突→红、需限定/存疑→黄；批注含判定、理由与逐条出处。
  「清除标记」只删除本插件写入的书签、高亮与以 `[Evidence Writer]` 开头的批注。
- **来源开关与联网兜底**：参与检索的维度（项目/通用/MCP/SAG/联网）可在窗格内切换；
  联网为最低优先级，需显式开启，结果标注需人工复核。
- **内置 Office.js**：不再依赖微软 CDN，内网可用。

## 安装与启动

```bash
npm install
npm --prefix word-addin install
npm run build
npm run build:web
npm run build:addin
```

启动服务：`npm run web`（默认 `http://127.0.0.1:5173`）。插件页面由同一服务托管在
`/word-addin/taskpane.html`，API 同源，无需 CORS。

**插件可脱离网页端独立运行。** 只需本机服务进程 + `word-addin-dist/` 构建产物，
不必构建 `web-dist/`；此时访问 `/` 会自动跳转到任务窗格。只做插件调试时：

```bash
npm run build && npm run build:addin && npm run web
```

模型只需配一次（写入运行时配置，无需重启）：`PUT /api/model`
传 `{baseUrl, apiKey, model}` 即可，之后 `/api/verify` 立即可用。

**先验沙箱，再验 Word**（推荐顺序）：

1. 浏览器打开 `http://127.0.0.1:5173/word-addin/taskpane.html?shell=plain`
   —— 左侧出现沙箱文档，右上是任务窗格本体。
2. 划选一句 → 确认右侧「选中文字」同步、证据卡片自动出现。
3. 点「演练：高亮+批注」→ 确认左侧文字变色、提示出现；再点「清除标记」→ 确认复原。
4. 以上三步在浏览器里全绿，说明面板渲染、API 连通、回写逻辑都没问题，
   剩下的差异只可能在 Office.js 宿主侧，排查范围立刻收窄。

若 5173 被占用，用 `WEB_PORT=5180 npm run web` 启动，并把 `word-addin/manifest.xml`
里所有 `5173` 替换为实际端口（SourceLocation、3 个图标 URL、TaskPaneUrl，共 5 处）。

> 你的 Word 版本（16.0 / Build 20625）不一定显示 `文件 → 获取加载项`。
> 最稳的办法是用标题栏搜索框；三个入口打开的是同一个「Office 加载项」对话框。

**入口 A（最稳）**：点标题栏中间的 `搜索` 框（或按 `Alt+Q`），输入 `加载项`，
在结果里选 `获取加载项` 或 `管理加载项` → 切到 `共享文件夹` → 选 `Evidence Writer` → `添加`。
如果进到的是 `我的加载项`，先点 `刷新`。

**入口 B**：`开始` → 功能区最右侧 `加载项` → `更多加载项`。
「加载项」按钮在「开始」页，不在「插入」页。

**入口 C**：`文件` → `获取加载项`（仅部分版本显示，没有就跳过）。

打开后功能区出现「Evidence Writer」选项卡，点「证据核验」打开任务窗格。

**本机旁加载状态**：已通过受信任共享目录 `\\127.0.0.1\EvidenceAddin` 部署，
注册表键 `HKCU:\Software\Microsoft\Office\16.0\Wef\TrustedCatalogs\{7b4e9c21-3f5a-4d8e-b6c1-2a9e5f0d7c33}`
（`Url=\\127.0.0.1\EvidenceAddin`，`Flags=1`）。
若改完注册表或 manifest，必须**完全退出所有 Office 程序再重新打开 Word**，否则自定义选项卡不会出现。

> **改 manifest 地址必须同时升 `<Version>`。** Office 按「ID + Version」缓存清单，
> 地址变了但版本号没变，Word 会继续用缓存里旧地址，表现为「加载项错误：请确保你具有网络连接」。
> 当前版本：`1.0.0.7`。

> 公司环境禁用「上传我的加载项」时，可由 IT 将 manifest 放到受信任网络共享目录；
> 用户在 `我的加载项` → `共享文件夹` 分组中点 `添加`。

## 使用流程

1. 在 Word 中打开任务窗格，确认右上角连接点变绿；如未配置模型，设置里会提示。
2. 选中一句话：候选证据立即出现在卡片区（纯本地检索）。
3. 点「核验」获取完整判定与理由；可「高亮并写入批注」把结论落到文档。
4. 需要改写时点「改写 / 人机双写 / 续写 / 生成段落」，在文本框里确认结果后回填。
5. 问AI 可连续追问，回答同样带可回验证据。

## 与网页端的分工

- **Word 插件**＝写作主场，所有核查与改写交互都在这里。
- **网页端**＝管理后台，默认进入项目库；负责项目、证据库、导入、MCP 源、
  语义检索、联网与核查顺序等索引设置。写作台保留为「备用写作台」，Word 不可用时兜底。

## 前提与限制

- 必须先启动 `npm run web`，且证据已导入 Evidence Writer（本地库、SAG Wiki 或 MCP 源）。
- 核验与生成类功能需要配置云端或本地模型；未配置时插件显示服务返回的错误。
- 书签与批注 API 需要较新的 Word（Microsoft 365 / Word 2016+）；老版本可能只能高亮。
- 「替换选中区」会核对选区未变化；采纳前请确认 Word 中的选区没有变化。
- manifest 面向 `Document`（Word 桌面版）；WPS 不支持 Office.js，需另做 WPS 加载项方案。
- 内置 Office.js 是完整运行时，仅其 MSAL 认证子脚本仍从 `alcdn.msauth.net` 加载；
  插件不使用身份 API，该脚本失败不影响核验与改写。manifest 已登记该域名。

## 文件结构

```
word-addin/
  manifest.xml        Office 加载项清单（功能区按钮）
  taskpane.html       任务窗格入口（本地 /office.js）
  public/office.js    内置 Office.js 运行时
  public/microsoftajax.js            Office.js 依赖
  public/word-win32-16.01.js         Office.js 宿主定义
  public/zh-cn/office_strings.js     简体中文语言包
  public/en-us/office_strings.js     英文语言包
  src/App.tsx         任务窗格 UI：选区操作条、六种动作、实时卡片
  src/api.ts          调用 Evidence Writer HTTP API
  src/word.ts         宿主抽象：word / plain 两态共用的选区、回填、高亮、批注、书签
  src/types.ts        API 返回类型
  src/styles.css      样式
  public/icon*.png    功能区图标
```

> office.js 是「加载器」，运行时会再拉取 microsoftajax.js、宿主定义与语言包。
> 这 4 个文件必须与 office.js 放在同一站点下（`public/`），缺任何一个都会导致
> 「Neither the locale ... are supported」或「MicrosoftAjax.js is not loaded」，
> 表现为任务窗格空白或只显示图标。

构建产物输出到 `word-addin-dist/`，由主 Express 服务挂载在 `/word-addin/`，已加入 `.gitignore`。

注意 `vite.config.ts` 里剥掉 `type="module"` 时必须保留 `defer`，否则打包脚本会在
`<div id="root">` 解析前执行，触发 React error #299（Target container is not a
DOM element），任务窗格同样只显示图标。
