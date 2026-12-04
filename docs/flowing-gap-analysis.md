# Flowing 功能对照与 evidence-writer 补齐报告

日期：2026-12-04  
对照对象：本机 Flowing 0.2.13（`C:\Users\93559\AppData\Local\Flowing`）+ 官网/文档/定价页  
结论：Flowing 的产品主线是「PDF 文献库 → 上下文召回 → Evidence Card → Ask / Polish / Continue / Autocomplete → References」。evidence-writer 原有强项是引用回验、MCP 与本地模型，但确实缺少围绕写作现场的一整圈上下文能力。P4-2 已把可开源、内网可用的部分补齐到 18 个 MCP 工具；P4-3 再补 `@` 文献 picker 与冲突裁定，现为 20 个工具。付费账号/Stripe/设备绑定属于商业外壳，刻意不照搬。

## 一、调研来源

| 来源 | 用途 |
|---|---|
| `https://flowing.works` | 七步工作流、Autocomplete / Recall / Ask / Polish / Continue、基准测试、下载版本 |
| `https://flowing.works/zh/docs` / `https://flowing.works/en/docs` | 完整章节目录、三项核心能力、通用功能 |
| `https://flowing.works/en/tutorial` | 各步骤的精确交互描述 |
| `https://flowing.works/ar/docs/references` | 参考文献侧栏、引用互跳、`@` 插入、支持格式 |
| `https://flowing.works/en/pricing` | Free / Go / Pro / Pro+ 权益与额度、extra usage |
| `https://nesslabs.com/flowing-featured-tool` | 创始人访谈，确认 evidence-grounded / context-aware 设计意图 |
| 本机安装目录 | Flowing 0.2.13、Tectonic LaTeX 引擎、Tokenizer、OCR/GEC 模型资源 |

## 二、功能差距矩阵

状态说明：**已实现** = 本次或此前已可用；**部分实现** = 核心能力可用但 UI/边界与 Flowing 不同；**未实现（刻意）** = 属于云端账号/商业服务或不符合内网原则。

| Flowing 功能 | 官方描述要点 | evidence-writer 状态 | 说明 |
|---|---|---|---|
| 本地 PDF 文献库、设备端索引 | “Local PDF library with on-device indexing” | 已实现 | SQLite + FTS5，PDF 按页/块切分，保留偏移与哈希 |
| 精确与模糊检索 | “precise and fuzzy search” | 部分实现 | 本地 FTS5 精确检索；SAG 走正则 + 中文 n-gram 回退，未做独立模糊排分 |
| Rich text + LaTeX + PDF preview | 富文本与 LaTeX 实时同步，PDF 随写随显 | 部分实现 | Tiptap + KaTeX + 源 PDF 精确高亮；无 Tectonic 编译式实时 PDF 预览 |
| Snippet Card / Recall | 从草稿提取关键词，召回文献片段并跳回原文 | **已实现** | 新增 `suggest_evidence`，写作台「召回」按钮，离线无模型调用 |
| Evidence Cards 红/绿/黄 | 冲突/支持/限定，跳回原文 | 已实现且更强 | SAG 行号引用与 PDF 页码高亮均可用；新增人工裁定，采纳/排除/复核状态写回卡片且可撤销 |
| 自动 Evidence Cards | Pro 起“automatic 🟢🔴🟡 Evidence Cards” | 部分实现 | Ask / Polish / Continue 会把回验通过的卡片自动落库；Autocomplete 先预览，插入后由核验流程落卡 |
| Verify evidence | “auditor — it does not rewrite the draft” | 已实现且更强 | 服务端逐字回验，伪造引用直接丢弃 |
| Ask with context | 附草稿/文献片段与 AI 对话 | **已实现** | 新增 `ask_with_context`，多轮上下文，回答必须挂可回验证据；划词「问AI」把选段作为背景上下文带入并自动召回，选段明确标注不可引用 |
| Polish | “library-grounded revision — not paraphrase” | **已实现** | 新增 `polish_with_evidence`，不自动覆盖原文，先给预览再替换 |
| Autocomplete | 光标处预览下一句，Tab 插入 | **已实现（UI 简化）** | 新增 `autocomplete`，Tab 接受；当前用预览条而非 ProseMirror 行内幽灵装饰 |
| Continue writing | 基于本地文献续写下一句/段落 | **已实现** | 新增 `continue_writing`，服务端生成引用标记，已插入草稿 |
| 划词操作菜单 | 选中文字直接 Ask / Polish / Continue | **已实现** | Tiptap `BubbleMenu` 提供问AI / 润色 / 续写 / 核验 / 召回，点击保留选区；问AI 的选段仅作背景不可引用 |
| 段落红黄绿核验标记 | 每段左侧彩条＋计数，点开逐段证据对照 | **已实现** | ProseMirror widget decoration 画 gutter，点击弹出对照对话框（判定/理由/置信度/证据，可继续跳原文）；复用 `verify_document` 结果，编辑后自动失效 |
| 召回关键词正文高亮 | Recall 后正文出现彩色关键词高亮 | **已实现** | ProseMirror inline decoration 标出召回关键词，与证据引用色区分；工具栏可一键清除，零模型调用、不改正文 HTML |
| References sidebar + `@` 插入 | 解析文献表、引用互跳、`@` 搜索文库 | **已实现（UI 简化）** | `parse_references` + `@` 弹窗：输入 `@` 列出本地文献，↑↓/Enter/Esc 选择并插入 `[n]`；引用互跳仍由 Evidence Card 链路承担 |
| 网络论文推荐 | “automatic paper recommendations with one-click library download”，默认关闭 | 未实现（刻意） | 涉及外网、版权与内网合规；保留为可选后续项 |
| 更强模型选项 | Pro+ 提供更强模型 | 已实现（不同形态） | 模型端点/模型 ID 完全可配，DeepSeek/Kimi/Ollama/vLLM 均可 |
| AI 额度与 Extra usage | 订阅 + token pack | 部分实现（本地替代） | 新增 `usage_events` 账本、`get_usage`、本地月度额度环境变量与用量面板；无支付 |
| 设备绑定 / 邀请返 token / 折扣 | 两个电脑共享套餐、邀请奖励 1M token、分阶段折扣 | 未实现（刻意） | 属于商业账号体系；本地开源版不需要设备授权 |
| Stripe 结算 | 网站结账、按设备关联套餐 | 未实现（刻意） | 不引入支付与账号后端 |
| 基准测试 / 自测 agent | 官网展示 280 个位置、六类错误检出率 | 未实现 | 属于官方研究结果，不是用户可用的写作功能 |
| DOCX / PDF 导出 | Flowing 文档主要强调 PDF preview | 已实现且更强 | GB/T 9704 DOCX + 浏览器打印 PDF，附证据清单 |
| MCP / Agent 接入 | Flowing 无公开 API/插件 | 已实现且更强 | 20 个 MCP 工具，WorkBuddy / DeepSeek Harness 双端实测 |

## 三、会员/付费功能的处理方式

Flowing 官方定价页（2026-12-04 查询）：

- **Free $0**：本地 PDF 库、富文本/LaTeX/PDF 预览、无限手动检索、自动论文推荐、有限 Ask/续写/补全/润色、每月有限手动 Evidence Cards、References 侧栏与 `@` 引用。
- **Go $5/月**：更多 Ask/续写、补全与润色无单独次数限制、Snippet Cards 无限、手动 Evidence Cards 20/月。
- **Pro $10/月**：4× Go 容量、自动 Evidence Cards 无限。
- **Pro+ $30/月**：16× Go 容量、更强模型。
- **Extra usage**：$5 / $12 / $35 三档一次性 token pack。

本项目采用“**功能等价、治理本地化**”策略：

| Flowing 商业机制 | 本项目替代 |
|---|---|
| 月订阅额度、token pack | `usage_events` 本地账本 + `get_usage` + `EVIDENCE_WRITER_MONTHLY_TOKEN_QUOTA` |
| 套餐等级 | `account.mode = "local"`、`plan = "self-hosted"`，不做账号权限差异 |
| 更强模型 | 用户自选 OpenAI-compatible 端点；本地 Ollama/vLLM 可完全不出网 |
| 自动 Evidence Cards（Pro） | 所有生成类工具在服务端回验后自动落卡 |
| Stripe/设备绑定/邀请奖励 | 不实现；如需机构部署，可在外层做统一身份与网关限额 |
| 治理外壳（身份/额度预设/模型边界/审计） | [docs/local-governance-plan.md](local-governance-plan.md) 提出四层本地替代方案，待用户确认后分阶段实现 |

这样做的原因：项目定位是内网可用的本地写作工具，引入账号、支付、设备绑定会把数据流重新推回云端，反而破坏最初“资料不出网、引用可回验”的目标。

## 四、本次新增能力

### MCP 工具（11 → 18 → 20）

| 工具 | 作用 |
|---|---|
| `suggest_evidence` | 从当前正文提取关键词，离线召回本地/SAG 片段，返回候选原因 |
| `ask_with_context` | 带证据上下文问答，回答必须挂可回验引用 |
| `polish_with_evidence` | 证据润色，拒绝无出处改写，结果先预览后替换 |
| `autocomplete` | 下一句补全预览，Tab 接受，未通过回验则不返回 |
| `continue_writing` | 证据支撑续写，服务端生成引用标记 |
| `parse_references` | 解析 References / Bibliography / Works Cited 为结构化条目；`query` 参数供 `@` picker 过滤 |
| `get_usage` | 本地 token 账本、按工具/模型统计、本地额度状态 |
| `resolve_conflict` | 冲突人工裁定，写回 `accepted` / `superseded` / `reviewed` 卡片状态 |
| `reopen_conflict` | 撤销裁定，卡片恢复 `pending`，冲突重新出现 |

### 写作台

- 编辑器新增：召回、提问、引用、证据润色、Tab 补全、续写。
- 新增弹窗：Ask with context、润色预览、参考文献、用量与本地额度。
- 补全建议显示证据状态；未通过回验时明确提示且不插入。
- 所有生成类操作仍复用原有 Evidence Card 与 PDF/SAG 跳原文链路。

### 数据层

- 新增 `usage_events` 表，记录工具、模型、prompt/completion/total tokens、草稿 ID、时间。
- P4-3 新增 `conflict_decisions` 表，`evidence_cards` 增加 `review_status` / `decision_id`；裁定可撤销，旧库通过 `ALTER TABLE` 迁移。
- 兼容已有数据库：建表走 `CREATE TABLE IF NOT EXISTS`，无需迁移脚本。

## 五、验证结果

| 检查 | 结果 |
|---|---|
| `npm run build` | 通过 |
| `npm run build:web` | 通过；首屏 JS 51.89 KB（项目库页、导入面板、知识源面板、证据库管理页仍为独立 chunk） |
| `npm run typecheck:web` | 通过（新增 `web/tsconfig.json`，前端不再只靠 Vite 构建漏检） |
| `npm test` | 92 passed / 14 files（P5-3 新增 8 个分级索引用例，P5-4 新增 9 个建议与采纳用例，P5-6 新增 1 个库统计/重命名/删除用例，P5-7 新增 2 个项目—项目库一一对应/上传成项目用例，P5-5 新增 4 个缓存与维度用例） |
| `npm run smoke` | 21 工具全链路通过，含 `search_tiered` 分组断言与真实冲突的裁定与撤销 |
| `npm run smoke:agents` | WorkBuddy 21 工具、DeepSeek Harness 21 工具，SAG 引用带行号 |
| `doctor` | SAG / PDF / 21 工具 OK |
| `npm audit` | 0 vulnerabilities |
| 浏览器实测 | `@` 文献候选与裁定撤销；划词菜单与三色 gutter；P5-2 目录扫描与 DOCX 稿件续写；P5-3 MCP 源添加并测试命中、中文检索得到项目 1 / 通用 1 / MCP 1 / SAG 8 四级分组；P5-4 卡片显示模型建议→一键采纳后正文精确替换、卡片标记已采纳、忽略状态持久化；P5-6 独立管理页新建通用库成功、MCP 内嵌表单正常；P5-7 三页导航、新建项目自动生成绑定库、项目页打开写作台、页面切换正文保留、跳证据库自动选中对应库、项目重命名后证据库名称同步；P5-5 维度开关关闭通用库时检索为「通用 0」，开启后通用命中 1 条并显示来源标签，用量弹窗展示缓存统计/清空入口 |

## 六、刻意不实现 / 后续候选

1. **Stripe 支付、账号、设备绑定、邀请返 token**：商业外壳，不符合本地优先定位。
2. **网络论文推荐**：Flowing 默认关闭；做则需要外部学术搜索 API 与版权合规评估。
3. **Tectonic 编译式 LaTeX 实时 PDF 预览**：可后续接入，但需随包 50MB+ 引擎与缓存。
4. **`@` picker 的进一步增强**：当前基于本地参考文献表 + React 弹窗，未做 ProseMirror 原生 Suggestion 行内装饰，也不搜索外部文库。
5. **本地替代治理**：身份/额度预设/端点白名单/审计包四层方案已列，见 [docs/local-governance-plan.md](local-governance-plan.md)，待确认后实现。
6. **Tauri 桌面壳**：P4-4 的交付体验项。

段落 gutter 核验标记、正文关键词高亮、批量/文件夹导入与后台进度、导入既有 DOCX/PDF 稿件继续写已实现。仍可补的本地可行功能（表格/链接工具栏、三视图同步、Tectonic 实时 PDF）按优先级见 [docs/flowing-next-features.md](flowing-next-features.md)。
