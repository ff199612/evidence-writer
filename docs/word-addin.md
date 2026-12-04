# Word 插件（MVP）

在 Windows 桌面 Word 里直接核验选中句、查看证据卡片，并把判定结果写成高亮和批注。插件是薄客户端，证据链、回验、缓存和模型调用全部由本机 Evidence Writer 服务完成。

## 功能范围（MVP）

- 在 Word 中读取当前选中文字，调用 `POST /api/verify` 核验。
- 任务窗格展示判定、理由、置信度、证据卡片（来源、页码/行号、引文、是否精确）。
- 「高亮并写入批注」：支持→绿、冲突→红、需限定/证据不足→黄，批注内包含判定、理由和逐条证据出处。
- 证据卡片有修改建议时，可「一键采纳」替换 Word 选中文字，并把卡片状态写回服务。
- 「清除标记」删除本插件写入的书签、高亮和以 `[Evidence Writer]` 开头的批注。
- 连接设置可修改服务地址并做健康检查；地址保存在浏览器 localStorage。

暂不包含全文核验、Ask/润色/续写、维度开关、三视图同步；这些可以按同一模式继续叠加。

## 安装与启动

### 1. 构建

```bash
npm install
npm --prefix word-addin install
npm run build
npm run build:web
npm run build:addin
```

### 2. 启动 Evidence Writer 服务

```bash
npm run web
```

默认地址 `http://127.0.0.1:5173`。插件页面由同一服务托管在 `/word-addin/taskpane.html`，因此 API 调用是同源的，不需要额外 CORS 配置。

如果 5173 被占用，用 `WEB_PORT=5180 npm run web` 启动，然后把 `word-addin/manifest.xml` 里所有 `5173` 替换为实际端口（共 5 处：`SourceLocation`、3 个图标 URL、`TaskPaneUrl`），并重新加载插件。

### 3. 在 Word 中加载插件

1. 打开桌面版 Word，进入「插入」→「我的加载项」下拉。
2. 选择「上传我的加载项」。
3. 选择本项目的 `word-addin/manifest.xml`。
4. 加载成功后，功能区出现「Evidence Writer」选项卡，点击「证据核验」打开任务窗格。

> 公司环境若禁用「上传我的加载项」，可由 IT 将 `word-addin/` 放到受信任的网络共享目录后部署 manifest。

### 4. 使用

1. 在 Word 文档中打开任务窗格，确认右上角连接指示点变绿。
2. 选中一句话，插件会自动刷新「选中文字」。
3. 点击「核验选中句」；需要在 Evidence Writer 中配置过模型，且证据库里有相关材料。
4. 查看证据卡片，必要时点「一键采纳」替换正文。
5. 点「高亮并写入批注」把结论落到文档；点「清除标记」撤销本插件写入的标记。

## 前提与限制

- 必须先启动 `npm run web`，且证据已导入 Evidence Writer（本地库、SAG Wiki 或 MCP 源）。
- 核验类功能需要配置云端或本地模型；未配置时插件会显示服务返回的错误提示。
- 插件从 Microsoft CDN 加载 Office.js（`appsforoffice.microsoft.com`）。内网机器需允许该域名，或把 `office.js` 下载到本地并修改 `word-addin/taskpane.html` 的脚本地址。
- 书签与批注 API 需要较新的 Word（Microsoft 365 / Word 2016+）。老版本可能只能高亮，不能创建批注。
- 一键采纳会替换当前选区：采纳前请确认 Word 中的选区没有变化，否则插件会拒绝替换并提示重新核验。
- 当前 manifest 面向 `Document`（Word 桌面版）；WPS 不支持 Office.js，需另做 WPS 加载项方案。

## 文件结构

```
word-addin/
  manifest.xml        Office 加载项清单（含功能区按钮）
  taskpane.html       任务窗格入口
  src/App.tsx         任务窗格 UI 与交互
  src/api.ts          调用 Evidence Writer HTTP API
  src/word.ts         Office.js 选区、替换、高亮、批注、书签
  src/types.ts        API 返回类型
  src/styles.css      样式
  public/icon*.png    功能区图标
```

构建产物输出到 `word-addin-dist/`，由主 Express 服务挂载在 `/word-addin/`，已加入 `.gitignore`。
