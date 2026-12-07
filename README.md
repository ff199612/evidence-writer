# evidence-writer

Evidence-grounded academic writing MCP server. Local-first, pluggable sources, pluggable models.

仿 Flowing 的开源替代：证据锚定写作，但数据全在本地，模型与知识源都可替换。

## 当前状态（P5-8 编辑增强 / 修订 / 图片 OCR + P5-7 富文本 + P5-6 联网核查 + P6 Word 插件 MVP）

- [x] stdio MCP Server（官方 SDK），**26 个工具**
- [x] SQLite + FTS5 全文索引，块级字符偏移与文件哈希（可验证出处）
- [x] SAG Wiki CLI 适配；SAG 命中可持久化并作为带行号的 Evidence Card 引用
- [x] PDF 导入（PyMuPDF）与章节切分，页码级出处
- [x] OpenAI-compatible 模型层 + 证据核验 / 带出处写作 + 无出处丢弃
- [x] Tiptap 写作台 + Evidence Cards UI（红绿黄、行号引用、PDF 精确高亮）
- [x] 全文逐段核验、判定冲突告警与人工裁定写回、引用失效标记
- [x] DOCX 保真导出（沿用原文件版式，只回填文字）+ 可配置 GB/T 9704 重建版式 + 浏览器打印式 PDF 导出
- [x] 前端按需加载：首屏 JS 45.53 KB（导入面板 7.42 KB、知识源面板 5.33 KB 独立 chunk）
- [x] tests（161 passed）+ build + MCP 协议 smoke + 双 Agent 联调 smoke + Web API 集成测试 + 全功能实测
- [x] P4-1: WorkBuddy / DeepSeek Harness 多 Agent 联调
- [x] P4-2: 对标 Flowing 的上下文工作流（召回 / Ask / 润色 / 补全 / 续写 / 参考文献 / 本地用量）
- [x] P4-3: `@` 文献 picker + 冲突裁定工作流（采纳/保留/忽略/撤销，写回证据集）
- [x] P5-0: 划词浮动菜单（问AI / 润色 / 续写 / 核验 / 召回），问AI 选段只作背景不可引用
- [x] P5-1: 段落 gutter 红黄绿核验标记（点击弹出"对照证据检查段落"对话框）+ 召回关键词正文高亮（可一键清除），纯前端、零新增模型调用
- [x] P5-2: 批量/文件夹导入（PDF / DOCX / MD / TXT）与后台进度；既有稿件转草稿继续写，自动剥离参考文献
- [x] P5-3: 分级比对索引——项目级参考库（绑定草稿）/ 通用知识库 / 外部 MCP 知识库（实时检索）/ SAG，一次检索分类展示
- [x] P5-4: 证据卡片简短修改建议（模型建议 + 规则兜底）与「一键采纳」，只替换对应正文、保留引文标记
- [x] P5-5: 核验结果持久化缓存（文本/证据/模型指纹命中，不再调用模型）+ 多库维度贯穿 recall / verify / cards
- [x] P5-6: 联网核查（最低优先级兜底，默认关闭），项目库 ＞ 通用库 ＞ 外部 MCP ＞ 联网；写作台与 Word 插件同步，见 [docs/web-verification.md](docs/web-verification.md)
- [x] P6: Word 桌面插件 MVP（任务窗格 + 核验选中句 + 证据卡片 + 高亮/批注回写 + 一键采纳），见 [docs/word-addin.md](docs/word-addin.md)
- [x] P5-7: 富文本编辑——表格插入与行列/表头操作、超链接插入/编辑/移除（Ctrl/Cmd+K）；DOCX 导出保留真实表格、超链接、加粗、列表与公式
- [x] P5-8: 编辑能力强化（撤销重做、字体/字号/颜色、对齐、上下标、查找替换、分割线、打印）+ Word 式修订（记录增删改、逐条/全部接受拒绝、署名）+ 本地图片 OCR 核查（框选图中文字→离线识别→走证据核查链），见 [docs/editor-enhancements.md](docs/editor-enhancements.md)
- [x] P7 证据可信治理：认知状态、核验包回放、只读证据库审计、本地脱敏、六步工作台
- [x] P8 人机双写：选区限定改写 / 文末续写 / AI 增删留痕 / `cowrite` 审计日志
- [x] 全功能实测：`npm run test:full`（26 个 MCP 工具 + 66 个 HTTP 路由 + 静态资源）
- [x] 依赖安全审计：`npm audit` 0 漏洞（vitest 5.1.2 / katex 0.18.2 / zod 4.6.7）
- [ ] P4-4: Tauri 桌面壳 + 本地替代治理（方案待确认）+ 多模型对比 + 增量重索引
- [ ] P5-9 起：三视图同步、Tectonic 实时 PDF（清单见 [docs/flowing-next-features.md](docs/flowing-next-features.md)）

## 快速开始

```bash
npm install
npm run build
npm run build:web
npm test
npm run test:full
npm run smoke
npm run smoke:agents
```

启动写作台（浏览器打开 http://127.0.0.1:5173）：

```bash
npm run web
```

在 Windows 桌面 Word 里使用证据卡片：先 `npm --prefix word-addin install && npm run build:addin`，启动 `npm run web` 后在 Word 的「我的加载项」中上传 `word-addin/manifest.xml`。完整步骤与限制见 [docs/word-addin.md](docs/word-addin.md)。

自检（含 SAG CLI 探测）：

```bash
npx tsx src/index.ts doctor
```

### 依赖安全（2026-12-04）

审计发现 5 个漏洞，已按可控版本全部修复，未使用 `npm audit fix --force`：

| 包 | 原版本 | 现版本 | 原级别 | 说明 |
|---|---|---|---|---|
| `vitest` | 3.2.7 | 5.1.2 | critical | 经 `@vitest/mocker` / `tinypool` 传递，仅测试期依赖 |
| `katex` | 0.16.47 | 0.18.2 | low | 选 0.18.2 而非 0.19.1，保持在 Tiptap peer 范围内 |
| `zod` | 3.25.x | 4.6.7 | high | 生产依赖；MCP `inputSchema` 改用 `z.toJSONSchema()` 生成 |

升级后 `npm audit` 为 0 漏洞，`build` / `build:web` / 92 tests / `smoke`（21 工具）/ `smoke:agents` / `doctor` 全部通过。完整公告链接与升级理由见 [docs/dependency-audit.md](docs/dependency-audit.md)。

## 接入 WorkBuddy / Claude Code / DeepSeek Harness

在 MCP 客户端配置中加入（路径按本机实际调整）：

```json
{
  "mcpServers": {
    "evidence-writer": {
      "command": "node",
      "args": ["/absolute/path/to/evidence-writer/dist/index.js", "serve"],
      "env": {
        "EVIDENCE_WRITER_DATA": "/absolute/path/to/evidence-writer-data",
        "SAG_CLI_PATH": "/absolute/path/to/sag"
      }
    }
  }
}
```

数据流：Agent → MCP tools → 本地 SQLite / SAG CLI → 带出处的证据片段；只有核验/写作类工具会调用配置的模型端点。
检索、导入、冲突检测、失效检查、导出完全离线；模型未配置时核验与写作工具返回明确提示，不会崩溃。

若要用云端模型，在同一 `env` 里追加 `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_MODEL`。内网处理内部材料时把这三个变量指向本地 Ollama / vLLM，即可保持全链路不出网。

### 双 Agent 联调（P4-1，已通过）

已在本机完成两端注册与真实调用回归：

| Agent | 配置文件 | 状态 |
|---|---|---|
| WorkBuddy | `~/.workbuddy/mcp.json` → `evidence-writer` | 11 工具可见，SAG 证据链通过 |
| DeepSeek Harness | `~/.sla/dsh/profiles/web/cordis.patch.yml` → `mcp-evidence-writer` | 工具注册为 `mcp__evidence_writer__*`，SAG 证据链通过 |

回归命令：

```bash
npm run smoke:agents
```

它会读取两端真实配置，分别通过 stdio MCP 连接，验证 `list_libraries` / `search_evidence` / `verify_claim` / `draft_with_evidence` / `verify_document`，并断言 SAG 卡片带 `sourceKind: "sag"`、行号和逐字引文。本次结果：两端均 11 工具可见，SAG `passageId=1000000001`，判定 `support`，卡片 1 条。

完整配置、插件版本、排障与备份路径见 [docs/agent-integration.md](docs/agent-integration.md)。WorkBuddy 需在自定义连接器入口信任/启用后重启会话；Harness 需重启 Host 加载 `cordis.patch.yml`。

## Web 写作台（P3）

三栏布局，视觉语言参考 Flowing：米白纸张底、深墨蓝正文、红/绿/黄证据状态、淡紫高亮与引用标记。

| 区域 | 内容 |
|---|---|
| 左栏 | 证据召回：FTS5 + SAG 混合检索、项目/通用/MCP/SAG 四级命中勾选；「管理证据库」跳转到独立管理页，本栏不再承担建库/导入/源配置 |
| 中栏 | Tiptap 编辑器：H1–H4、粗斜体、下划线、删除线、高亮、字体/字号/颜色、上标/下标、四种对齐、分割线、列表、引用块、KaTeX 公式；**表格（插入、增删行列、表头切换）与超链接（Ctrl/Cmd+K 插入/编辑/移除）**；**撤销重做、查找替换（Ctrl+F）、清除格式**；**Word 式修订**（开启后增删改留痕、逐条或全部接受/拒绝、署名）；**插入图片后点击图片框选区域，本地 OCR 识别文字并直接核查**；输入 `@` 弹出文献候选（↑↓/Enter/Esc）并插入 `[n]`；**选中文字弹出浮动菜单（问AI / 润色 / 续写 / 核验 / 召回 / 链接）**；修改自动保存 |
| 中栏底部 | 全文核验结果：红绿黄分布、问题段落清单，点击段落滚动定位 |
| 右栏 | Evidence Cards：红/绿/黄汇总与筛选、冲突告警横幅、失效引用横幅、复核状态（已采纳/已排除/已复核）、逐字引文、来源路径 + 页码/行号 + 字符偏移；点击弹出 PDF 精确高亮 |
| 顶栏 | 「项目库 / 证据库 / 写作台」三页切换、SAG / PDF 状态、Ask、用量、导出 PDF / DOCX（保真/重建）、证据清单单独导出、统一「设置」按钮（模型/联网/MCP/核查顺序/导出版式/系统） |

使用路径：导入 PDF → 检索关键词（或点「召回」从正文自动取词）→ 勾选片段 → 编辑器里核验、提问、润色、补全或续写。
点击文中紫色引用标记或卡片来源，用 PDF.js 自绘原文并按 PyMuPDF 块级 bbox 高亮对应文本；SAG 引用则显示来源文件与行号范围。

## Flowing 对标工作流（P4-2，已补齐）

Flowing 0.2.13 的完整主线是 Prepare / Write / Autocomplete / Recall / Verify / Ask / Polish / Continue / References。本项目已把其中可开源、内网可用的部分补齐：

| Flowing 功能 | 本项目入口 | 行为 |
|---|---|---|
| Recall | 编辑器「召回」 | 从正文提取中英文关键词，离线召回本地/SAG 片段，自动勾选候选 |
| Ask with context | 顶栏「Ask」/编辑器「提问」/划词「问AI」 | 带当前勾选证据多轮提问；划词时把选段作为背景上下文带入并自动召回，选段明确标注不可引用；无回验引用时降级为“证据不足” |
| Polish | 编辑器「证据润色」 | 给出润色预览，人工确认后才替换；无出处不替换 |
| Autocomplete | 编辑器「Tab 补全」 | 预览下一句，Tab 插入；当前为预览条 UI，未通过回验则不返回 |
| Continue writing | 编辑器「续写」/划词「续写」 | 生成带服务端引用标记的续写段落，自动落 Evidence Card；划词时把选段纳入前文，插入点仍在选段末尾 |
| References | 编辑器「引用」/ 输入 `@` | 解析 References / Bibliography / 参考文献，弹窗选文献并插入 `[n]`；支持键盘操作 |
| Verify 冲突裁定 | 右栏冲突横幅 → 裁定面板 | 采纳支持/矛盾/限定、保留双方、标记忽略；复核状态写回卡片，可撤销 |
| Verify 修改建议 | 右栏证据卡片「一键采纳」 | 核验时顺带产出一句简短改写建议（模型优先，缺失则规则兜底），一键替换正文对应论断，保留引文标记；可忽略/恢复 |
| AI 额度 | 顶栏「用量」 | 本地 token 账本、按工具/模型统计、本地月度上限 |

划词操作在正文中选中文字即出现浮动菜单：问AI / 润色 / 续写 / 核验 / 召回。选段只作为 Ask 的背景上下文（界面明确标注"仅作背景，不作引用"），回答仍必须挂可回验证据；润色先预览后替换；续写把选段纳入前文。

全文核验后，每个核验过的段落左侧出现红/黄/绿 gutter 标记（数字为该段可回验证据条数），点击弹出「对照证据检查段落」对话框，列出段落原文、判定、理由、置信度与逐条可点开的证据；点证据继续跳到 PDF/SAG 原文。修改正文后标记自动失效，需重新核验。上下文召回后，命中的关键词会在正文以紫色底纹＋下划线标出，工具栏「清除高亮」可随时移除；两者均为 ProseMirror decoration，不调用模型、不改变正文 HTML。

每张证据卡片附一句**简短修改建议**（≤180 字），复用核验时已发生的模型调用生成；模型未给出或给出无效建议时，用确定性规则按判定类型生成兜底建议，并明确标注「需复核」。点击「一键采纳」只替换正文中对应的论断文字，尾部 `[E…]` 引文标记原样保留；正文中该句已被改写或出现重复导致无法唯一定位时，会拒绝采纳并提示重新核验。采纳/忽略状态持久化在卡片上，可忽略后恢复。建议是供人审阅的草稿，**不是经过回验的事实**，采纳后应重新核验该段。

### 核验缓存与多库维度

- 写作台左栏「证据召回」顶部有 **项目库 / 通用库 / SAG** 三个维度开关（MCP 固定标注「仅参考」）。开关状态存本地，直接作用于检索、上下文召回、`verify_claim` / `verify_document` 与 Ask；MCP 结果永远不伪造本地偏移，也不进入可引用上下文。
- 证据卡片新增来源维度标签（项目库 / 通用库 / SAG），可一眼看出该条判定来自哪类知识库。
- 核验结果持久化到 `verification_cache`，缓存键包含**核验文本 + 证据片段指纹（文件哈希/偏移/内容哈希）+ 模型指纹 + 草稿 ID + 维度范围**。再次核验完全相同的段落时直接返回缓存：不调用模型、不消耗 token、不重复生成证据卡片；正文、证据、模型或维度任一变化即自动失效。命中会在提示中显示「缓存命中，未消耗 token」。
- 顶栏「用量」弹窗展示缓存条数与命中次数，可一键清空；对应 Web API：`GET /api/cache`、`DELETE /api/cache`。`verify_claim` / `verify_document` 与 `search_tiered` 均支持 `tiers` / `libraryIds` 入参。

### 独立「项目库」页

顶栏点「项目库」进入。一个**项目 = 一篇可用写作台编辑的文档 + 一个绑定的项目知识库**，两者一对一：

- **新建空白项目**：填项目名即创建草稿并自动生成同名项目知识库。
- **上传本地文档**：拖入 DOCX / PDF / MD / TXT，每个文件生成一个项目；勾选「同时把原文索引到对应项目知识库」后，原文会带页码/字符偏移进入该项目的专属库，可立即参与召回核验。
- **项目操作**：打开写作台、给该项目库添加参考资料、跳到证据库对应项目库、重命名、删除。重命名会同步知识库名称；删除会同时清理项目正文、证据卡片/裁定记录与绑定知识库的索引，操作前二次确认。
- **一一对应管理**：项目页展示每个项目的绑定库 ID、库名、参考文件数与片段数；从项目页可直达证据库的「项目知识库」标签，并自动选中该库。证据库里的项目库不再单独删除/重命名，避免出现无主库。

### 独立「证据库管理」页

顶栏点「证据库」（或写作台左栏「管理证据库」）进入独立页面，集中管理 **项目知识库 → 通用知识库 → MCP 知识库**，并展示 SAG 状态与本地索引规模；写作台只保留召回与勾选。切换页面时会先落盘草稿，返回时恢复最新正文，编辑状态不丢失。

- **总览**：项目库数、通用库数、MCP 源数、文件/片段总量、SAG 连通状态。
- **项目知识库**：与项目库页中的项目一一绑定，显示关联项目、文件数与片段数；支持设为当前库、导入文件、打开项目。重命名/删除请到项目库页操作。
- **通用知识库**：可新建、按库名/说明筛选、设为当前库、导入文件、重命名、删除；上传不针对具体项目的公共知识（制度、规范、通用方法），跨草稿共享。
- **MCP 知识库**：内嵌源管理界面，可添加 stdio 命令或 HTTP Streamable 知识源，配置工具名、测试配置、启停与删除。MCP 结果**不写入本地 FTS 索引**，无本地页码与字符偏移，界面明确标注"仅供比对、不可作为可回验引用"，不会自动勾选进证据上下文。
- 删除证据库会级联移除其文件索引与片段（旧证据卡片标记为失效），操作前有二次确认。
- 一次「检索」仍同时查四级，`search_tiered` 工具返回分组结果；中文查询在 FTS5 无命中时自动回退子串匹配。MCP 单次查询失败或超时不会阻断其他三级。
- **索引强化（对标 SAG2 / 文献检索 Skill）**：① FTS5 与中文子串兜底结果融合后按 BM25 相关度 + 查询词覆盖度重排，多词命中排在单词命中之前；② 关键词自动做中英/同义词扩展（`大语言模型 → LLM / large language model`、`检索增强 → RAG`）;③ 本地命中不足时触发**多跳召回**——从命中段落抽取桥接词（含一次性别名如 `刘协 → 汉献帝`）再搜一轮，最多两跳、无新线索即停。以上全部本地、确定、不联网、不调用模型；见 `docs/index-enhancements.md`。

顶栏「批量导入」打开导入面板，两种模式：

- **既有稿件 → 继续写**：拖入或选择多个文件/整个文件夹，也可粘贴服务端绝对路径（每行一个）。正文解析为草稿，自动剥离尾部「参考文献 / References」与编号条目；勾选「同时把参考文献导入证据库」可一并索引。导入结果逐项显示进度，点「打开继续写」直接切换编辑器，可继续召回与核验。
- **批量文献 → 证据库**：递归扫描目录并预览可导入文件，隐藏文件、Office `~$` 临时文件与不支持类型自动跳过；PDF 保留页码，DOCX/MD/TXT 建立 FTS5 索引与字符偏移。服务端异步任务 + 进度轮询，单文件失败不影响其他文件。

浏览器上传的副本保存在 `dataDir/imports/<时间戳>/`，便于重复导入；服务端路径可直接填绝对路径，无需上传。上传单文件上限 60 MB、单次总量 80 MB。解析全程本地完成，不调用模型；扫描版 PDF 需先 OCR 出文字层。对应 Web API：`/api/import/upload`、`/api/import/scan`、`/api/import/batch`、`/api/import/jobs/:id`。

项目库对应 Web API：`GET /api/projects`、`POST /api/projects`、`POST /api/projects/import`、`GET/PATCH/DELETE /api/projects/:id`。`POST /api/projects/import` 接收 `{ files: [{name, dataBase64}], indexSource }`，逐文件创建项目并可选把原文索引到绑定库。

付费会员的 Stripe 支付、设备绑定、邀请返 token 和分阶段折扣**刻意不实现**；本地版用 `usage_events` 账本和 `EVIDENCE_WRITER_MONTHLY_TOKEN_QUOTA` 替代其额度治理功能。完整功能矩阵、定价对照与不实现理由见 [docs/flowing-gap-analysis.md](docs/flowing-gap-analysis.md)；仍可补的实用功能（表格/链接、三视图同步、Tectonic 实时 PDF）按优先级见 [docs/flowing-next-features.md](docs/flowing-next-features.md)；身份/额度/模型边界/审计四层的本地替代治理提案见 [docs/local-governance-plan.md](docs/local-governance-plan.md)（**待确认，尚未实现**）。

## 工具说明

| 工具 | 用途 |
|---|---|
| `create_library` | 创建证据库 |
| `list_libraries` | 列出证据库与 SAG 连通状态 |
| `import_text` | 导入纯文本，按字符偏移切块建索引 |
| `import_pdf` | 导入 PDF，PyMuPDF 提取 + 章节标题识别，每块带 `page` |
| `search_evidence` | 本地 FTS5 和/或 SAG CLI 检索；本地结果带 `path` / `fileHash` / `offsetStart` / `page`，SAG 结果带稳定 `passageId` 与行号 |
| `search_tiered` | 分级召回：项目库 ＞ 通用库 ＞ 外部 MCP（实时）＞ 联网（实时、需显式开启），另有独立 SAG 维度；支持 `tiers` / `includeWeb` |
| `read_passage` | 按 passageId 读取原文及上下文（含页码） |
| `verify_claim` | 对论断给出 `support` / `contradict` / `qualify` / `unclear` 判定，每条判定必须挂可验证的 Evidence Card；`includeWeb: true` 打开联网兜底 |
| `draft_with_evidence` | 逐段生成草稿并强制挂引用；无出处的段落服务端直接丢弃，草稿与卡片落本地库 |
| `verify_document` | 全文逐段核验，返回红绿黄分布、问题段落清单与冲突分组 |
| `detect_conflicts` | 按归一化 claim 分组，检出同一论断的判定冲突并分级；返回 `decisions` 与 `resolvedCount` |
| `resolve_conflict` | 人工裁定冲突，写回 `accepted` / `superseded` / `reviewed` 卡片状态，附理由 |
| `reopen_conflict` | 撤销裁定，卡片恢复 `pending`，冲突重新出现 |
| `check_citations` | 检出来源文件被修改、删除或失踪的失效卡片 |
| `suggest_evidence` | 从当前正文提取关键词，离线召回本地/SAG 候选片段并给出命中原因 |
| `ask_with_context` | 带证据上下文问答；回答必须挂可回验引用，否则降级为证据不足；`selectionText` 承载划词背景（不可引用），未勾证据时据此自动召回 |
| `polish_with_evidence` | 证据支撑润色；返回可审阅结果，原文只在人工确认后替换 |
| `autocomplete` | 下一句补全预览；未通过证据回验时不返回内容 |
| `continue_writing` | 证据支撑续写；服务端生成 `[E1]` 等引用标记并落卡片 |
| `parse_references` | 解析参考文献段为结构化条目，支持编号、BibTeX 与作者-年份；可选 `query` 供 `@` picker 过滤 |
| `get_usage` | 读取本地 token 账本、按工具/模型统计与本地额度状态 |
| `audit_library` | 只读证据库体检：近似重复、同源自证、弱相关引文、失效/无来源卡片；不修改数据 |
| `export_verification_bundle` | 导出可回放核验包：内嵌原文片段与历史卡片；包内结论不被信任 |
| `import_verification_bundle` | 本地回放核验包：重建原文后逐条重新回验引文，不采信包内判定 |
| `cowrite` | 人机双写：只改写选区或在文末续写，记录审计日志并逐条回验引用 |
| `list_cowrite_log` | 只读双写审计轨迹：指令、改写文本、证据数与认知状态 |

## 联网核查（P5-6）

核查优先级默认是 **项目知识库 ＞ 通用知识库 ＞ 外部 MCP 知识库（实时检索）＞ 联网核查**，并可在设置中心的「核查顺序」里用上移/下移按钮自定义四级顺序（保存到数据目录 `retrieval.json`，无需重启）。只有上一级证据不足（少于 3 条）时才进入下一级；顺序只决定"先查谁"，不影响每条证据的可回验性。SAG Wiki 是独立的本地维度，不参与此顺序。联网核查无论排在哪一级都仍需显式开启并在该次核验勾选「联网」后才会出网。

- **默认关闭**：不勾选「联网」维度、或不传 `includeWeb: true`，检索词不会发往任何外部服务。涉密场景请保持关闭。
- **自动聚合模式（默认）**：无需选择搜索引擎。系统并行调用知乎全网搜索与百度，结果不足时自动补充 Bing、DuckDuckGo，按来源可信度、摘要质量与关键词覆盖度去重排序，只返回最靠谱的结果；单个引擎失败不影响整体。手动指定引擎仅作为高级调试选项，收在设置中心的「高级设置」里。可在设置中先「测试检索」验证。
- 知乎全网搜索走知乎开放平台 `GET /api/v1/content/global_search`（全网索引，非仅知乎站内），返回知乎专栏、门户、政府网站等来源，摘要更长、更适合中文核验。Key 优先读环境变量 `ZHIHU_ACCESS_SECRET`（不落盘），也可在设置里填写；`ZHIHU_GLOBAL_SEARCH_URL` 可覆盖端点以适配代理网关。联网结果仍是最低优先级且只判 `qualify`，不会被当作权威定论。
- 联网片段以 `kind='web'` 写入 `external_snippets`，分配 `passageId = 3_000_000_000 + id`，保存 URL、标题、原文摘录和抓取时间，因此引文仍可回验；卡片和 DOCX 附录都标注「需人工复核」。
- 模型提示词被明确要求：对 MCP / 联网来源只能判 `qualify`，不得当作权威定论。
- Word 插件的连接设置中有独立开关，判定批注会写入 `【联网核查·需人工复核】` 标记。

详细设计与限制见 [docs/web-verification.md](docs/web-verification.md)。

## SAG 证据引用

SAG Wiki 的内置 MCP 工具不开放端口，因此走 `sag` CLI 子进程检索。命中会写入本地 `sag_snippets` 表并分配 `passageId = 1_000_000_000 + id`（与本地 passage 不冲突），随后即可像本地证据一样被 `verify_claim` / `draft_with_evidence` 引用。卡片记录 `sourceKind: "sag"` 与 `lineStart / lineEnd`，草稿证据清单写成 `文件:行号范围`。

### 真实索引（已在本机就绪）

- 索引目录：`C:\Users\93559\OneDrive\AI大赛\知识库目录`，17 个文件，`index_ready: true`
- 该目录中 `Xiaomi 2025 AR_c.pdf` 是扫描版，SAG 的 Docling OCR 组件缺失导致整库索引被卡住；已在目录内新增 `.sagignore` 仅排除该文件（原文件未移动、未删除），其余 17 个文件正常索引。
- 适配器会自动从 `sag list --json` 选取第一个有文件的就绪目录；也可用 `SAG_DIRECTORY` 显式指定。
- 本机的 JEV 语义检索未配置，**默认自动回退到本地 `-E` 正则检索**（不需要 API Key、不出网）；如需语义检索，在终端运行 `sag config` 配置 JEV，或设 `SAG_SEARCH_MODE=semantic`。
- 中文查询按「精确短语 → 4 字 → 3 字 → 2 字」分批检索并本地重排，保证精确命中优先；批间留 350ms 间隔，规避 SAG 单实例锁。

自检与真实链路验证：

```bash
npx tsx src/index.ts doctor                       # SAG dir + SAG probe: OK
npx tsx scripts/sag-real-check.ts                 # 真实索引 → 适配器 → MCP 工具
sag check "/absolute/path/to/your-sag-directory"
```

如需更换资料目录：

```bash
sag add <你的资料目录>
```

被排除的单个文件可写入该目录的 `.sagignore`（Git ignore 语法），避免一个坏文件阻塞整库。

## 出处设计

每个本地检索结果携带：

```
path          原始文件路径
fileHash      SHA-256 内容哈希（内容变更即失效）
offsetStart   块起始字符偏移
offsetEnd     块结束字符偏移
page          PDF 页码（纯文本恒为 1）
```

引用时把这五项原样写入草稿，就能做"卡片可跳回原文/原页"。P2 起，模型输出的每一条引用都会被服务端按这五项回验，验不过就丢弃。

## 模型配置（P2）

统一走 OpenAI-compatible `/chat/completions`，一个接口通吃云端与本地：

```bash
# DeepSeek（云端）
export OPENAI_BASE_URL=https://api.deepseek.com/v1
export OPENAI_API_KEY=sk-xxxxxxxx
export OPENAI_MODEL=deepseek-flash
# 可选：推理模型建议低档，避免 reasoning 吃满 max_tokens
export MODEL_REASONING_EFFORT=low

# Kimi / Moonshot（云端）
export OPENAI_BASE_URL=https://api.moonshot.cn/v1
export OPENAI_API_KEY=sk-xxxxxxxx
export OPENAI_MODEL=kimi-k2-thinking

# Ollama（本地，无需 API Key，数据不出网）
export OPENAI_BASE_URL=http://127.0.0.1:11434/v1
export OPENAI_MODEL=qwen2.5:14b-instruct

# vLLM / LM Studio（本地）
export OPENAI_BASE_URL=http://127.0.0.1:8000/v1
export OPENAI_MODEL=your-local-model
```

对会先输出大段 reasoning 的模型（如 DeepSeek-V4），可在数据目录 `model.json` 里写 `"reasoningEffort": "low"`，或用上面的环境变量；服务端会把 `reasoning.effort` 随请求发出。若供应商不支持该参数，会自动去掉后重试；若输出因 token 上限被截断（包括 reasoning 把预算吃光、正文为空），会自动加倍 `max_tokens` 重试一次。

`doctor` 会调用 `/models` 做只读探测（不消耗 token），确认端点可达：

```bash
npx tsx src/index.ts doctor
```

## 证据链闭环

模型给出的引用不会被无条件信任：

1. `passageId` 必须来自本次实际检索出的证据集合，伪造 ID 直接拒绝；
2. `quote` 必须能在对应 passage 原文中逐字匹配（空白与标点归一化后），匹配失败即拒绝；
3. 空 `quote` 会用 passage 前 240 字兜底，但标记 `quoteExact: false`，不冒充逐字引用；
4. `verify_claim` 的有效引用数为 0 时，判定强制降级为 `unclear`；
5. `draft_with_evidence` 中无有效引用的段落整段剔除，引用标记由服务端重新生成，模型无权自造 `[E1]`。

因此换 7B 本地小模型也能用——可靠性来自检索与回验，不依赖模型本身的诚实度。

## PDF 章节切分

`import_pdf` 内置标题识别，支持四类模式：

- 英文：`Chapter 1 ...` / `Section 2.1 ...` / 全大写行
- 中文：`第一章 ...` / `第3章 ...` / `一、...` / `1.1 ...`

每块保留识别出的 heading、PDF 页码、全局字符偏移。切分优先在标题、段落、句号处断行，超长无标点文本按 maxSize 硬切。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `EVIDENCE_WRITER_DATA` | `%APPDATA%/evidence-writer` | 数据目录 |
| `SAG_CLI_PATH` | `~/.local/bin/sag(.exe)` | SAG CLI 路径 |
| `SAG_DIRECTORY` | 空（自动探测） | 指定 SAG 索引根目录 |
| `SAG_SEARCH_MODE` | `auto` | `auto` = 语义优先、缺 JEV 时本地正则回退；`semantic` / `literal` 强制单模式 |
| `SAG_TIMEOUT_MS` | `60000` | SAG 调用超时 |
| `PYTHON_PATH` | 空（用 PATH） | Python 解释器路径，需装 pymupdf |
| `PDF_TIMEOUT_MS` | `120000` | PDF 提取超时 |
| `OPENAI_BASE_URL` | 空 | OpenAI-compatible 端点（可为本地 `http://127.0.0.1:11434/v1`） |
| `OPENAI_API_KEY` | 空 | 云端模型必填；本地模型可留空 |
| `OPENAI_MODEL` | 空 | 模型 ID |
| `MODEL_TIMEOUT_MS` | `120000` | 单次模型调用超时 |
| `MODEL_MAX_RETRIES` | `2` | 网络错误/429/5xx 重试次数（401 不重试）；输出截断加倍预算也占用重试次数 |
| `MODEL_REASONING_EFFORT` | 空 | 可选 `low` / `medium` / `high` / `max`；仅对支持 reasoning.effort 的供应商发送 |
| `EVIDENCE_WRITER_MONTHLY_TOKEN_QUOTA` | `0` | 本地月度 token 上限；0 表示不限量，用于替代商业套餐额度 |
| `EVIDENCE_WRITER_WEB_SEARCH` | `false` | 设为 `1` / `true` 启用联网核查（默认关闭）；`1` 表示允许检索词出网 |
| `WEB_SEARCH_PROVIDER` | `auto` | `auto`（默认，自动聚合所有可用引擎，推荐）/ `zhihu` / `baidu` / `duckduckgo` / `bing` / `tavily` / `serper` / `brave`（后 7 个为手动调试选项） |
| `WEB_SEARCH_API_KEY` | 空 | Tavily / Serper / Brave 的 API Key；知乎可改用下方 `ZHIHU_ACCESS_SECRET` |
| `ZHIHU_ACCESS_SECRET` | 空 | 知乎开放平台 Access Secret，自动模式与 `provider=zhihu` 时都优先读取，不写入 `web-search.json` |
| `ZHIHU_GLOBAL_SEARCH_URL` | 空 | 可选，覆盖知乎全网搜索端点（代理/网关场景） |
| `WEB_SEARCH_TIMEOUT_MS` | `12000` | 单次联网检索超时 |
| `WEB_SEARCH_MAX_RESULTS` | `6` | 单次联网检索最多返回条数 |
| `RETRIEVAL_TIER_ORDER` | `project,general,mcp,web` | 核查顺序（逗号分隔，四选四）；设置中心的修改优先级更高，保存在 `retrieval.json` |
| `WEB_PORT` | `5173` | 写作台监听端口（仅绑定 127.0.0.1） |

运行时配置保存在数据目录 `model.json`、`web-search.json`、`retrieval.json` 与 `export-layout.json`，优先级高于环境变量；写作台设置中心可直接改，无需重启。联网 API Key 只写本地文件，接口只返回 `apiKeySet`，不会回传明文；知乎 Access Secret 例外——优先从 `ZHIHU_ACCESS_SECRET` 环境变量读取，不写入 `web-search.json`。

## 相对 Flowing 的改进

| 维度 | Flowing | 本项目 |
|---|---|---|
| 模型 | 强制走官方云端后端，不可自带 Key | OpenAI-compatible，DeepSeek/Kimi/Ollama/vLLM 通吃；内网可全离线 |
| 数据 | PDF 本地索引，但 AI 调用会把上下文和片段发出设备 | SQLite 全本地；无出处的内容不落库 |
| 扩展 | 无插件、无 MCP 客户端 | 本身是 MCP Server，可被 WorkBuddy / Claude Code / DeepSeek Harness 调用 |
| 引用治理 | 红绿黄卡片供人判断 | 服务端回验 passageId 与逐字引文，验证失败直接丢弃，模型无法自造引用 |
| 写作工作流 | Recall / Ask / Polish / Autocomplete / Continue / References | 全部有对应工具与写作台入口；补全用预览条，参考文献用 `@` picker 插入 `[n]`，冲突可用裁定面板人工写回 |
| 会员与额度 | 订阅 + token pack + Stripe + 设备绑定 | 本地 token 账本 + 可选月度额度；无账号、无支付、无设备绑定 |
| 部署 | 桌面应用，商业授权 | MIT 开源，单命令起本地 Web 服务 |

## 导出

- **DOCX 保真导出（默认，推荐）**：顶栏「导出 DOCX（保真）」→ `POST /api/export/docx`（`mode: fidelity`）。对从 DOCX 导入的稿件，**直接以原始文件为模板，只把编辑后的段落文字回填到对应 `<w:t>` 节点**——字体、字号、表格、页眉页脚、图片、编号、分节、主题等全部沿用原文件，彻底避免"导出后打乱排版"。段落按文档顺序对齐（数量变化时用相似度窗口匹配，新增段落追加到文末并在提示中说明）；响应头 `X-Evidence-Writer-Fidelity` 带回回填报告（匹配段数/警告）。证据卡片清单不再混进正文，改用顶栏「证据清单」单独导出（`POST /api/export/evidence-docx`）。
- **DOCX 重建版式**：顶栏「重建版式」→ `mode: rebuild`，从零生成，按「设置 → 导出版式」的预设/自定义参数排版（新建草稿或原文件不可用时自动走这条路）。默认 GB/T 9704：A4、上 3.7 / 下 3.5 / 左 2.8 / 右 2.6 cm，标题方正小标宋二号，正文仿宋三号、28 磅固定行距、首行缩进 2 字符，页脚居中页码。正文中的表格、超链接、加粗/斜体/下划线、列表与 KaTeX 公式按结构化 DOCX 元素保留；末尾附证据卡片清单，失效卡片单列标注。
- **导出版式设置**：设置中心「导出版式」分类可选公文格式 / 通用格式 / 自定义（字体、字号、行距、首行缩进、四边页边距、纸张），持久化到数据目录 `export-layout.json`，立即生效；仅影响重建导出，保真导出不生效。
- **PDF**：顶栏「导出 PDF」走浏览器打印，`@media print` 已按同一版式收敛，另存为 PDF 即可；不额外引入字体文件。

## 前端按需加载

首屏仅加载 React 与页面骨架（约 36 KB JS）；编辑器（Tiptap + KaTeX）、PDF 阅读器（pdfjs-dist）都通过动态 import 在首次使用时加载，KaTeX CSS 也随编辑器 chunk 分离。Vite `manualChunks` 将 react / editor / katex / pdfjs 独立成四个 vendor chunk。

## 本地开发用的 mock 模型

无 API Key 时可起一个 OpenAI-compatible 替身，它会回显真实 passageId 与引文，方便验证 UI 链路：

```bash
npx tsx scripts/mock-model-server.ts 5199
# 写作台模型设置里填 http://127.0.0.1:5199/v1 ，模型 ID mock-model
```

## 后续提升清单（P4-4 剩余候选）

1. **桌面打包**：Tauri 壳，双击即用，免 `npm run web`。
2. **本地替代治理**：按 [docs/local-governance-plan.md](docs/local-governance-plan.md) 分阶段落地额度预设、端点白名单、审计包与多 profile（方案待确认）。
3. **Tectonic 编译式 LaTeX 实时 PDF 预览**：补上 Flowing 的第三写作视图。
4. **多模型对比**：同一段落分别用本地小模型与云端模型核验，差异高亮。
5. **命令面板与快捷键**：检索、核验、插入引用全键盘操作（`tab` 补全与 `@` picker 已支持键盘）。
6. **增量重索引**：源文件变更时只重建受影响 passage，保留仍有效的引用。

P4-1 多 Agent 联调见 [docs/agent-integration.md](docs/agent-integration.md)；P4-2 Flowing 功能对照见 [docs/flowing-gap-analysis.md](docs/flowing-gap-analysis.md)；P4-3 完成 `@` picker 与冲突裁定，治理方案见 [docs/local-governance-plan.md](docs/local-governance-plan.md)；P5-0 划词菜单、P5-1 核验标记与关键词高亮、P5-2 批量导入、P5-3 分级比对索引、P5-4 卡片修改建议与一键采纳、后续可补功能优先级见 [docs/flowing-next-features.md](docs/flowing-next-features.md)；P5-6 联网核查见 [docs/web-verification.md](docs/web-verification.md)。浏览器 UI 实测可用 `scripts/ui-demo-model.ts` 起本地 mock 模型，不参与生产配置；批量导入实测样例生成脚本保留在 `.tmp-uibe/make-fixture.cjs`。

## License

MIT
