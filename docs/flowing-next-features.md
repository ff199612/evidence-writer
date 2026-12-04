# 对标 Flowing：还可补的实用功能清单

日期：2026-12-04  
依据：Flowing 0.2.13 本机安装 + 官方文档全章节（`prepare` / `write` / `autocomplete` / `recall` / `evidence-verification` / `ask-with-context` / `polish` / `continue-writing` / `references` / `pricing`）。  
原则：**只列本地可运行、内网可用的能力**；需要外网文献服务或商业账号外壳的单独标注。

---

## 一、P5-0（上一轮）：划词操作菜单

Flowing 在正文里选中文字后会弹出浮动菜单，直接触发 Ask / Polish / Continue。此前 evidence-writer 只有顶部工具栏入口，本次已补齐：

- 编辑器中选中文字即弹出浮动菜单：**问AI / 润色 / 续写 / 核验 / 召回**。
- 用 Tiptap v3 内置 `BubbleMenu`，无新增依赖；点击按钮时保留 ProseMirror 选区。
- "问AI"把划选文字作为**背景上下文**带入 Ask 面板，并自动据此召回证据；明确标注"仅作背景，不作引用"，回答仍必须挂可回验证据。
- 续写把选段纳入前文，插入点仍在选段末尾；润色复用先预览后替换，不自动覆盖原文。
- 后端 `ask_with_context` 新增 `selectionText` 字段；工具总数仍为 20（schema 扩展，非新工具）。

---

## 二、P5-1（已完成）：段落 gutter 核验标记 + 正文关键词高亮

- **gutter 标记**：全文核验后，每个核验过的段落左侧出现红/黄/绿小条，数字为该段可回验证据条数；点击弹出「对照证据检查段落」对话框，显示段落原文、判定、理由、置信度与逐条证据，点证据继续跳回 PDF / SAG 原文。修改正文后标记自动失效，需重新核验。
- **关键词高亮**：上下文召回后，命中的关键词在正文以紫色底纹＋下划线标出（与证据引用色区分），工具栏出现「清除高亮」可随时移除。
- 实现：新增 `web/src/decoration-data.ts`（纯函数：从 BatchResult 生成标记、查找关键词区间）与 `web/src/decorations.ts`（Tiptap Extension + ProseMirror widget/inline decorations）。数据由 React 通过 transaction meta 推送，编辑器实例不重建。**无新增 MCP 工具、无新增后端接口、无模型调用、不改正文 HTML**；打印样式中自动隐藏。
- 验证：新增 2 个单元测试（61 passed）；真实浏览器端到端实测——三色 gutter 显示、点击弹出对照对话框、证据可打开、清除高亮生效。

---

## 二·补、P5-2：批量/文件夹导入 + 既有稿件续写

- **两种模式**：「既有稿件 → 继续写」把 DOCX / PDF / MD / TXT 解析为可编辑草稿，自动剥离尾部「参考文献 / References」与 `[n]` 条目，可选同时把参考文献索引进证据库；「批量文献 → 证据库」递归扫描目录，PDF 保留页码、DOCX/MD/TXT 建 FTS5 索引与字符偏移。
- **双入口**：浏览器拖拽/文件/目录选择（上传副本留在 `dataDir/imports/<时间戳>/`），或直接粘贴服务端绝对路径（每行一个，支持目录）。隐藏文件、Office `~$` 临时文件与不支持类型自动跳过。
- **后台进度**：`POST /api/import/batch` 立即返回任务 ID，前端每 600ms 轮询 `/api/import/jobs/:id`，显示进度条与逐文件结果；单文件失败隔离，不影响同批其他文件。
- **实现**：新增 `src/importer.ts`（规划、DOCX zip/XML 解析、参考文献剥离、任务状态机）与 `web/src/ImportPanel.tsx`；`src/web/api.ts` 增加上传/扫描/批量/进度四个接口，`fflate` 由间接依赖改为显式依赖。MCP 工具数仍为 20，核验链路不变。
- **验证**：新增 7 个用例（68 passed）；浏览器实测——目录扫描 4 项中 3 项可导入（`.cjs` 跳过）、进度 4/4、DOCX 稿件转草稿并可一键打开继续写、检索 `verifiable` 命中新导入的 DOCX 与 PDF。隔离 `EVIDENCE_WRITER_DATA`，未污染真实证据库。

---

## 二·再补、P5-3（已完成）：分级比对索引

- **用户诉求**：为某篇文章建立专属项目参考文件夹并上传参考文件；也能上传不针对项目的通用知识库；还能索引 MCP 链接的知识库；实际比对时按项目 / 通用 / MCP 分类展示证据。
- **三级 + SAG 四级隔离**：`libraries` 增 `scope`（project / general / mcp）与 `draft_id`，每篇草稿首次使用自动创建专属项目库（`ensureProjectLibrary`，幂等），旧库迁移默认 general；新增 `mcp_sources` 表存 stdio / HTTP 配置、工具名与启停状态。
- **MCP 桥接**：`src/mcp-bridge.ts` 用官方 SDK 连外部 MCP，自动识别 search/query 类工具（也可指定），兼容数组 / `{results}` / `structuredContent` / 纯文本返回；8 秒超时与逐源失败隔离。外部片段**不写本地 FTS**，合成 `passageId ≥ 2e9` 只作稳定 key，明确标注"无本地偏移、不可引用"，不进入自动勾选集。
- **一次检索四级返回**：新增第 21 个工具 `search_tiered`，返回 `tiers.project/general/mcp/sag` 与分组计数；`search_evidence` 的 `libraryId` 参数终于生效并带 `tier`。中文查询在 FTS5 unicode61 无命中时自动回退子串匹配（`"证据锚定"` 可命中"项目专属证据锚定材料…"）。
- **界面**：左栏按四级分组显示来源与命中；顶栏「知识源」打开 MCP 源管理弹窗（添加 / 测试 / 启停 / 删除，stdio 与 HTTP 双模式）；「上传到项目库」打开库选择锁定的导入面板。
- **验证**：新增 8 个用例（76 passed），含**真实 stdio MCP 服务端到端**；build / build:web / smoke（21 工具）/ 双 Agent 两端 21 工具 / doctor / audit 0 漏洞全通过。浏览器实测：添加 MCP 源并"测试配置"命中 1 条；中文检索得到项目 1 / 通用 1 / MCP 1 / SAG 8，提示已勾选 8 条可回验证据；项目库自动创建、通用库与 MCP 源在左栏分组可见。隔离 `EVIDENCE_WRITER_DATA`，未污染真实证据库。

---

## 二·再补二、P5-4（本轮完成）：证据卡片修改建议与一键采纳

- **用户诉求**：证据卡片上加一条简短修改建议，并能一键采纳。
- **建议生成**：复用核验时已发生的模型调用，`VERIFY_SYSTEM` 增 `suggestion` 字段（≤120 字、只依据所给证据、不得含新事实/数字/引用标记）。模型缺失或输出与原论断相同、含伪造标记/URL 时，由 `buildCardSuggestion` 用确定性规则按 support/contradict/qualify/unclear 生成兜底建议；统一截到 180 字，界面明确标注「需复核」。
- **目标定位**：建议同时保存 `suggestionTarget`（原论断去掉尾部 `[E…]` / `[n]` 标记）。采纳时编辑器按精确（或空白归一）文本定位，只替换该论断文字，**尾部引文标记与证据指针原样保留**；同一段落内出现重复文本时拒绝采纳，避免替换错位置。
- **状态持久化**：`evidence_cards` 增 `suggestion / suggestion_source / suggestion_target / suggestion_status` 四列（旧库自动迁移）；新接口 `POST /api/cards/:id/suggestion` 记录 accepted / dismissed / pending，卡片可忽略后恢复。
- **验证**：新增 9 个用例（85 passed），含建议清洗/兜底、正文定位与歧义拒绝、采纳状态持久化；build / build:web / smoke（21 工具）/ 双 Agent 两端 21 工具 / doctor / audit 0 漏洞全通过。浏览器实测：全文核验后卡片显示模型建议 → 点「一键采纳」正文精确替换、卡片显示「已采纳」、gutter 失效；再次核验后「忽略」状态也正确持久化。隔离 `EVIDENCE_WRITER_DATA`，未污染真实证据库。

---

## 二·再补三、P5-6（本轮完成）：证据库独立管理页

- **用户诉求**：证据库不要挤在写作台左栏，要在总页面里单独做一个页面，系统化管理项目知识库、通用知识库、MCP 知识库。
- **页面切换**：顶栏新增「写作台 / 证据库」导航，写作台左栏降级为「证据召回 + 管理证据库」入口；切换前先落盘草稿、记录最新正文，返回时重挂编辑器并恢复，编辑状态不丢失。
- **总览与管理**：新增 `web/src/LibraryManager.tsx`（独立懒加载 chunk），展示项目库 / 通用库 / MCP 源 / 文件片段总量 / SAG 状态；项目库与通用库支持筛选、设为当前库、导入文件、重命名、删除（二次确认），MCP 页内嵌源管理（添加、测试、启停、删除）。
- **后端**：`getLibraryStats()` 统计每库文件与片段数并随 `list_libraries` / `/api/libraries` 返回；新增 `PATCH /api/libraries/:id` 与 `DELETE /api/libraries/:id`（级联清理 documents / passages / FTS，旧卡片自然标记失效）；`ImportPanel` 支持 `initialMode="evidence"`，从管理页导入不会误建草稿。
- **顺带修复**：`App.tsx` 原有 `hits` / `setHits` 未定义（Vite 构建不做类型检查，运行到「召回」或打开引用来源才会炸），改为从 `tiered.tiers` 派生 flat hits，并把 `/api/recall` 结果规范成 `TieredResult`；`ModelSettings.onSave` 的 `apiKey` 改为可选。新增 `npm run typecheck:web` 与 `web/tsconfig.json`，防止前端再漏检。
- **验证**：新增 1 个 API 用例（86 passed）；build / build:web / typecheck:web / smoke（21 工具）/ 双 Agent 两端 21 工具全通过。浏览器实测独立页显示、四库切换、新建通用库并持久化、MCP 内嵌配置表单均正常。

---

## 二·再补四、P5-7（本轮完成）：项目库独立页 + 项目与项目知识库一一对应

- **用户诉求**：把「项目库、证据库、写作台」做成三个页面；项目库里每个项目就是可在写作台编辑的文档，也可上传本地文档作为项目；项目与证据库里的项目知识库一一对应且可管理。
- **三页面**：顶栏改为「项目库 / 证据库 / 写作台」。新增 `web/src/ProjectManager.tsx`（懒加载）：项目总数 / 绑定库数 / 参考文件 / 片段 / 当前项目统计，新建空白项目、拖入 DOCX/PDF/MD/TXT 生成项目、打开写作台、添加项目参考资料、跳到证据库对应库、重命名、删除。
- **一一对应**：沿用 `drafts` 作为项目正文、`libraries(scope='project', draft_id)` 作为绑定库，新增 `ProjectView` 与 `GET/POST/PATCH/DELETE /api/projects*`、`POST /api/projects/import`。`Store` 增加 `getProject/listProjects/deleteDraft/syncProjectLibraryName`：列项目时补齐缺失绑定库；项目改名同步库名；删项目级联删绑定库、证据卡片与裁定记录；`updateDraft` 在写作台改标题时也同步库名。
- **上传即成项目**：`/api/projects/import` 复用 `parseDocument` 与 `importOne`，每个文件生成可编辑草稿 + 专属库，勾选后把原文带页码/字符偏移索引进该库；单文件失败隔离并返回 warning。
- **证据库侧收敛**：项目知识库卡片显示关联项目并可「打开项目」，但不再单独重命名/删除，避免产生无主项目库；通用库/MCP 保持原有管理。修复 `/api/libraries` 返回 `draft_id` 而前端读 `draftId` 的字段不一致。
- **验证**：新增 2 个 API 用例（88 passed）：项目 CRUD 一一对应 + 本地文本上传成项目并可检索；build / typecheck:web / build:web 全通过。浏览器实测：三页导航、新建项目自动生成绑定库、项目页打开写作台、页面切换正文保留、从项目页跳证据库自动选中对应库、项目重命名后证据库名称同步。隔离 `EVIDENCE_WRITER_DATA`，未污染真实证据库。

---

## 三、高价值且可行（建议优先补）

| 功能 | Flowing 做法 | 本项目现状 | 建议实现 |
|---|---|---|---|
| **表格与链接编辑** | 富文本工具栏含 styles、equations、tables、links | P5-7 已实现：Link + TableKit 接入工具栏，Ctrl/Cmd+K 链接弹窗，行列/表头/删表操作，DOCX 导出保留真实表格与超链接 | 等价已达成；表格样式仍按 GB/T 9704 简化处理 |
| **证据卡片修改建议** | 卡片给出简短改写，可一键采纳 | P5-4 已实现：模型建议 + 规则兜底、一键替换且保留引文标记 | 等价已达成；建议仅作人工草稿，采纳后仍需重新核验 |
| **核验结果缓存** | 切换文档加载缓存；段落未变复用上次结果；取消勾选库即时移除卡片 | 每次核验重新调用模型、计税 | 以 `draftId + 段落哈希 + passageId 集合` 为键缓存判定与卡片，段落未变直接复用，省 token |

---

## 四、需较大投入，但方向明确

| 功能 | Flowing 做法 | 本项目差距 | 代价 |
|---|---|---|---|
| **三视图实时同步（富文本 / LaTeX 源码 / PDF 预览）** | 富文本与 `.tex` 是同一文档双向同步；内置 Tectonic 编译，暂停输入后自动刷新 PDF | 只有 Tiptap + KaTeX；PDF 预览是**证据原文**高亮，不是自己稿件的编译结果 | 需引入 Tectonic（随包 50MB+）与富文本↔LaTeX 双向转换器，工作量大且离线编译依赖多 |
| **多库选择参与核验/召回** | 可勾选多个库；取消勾选即时移除该库卡片，再勾选恢复缓存 | P5-3 已实现分级检索与按级展示，但核验 / 召回 / 卡片仍未带库维度过滤 | 把 `libraryIds` 贯穿 verify / recall / cards，改动面较大但都是本地逻辑 |
| **自动 Evidence Cards（付费 Pro）** | 生成类操作自动落红绿黄卡片，无限量 | 已在 Ask / Polish / Continue 自动落卡 | 等价已达成；差别只在 Flowing 按套餐限量，本项目不限量 |

---

## 五、刻意不做（与定位冲突）

| Flowing 功能 | 不做的理由 |
|---|---|
| **Auto-recommend papers from the web（OpenAlex）** | 需把关键词/段落发到外部推荐服务。Flowing 自己也默认关闭、且需 opt-in 才发正文。内网材料出网不可接受 |
| **Stripe 支付、套餐额度、设备绑定、邀请返 token、折扣** | 商业账号外壳；本地版用 `usage_events` 账本 + 月度 token 上限替代治理功能 |
| **官方 benchmark / 自测 agent** | 是研究结果，不是用户可用的写作功能 |

---

## 六、建议实施顺序

- [x] **P5-0** 划词菜单（上一轮）
- [x] **P5-1** 段落 gutter 核验标记 + 正文关键词高亮
- [x] **P5-2** 批量/文件夹导入与后台进度 + 导入既有 DOCX/PDF 稿件继续写
- [x] **P5-3** 分级比对索引：项目 / 通用 / MCP / SAG 四级检索与分类展示
- [x] **P5-4** 证据卡片简短修改建议与一键采纳（本轮）
- [x] **P5-5** 核验结果缓存与多库维度贯穿 verify / recall / cards（省 token、按库过滤）。`verification_cache` 以文本+证据指纹+模型指纹+草稿 ID+维度为键；命中跳过模型调用与 token 记账，卡片状态实时回读；写作台维度开关作用于检索/召回/核验/Ask，证据卡片显示项目/通用/SAG 来源；MCP 仍仅作比对。新增 4 个 P5-5 用例（92 passed），build / typecheck:web / build:web / smoke / 双 Agent 联调全通过；浏览器实测维度开关切换使通用命中 0→1，用量弹窗显示缓存统计与清空入口。
- [x] **P5-7** 表格/链接编辑（补齐富文本工具栏）：Link + TableKit，链接弹窗与 Ctrl/Cmd+K，表格行列/表头/删除；`src/html-docx.ts` 把 Tiptap HTML 结构化转 DOCX，保留真实表格、超链接、加粗、列表与公式；新增 5 个用例（105 passed），浏览器实测插入表格与链接，导出的 DOCX 含 `<w:tbl>` 与 `<w:hyperlink>` 关系
- [x] **P5-8** 编辑能力强化 + Word 式修订 + 本地图片 OCR 核查：撤销重做、字体/字号/颜色、对齐、上下标、查找替换、分割线；修订留痕与逐条/全部接受拒绝；tesseract.js + 本地 chi_sim 语言包离线识别，框选图中文字走核查链；图片落盘存储并嵌入 DOCX。新增 8 个用例（113 passed）
- [ ] **P5-9** 三视图同步与 Tectonic 实时 PDF（需评估磁盘与编译依赖，再做）

每一步都沿用既有节奏：实现 → 测试 → build/tests/smoke/smoke:agents/doctor/audit → 浏览器实测 → 文档同步。
