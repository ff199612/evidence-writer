# Word 插件（写作主场）

在 Windows 桌面 Word 里直接划词核验、改写、人机双写，并在任务窗格实时显示证据卡片。
证据链、回验、缓存和模型调用全部由本机 Evidence Writer 服务完成；网页端退居项目管理后台。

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

若 5173 被占用，用 `WEB_PORT=5180 npm run web` 启动，并把 `word-addin/manifest.xml`
里所有 `5173` 替换为实际端口（SourceLocation、3 个图标 URL、TaskPaneUrl，共 5 处）。

在 Word 中：插入 → 我的加载项 → 上传我的加载项 → 选择 `word-addin/manifest.xml`。
加载成功后功能区出现「Evidence Writer」选项卡，点「证据核验」打开任务窗格。

> 公司环境禁用「上传我的加载项」时，可由 IT 将 `word-addin/` 放到受信任网络共享目录后部署 manifest。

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
  src/App.tsx         任务窗格 UI：选区操作条、六种动作、实时卡片
  src/api.ts          调用 Evidence Writer HTTP API
  src/word.ts         Office.js 选区/前后文/回填/高亮/批注/书签
  src/types.ts        API 返回类型
  src/styles.css      样式
  public/icon*.png    功能区图标
```

构建产物输出到 `word-addin-dist/`，由主 Express 服务挂载在 `/word-addin/`，已加入 `.gitignore`。
