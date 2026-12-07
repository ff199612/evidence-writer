# 四类真实文稿实测复盘与优化建议

> **状态更新（2026-12-07 09:55）**：第 2–6 节为修复前基线；第 4 节全部 P0/P1/P2 建议已实现，修复后复验见第 7 节。

> 实测时间：2026-12-07 09:32–09:34（GMT+8）
> 环境：`evidence-writer` 本地隔离数据目录 `.tmp-four-docs/data`，Web `127.0.0.1:5192`，mock 模型 `127.0.0.1:5203`
> 样本：需求文档 MD、银行章程 MD、小米 2025 年报 PDF、章回小说 DOCX
> 本文只做实测与建议，**未改动产品代码**。原始数据见 `.tmp-four-docs/four-result.json`，导出成品见 `.tmp-four-docs/export-*.docx`。

---

## 1. 结论先行

四类文稿都能完成「导入 → 建库 → 检索 → 核验 → 卡片 → 审计 → 核验包 → 双写 → DOCX 导出」全链路，没有一步抛异常。但**「链路跑通」不等于「证据可用」**：

1. **最严重的是银行章程**：121 KB 正文被切成 **1 个 46,675 字的 passage**，导致引文相关性校验把正确论断也判为 `rejected`。根因已定位到 `chunkText` 的一个分支条件。
2. **小米年报不可用于证据**：PDF 字体 cmap 损坏，PyMuPDF 提取出 63.9% 的乱码字符；系统仍然把它索引成 164 个 passage，检索「智能手机 收入」为 0 命中，却在「小米 2025 年报」上返回 16 条看似正常的命中。**这是最容易误导使用者的场景**——有命中、有卡片，但内容不可读。
3. **Markdown 保真只做了一半**：行内 `**粗体**`、`` `代码` `` 转换正常，但 ATX 标题、GFM 表格、代码块全被压成 `<p>`，需求文档的 3 级标题和 6 张表格在正文里消失。
4. **同源自证与认知状态判定按设计工作**：所有「用导入原文核验自己」的论断都被降为 `qualify` / `working_hypothesis`，没有出现假绿；脱敏导出把手机号成功替换为 `[手机号已脱敏]`，但姓名、学号未覆盖。

建议顺序：**先修 P0-1（切块）和 P0-2（乱码拦截），再做 P1 保真与脱敏扩展**。这两项不修，其余优化都建立在不可靠的证据之上。

---

## 2. 样本与实测数据

| 文稿 | 体量 | 结构特征 | passage | 正文 HTML | 关键指标 |
|---|---:|---|---:|---|---|
| Agent 知识库开发需求文档.md | 27,553 B | 多级标题、6 张表格、代码块、引用块 | 28 | 131 `<p>`，**0 标题 / 0 表格**，126 `<code>`、72 `<strong>` | 三次检索 8/5/8 命中 |
| 《示范银行股份有限公司章程》_脱敏.md | 121,291 B | PDF 提取文本：硬换行、夹页码、目录点线 | **1（46,675 字）** | 55 `<p>`，0 标题 | 检索「法定代表人」仅 1 命中 |
| Xiaomi 2025 AR_c.pdf | 4,405,561 B | 415 页，繁体，字体 cmap 损坏 | 164 | 421 `<p>`，300,559 字符 | 乱码字符占比 **0.6388**；「智能手机 收入」**0 命中** |
| 《七星宝刀》.docx | 93,299 B | 224 段 / 8,068 字，含手机号、姓名、学号 | 15 | 198 `<p>` | 检索「七星宝刀」8 命中；脱敏后手机号消失 |

全链路耗时（四份合计）：导入与索引约 7 秒，其中 415 页 PDF 约 3 秒；单条核验 30–80 ms；导出 25–265 KB。模型账本：7 次调用、27,287 token，其中双写 4 次占 19,772 token；双写审计日志 4 条。

### 2.1 核验结果（改用关键词查询后的公平对照）

| 文稿 | 论断 | 判定 | 认知状态 | 说明 |
|---|---|---|---|---|
| 需求文档 | 系统必须同时支持本地、共享、订阅三种知识库形态 | `qualify` | `working_hypothesis` | 同源自证正确降级 |
| 需求文档 | `role_type=10000` 表示管理员/创建者 | `unclear` | `rejected` | mock 引文取自 passage 开头，与论断不相关，被相关性守卫拒绝（守卫按设计工作） |
| 银行章程 | 董事长为本行的法定代表人 | `unclear` | `rejected` | **下游于 46,675 字大块**：引文取开头 80 字，必然无关 |
| 银行章程 | 注册资本为人民币 21,142,984,272 元 | `qualify` | `working_hypothesis` | 同源自证正确降级 |
| 小米年报 | 智能手机业务收入 1,864 亿元 | `unclear` | — | 无可读证据，0 命中 |
| 小说 | 钟会与姜维入府时，邓艾父子已被缚 | `qualify` | `working_hypothesis` | 同源自证正确降级 |

> 说明：四份双写调用均由 mock 模型返回同一句固定文本，因此 `qualify` / `working_hypothesis` 反映的是**证据链判定**而非模型真实改写质量。用整句当检索词时另有 3 例「No local evidence passages were found」，这是 FTS 关键词检索的正常行为，改用关键词后均可命中，见建议 P2-1。

### 2.2 证据库健康检查（只读）

扫描 212 个 passage、3 张卡片，报出 7 项问题：

- 重复片段 4 组（含核验包导入库与原库的完全重复）；
- 同源自证 2/3（66.7%）；
- 失效 1、无来源 1——这两项来自核验包回放后引文不匹配的卡片，来源被写成 `bundle://missing`，措辞容易误读为「原文件被删」，见建议 P1-4。

---

## 3. 分文稿发现

### 3.1 需求文档 MD：结构化语义丢失

原文有 `#` 一级标题、`##`/`###` 多级标题、表格和围栏代码块。导入后正文里标题是字面文本 `# Agent + 知识库 系统开发需求文档`，表格变成逐行文字，代码块变成一串 `<code>` 行内片段。检索本身不受影响（`role_type 10000` 命中 5 条），但**写作台看到的不是原文档结构，导出 DOCX 也没有标题层级和表格**（导出 135 段、0 表格）。

### 3.2 银行章程 MD：切块失效引发连锁误判

`src/tools/registry.ts` 的 `chunkText` 先把文本按空行切成 block，再逐 block 累加。章程由 PDF 提取而来，全文没有空行，因此只有 **1 个 46,675 字的 block**。循环里只有「buffer 已有内容且新 block 超长」时才进入按句切分分支；第一个超长 block 因为 buffer 为空，直接整体写入，循环结束一 `flush()` 了事。

后果链：1 个大 passage → 检索「法定代表人」只有 1 条命中 → mock 引文只能取 passage 开头 → claim/quote 相关性守卫判定无关 → 正确论断被 `rejected`。同类文本（法规、制度、扫描件转文字、无空行长文）都会中招。

此外正文里夹杂独立页码行（`1`、`2`）和目录点线，这些也被索引进证据，会稀释检索精度。

### 3.3 小米年报 PDF：乱码被当成有效证据

用 PyMuPDF（`extract_pdf.py` 与实测脚本同一套）抽取的样本：

```
[PAGE 2] 㛮⸶⹨⟳␌灭劳㕉⎌ᷯ 㕉䈊灮ⶴ㕾㛮℮⎺䵴䪛 www.mi.com ...
```

取样前 20,000 字，`rare`（Ext-A / 符号区）占 63.88%，常用汉字仅 36.12%。系统没有任何「文本质量异常」判断，照常建索引 164 个 passage、生成 300 KB 正文和 265 KB DOCX。检索「智能手机 收入」0 命中，但「小米 2025 年报」返回 16 条命中——很可能只是命中 `2025`、`www.mi.com` 等残留可读片段。**有命中但不可读，比明确报错更危险**。

补充约束：年报是繁体，而项目只装了 `@tesseract.js-data/chi_sim`（简体），现有图片 OCR 语言包也不匹配。

### 3.4 小说 DOCX：脱敏覆盖不足

`15822299116` 被正确替换为 `[手机号已脱敏]`；但封面上的 `冯国政`、`3015207252`、`化工学院` 原样进入正文和导出。现有规则只覆盖手机号、证件号、银行卡、邮箱，以及带「先生/女士/同志」后缀的姓名。文学稿、内部材料里的姓名/学号/机构通常需要一起处理。

另外 224 个原始段落里有大量空段，导入后正文 198 个 `<p>`、`（序）`/`（五）` 等分节标记未被识别为标题，只能作为普通段落检索。

---

## 4. 优化建议清单

### P0 — 影响证据可信度，建议立即修

**P0-1 修复单一超长 block 不切分**
- 位置：`src/tools/registry.ts` `chunkText`，约 305–329 行。
- 修法：在 `for (const block of blocks)` 开始时，若 `buffer` 为空且 `block.text.length > size`，直接按 `findSentenceCut` 切成多片入 `chunks`，再 `continue`；不要依赖「buffer 已有内容」的条件。补一条回归测试：整篇无空行、40,000 字、含「第X条」编号的文本，应产出 >20 个 passage。
- 预期：章程从 1 → 约 60–80 个 passage，法定代表人论断不再被误拒。

**P0-2 乱码文本层检测与 OCR 回退**
- 位置：`scripts/python/extract_pdf.py`（在返回 JSON 里加 `garbled` / `readableRatio`）、`src/pdf.ts`（透传字段）、`src/tools/registry.ts` 的 `import_pdf`（质量不达标时拒绝建索引并给出明确提示）。
- 判据：常用汉字占比 < 0.5 或符号/Ext-A 占比 > 0.3 即判为不可读。
- 回退：对不可读页渲染成图片走 OCR；需新增 `chi_tra` 语言包（繁体年报），并支持只选页范围，避免 415 页全量 OCR。
- 底线：**宁可提示「此 PDF 文本层不可读，未建立索引」，也不要静默产出乱码证据**。

### P1 — 提升保真与治理

**P1-1 Markdown 结构化导入**：`src/importer.ts` 的 `paragraphize` / `paragraphsToHtml` 目前只处理空行和行内标记。增加 Markdown 块级解析：ATX 标题 → `<h1>`–`<h4>`，GFM 表格 → `<table>`，围栏代码 → `<pre><code>`，列表与引用块 → `<ul>/<ol>/<blockquote>`；同时保留原文 offset 供证据回验。需求文档将直接受益。

**P1-2 硬换行合并与噪声行过滤**：针对 PDF 转出的文本，按「行尾是否句末标点 / 下行是否以 `第X条`、章节号开头」合并软换行；过滤独立页码行和纯点线目录行。建议在 `paragraphize` 前加一个可选归一化步骤，只对 `kind === 'pdf'` 或用文件来源标记开启，避免误伤正常文本。

**P1-3 脱敏规则扩展**：新增用户自定义词典（姓名、学号、客户名）和 8–12 位学号/工号模式、机构分支模式；保持默认关闭、全程本地。文档里已说明「规则脱敏不能替代保密审查」，这条边界继续保留。

**P1-4 核验包回放的来源语义**：`import_verification_bundle` 在引文验证失败时仍把 `source_path` 写成 `bundle://missing`，审计因此报「来源文档已被删除」。改为始终写入重建后的 passage path，并新增 `citationInvalid` 标记；审计文案区分「引文不匹配」与「来源缺失」。

### P2 — 体验与边界

**P2-1 论断检索词自动提炼**：`verify_claim` 把整句直接当 FTS 查询时，6 例中 3 例 0 命中。前端可提示「用关键词检索」，或在服务端抽 2–6 个关键词做兜底检索；不要改变 `passageIds` 优先的既有语义。

**P2-2 标记派生库为不可独立佐证**：核验包导入库中的 passage 与原库完全重复，分级检索里显示为普通 `general` 命中。建议给派生库加 `derived` 标记，在分级结果里显示为「派生／不可独立佐证」，避免被当成第二来源。

**P2-3 长文档写作台负载策略**：415 页 PDF 生成 425 段正文。建议对「仅作参考、不打算改写」的文档提供「只索引不载入正文」导入选项，减少编辑器负担。

**P2-4 mock 模型按指令返回不同文本**：四份双写返回同一句，影响演示观感。给 `scripts/mock-model-server.ts` 加几种按 instruction 关键词分支的固定文本即可，与产品逻辑无关。

---

## 5. 已验证结论与边界

**已验证**
- 四类文件（MD / PDF / DOCX / 硬换行 OCR 文本）均成功导入、建库、导出，无异常终止。
- 分级检索、同源自证降级、认知状态、只读审计、核验包回放、双写审计日志、token 账本、DOCX 导出（含脱敏）都实际生效。
- 同源自证场景没有出现「原文核验原文」的假绿。
- 手机号脱敏生效，姓名/学号未覆盖。

**未验证 / 注意**
- 使用 mock 模型，未验证真实云端或本地大模型的改写与引文挑选质量；`rejected` 案例部分是 mock 固定取 passage 开头所致，相关性守卫本身按设计工作。
- 联网核查、外部 MCP、SAG 实时检索本次未开启。
- 繁体 OCR 回退尚未实现，因此小米年报目前**只能确认不可用**，未验证 OCR 后的可用程度。
- 本次未改动产品代码；P0/P1 修复需另行执行。

---

## 6. 产物

- 原始结果：`.tmp-four-docs/four-result.json`
- 运行日志：`.tmp-four-docs/run.log`、`.tmp-four-docs/run.err`
- 导出 DOCX：`.tmp-four-docs/export-requirements.docx`、`export-charter.docx`、`export-xiaomi.docx`、`export-novel.docx`（小说为脱敏导出）
- 实测脚本：`.tmp-four-docs/verify-four.mjs`

---

## 7. 修复后复验（2026-12-07 09:55 GMT+8）

第 4 节全部 10 项建议已落地并通过复验。环境：`127.0.0.1:5192` + mock 模型 `5203`，全新数据目录 `.tmp-four-docs/data-fixed`，结果见 `.tmp-four-docs/fixed/four-result.json`。

| 项目 | 修复前 | 修复后 | 结论 |
|---|---|---|---|
| 银行章程切块 | 1 个 46,675 字 passage | **74 个 passage**；「法定代表人」3 命中、「股东大会 表决」16 命中 | P0-1 已修；两句核验均降级为 `qualify / working_hypothesis`（同源自证） |
| 小米年报 | 164 个乱码 passage，假命中 16 条 | 导入直接拒绝：`常用字符占比 0.5024，乱码占比 0.4976`，**未建立索引** | P0-2 已修；乱码不再静默变成证据 |
| 需求文档结构 | 0 标题 / 0 表格 | **H1 1、H2 16、H3 37、表格 14**；检索命中 16/6/16 | P1-1、P2-1 已修；长句核验改走关键词兜底 |
| 小说脱敏 | 手机号消失，姓名/学号/机构仍在 | 导出中手机号、姓名、学号、机构关键词**全部消失**，命中 16 处脱敏标记 | P1-3 已修；自定义词表在导出面板输入 |
| 核验包回放 | 3 张卡片中 2 张同源自证；失败卡片来源写成 `bundle://missing` | 失败卡片保留重建 passage 路径 + `citationInvalid`，审计文案区分引文不匹配/来源缺失；派生库标「派生」 | P1-4、P2-2 已修 |
| 长文加载 | 415 页 PDF 全量正文进编辑器 | 批量导入新增「只索引不载入正文」 | P2-3 已修 |
| mock 演示 | 4 次双写同一句话 | 按指令关键词返回压缩/扩写/公文/续写四类文本 | P2-4 已修 |

复验链路账本：16 次模型调用、42,137 token（双写 6 次 / 21,269 token），双写审计 6 条；三份可导入文稿全流程无失败步骤。剩余边界未变：真实模型质量、繁体 OCR 实际识别率、联网与外部 MCP 均未在本轮验证；繁体语言包 `@tesseract.js-data/chi_tra` 已随 `import_pdf` 的 `ocrPages`/`ocrLanguage` 提供本地入口，但小米年报本次走的是「拒绝索引」而非 OCR 回放。

全量工程验证：`build`、`typecheck:web`、`test`（25 文件 / **146 passed**）、`smoke`、`build:web`、`typecheck:addin`、`build:addin` 全部通过，`npm audit` 0 漏洞。

---

## 8. 全量修复后再次实测（2026-12-07 10:12 GMT+8）

> 代码基线：`dfa5cb0`（含第 7 节全部修复 + Bing 联网层 + MCP 测试端点修复）。
> 环境：Web `127.0.0.1:5195`，mock 模型 `127.0.0.1:5205`，全新数据目录 `.tmp-four-docs/data-retest`。
> 脚本：`.tmp-four-docs/verify-four-retest.mjs`；诊断：`.tmp-four-docs/diagnose-retest.mjs`；结果：`.tmp-four-docs/retest/four-result.json`、`diagnose.json`。
> 本节同样**未改动产品代码**，只修正了实测脚本读取审计字段的路径。

### 8.1 四份文稿结果

| 文稿 | 导入 | passage | 正文结构 | 核验 | 导出 |
|---|---|---:|---|---|---|
| 需求文档 MD | 通过 | 31 | H1 1 / H2 16 / H3 37 / 表格 14 | 2 条均 `unclear`（引文 `---` 被回验拒绝） | 30,527 B，14 张表 |
| 银行章程 MD | 通过 | 74 | 44,953 字符（4 段），0 标题 | 2 条 `qualify / working_hypothesis`，但引文与论断弱相关 | 47,658 B |
| 小米年报 PDF | **默认拒绝索引** | — | 常用字符 0.5024 / 乱码 0.4976 | 无证据，不生成卡片 | — |
| 章回小说 DOCX | 通过 | 15 | 198 段，无标题 | 1 条 `qualify / working_hypothesis` | 25,638 B，脱敏命中 16 处 |

全链路无失败步骤；模型账本 8 次调用 / 20,003 token，缓存 5 条、0 命中，双写审计 3 条。小说导出中手机号、姓名、学号、机构关键词均消失。

### 8.2 新发现（按严重度）

**A. 核验包回放卡片仍全部落到 `bundle://missing`（P0）**
诊断确认 3 张回放卡片的 `source_path` 都是 `bundle://missing`，审计同时报 `unsourced=3`、`stale=3`——回放出来的证据按产品自己的规则「不得作为结论依据」，等于核验包回放不可用。根因在 `import_verification_bundle`：重建的原文路径是 `bundle://<stamp>/<id>.txt`，而 `historicalCards` 携带的是导出时的原文件路径，用 `pointers.find(p => p.path === c.source_path)` 必然找不到，于是走回退值。第 7 节的 P1-4 只覆盖了「引文不匹配」分支，没覆盖这里。

**B. 引文与论断弱相关仍被接受（P0）**
章程「董事长为本行的法定代表人」和「注册资本为 21,142,984,272 元」，两条卡片引文都是 `本行于1996年1月29日在北京市工商行政管理局`；小说「邓艾父子已被缚」的引文是 `司马昭见了邓艾表章，大怒…`。三条均 `quoteExact=true` 且判 `qualify`，审计 `lowRelevance=[]`。引文确实在命中的 passage 里（章程 passage 42 同时包含第八条、第十条），但模型挑的是 passage 开头，相关性阈值 0.08 没有拦住。这会产生「有出处、但出处不支持论断」的卡片，比没有卡片更容易误导。

**C. OCR 兜底对英文年报无效（P1）**
显式指定 `ocrPages: "1"`、`ocrLanguage: "chi_sim"` 后仍被拒：`OCR 后文本仍不可读（常用字符占比 0.5038，乱码占比 0.4962）`。两处原因：`import_pdf` 的 `ocrLanguage` 只允许 `chi_sim/chi_tra`，没有 `eng`；可读性判据只统计常用汉字，英文年报即使识别正确也会被判乱码。

**D. passage 结构与写作台正文结构脱节（P1）**
章程 passage 的 `heading` 全部是书名《示范银行股份有限公司章程》，正文里的「第八条 / 第十条」没进标题字段；需求文档 passage 文本仍带 `---`、`##` 等 Markdown 标记。写作台 HTML 结构是对的（H1/H2/H3/表格齐全），但检索命中与引文展示用的是另一套带标记的粗切文本，两套表示不统一。章程 44,953 字符只合成 4 个 `<p>`，长文编辑体验差。

**E. 审计重复噪声（P1）**
全库只读审计发现 3 组 `similarity=1.0`：需求文档 15/123、31/32，章程 74/107。其中 31/32 是同一附录被切成两块，15/123 与 74/107 是派生库副本与源库重复。后者不应报为「重复证据」，应标记为「派生副本」。

**F. mock 模型固定返回 `---` 作为引文（P2）**
需求文档两条核验被拒的原因是 `{"passageId":6,"quote":"---","reason":"quote does not appear in the source passage"}`——服务端守卫正确工作，是测试夹具失真，影响演示与回归判断。

### 8.3 优化建议

| 优先级 | 建议 | 具体落点 | 验收标准 |
|---|---|---|---|
| P0 | 核验包回放回填来源路径 | `import_verification_bundle` 建立 `原路径 → bundle:// 路径` 映射；历史卡片优先用重建路径；`sourceMissing` 与 `citationInvalid` 分开 | 回放卡片不再出现 `bundle://missing`，审计 `unsourced=0` |
| P0 | 收紧引文相关性 | `LOW_RELEVANCE_THRESHOLD` 提至 0.15–0.20；增加数字/专名一致性检查（论断含数字而引文无同数字则拒）；引文应落在论断关键词附近 | 8.2-B 三条不再生成 `qualify` 卡片；审计 `lowRelevance` 能捕获 |
| P1 | OCR 支持英文与语言自适应 | 引入 `@tesseract.js-data/eng`；按语言分支质量判据（英文按可打印词率），按文档检测主语言 | 小米年报第 1 页 OCR 后可建立索引且不报乱码 |
| P1 | 统一 passage 与正文结构 | `chunkText` 复用 `importer` 的结构化结果，剥离 Markdown 标记，用真实章节标题作 heading；长文按段落/条目切 `<p>` | 章程 heading 出现「第八条」等；需求文档 passage 不含 `---`/`##` |
| P1 | 审计排除派生副本 | `audit_library` 跳过 derived 库与源库的跨库重复，单独列「派生副本」提示 | 重复组从 3 降到 1（31/32 真重复） |
| P2 | 修正 mock 引文与缓存复测 | mock 从传入 passage 取前 40 字作引文；同一 claim 连续调用两次验证缓存命中 | 需求文档两条核验生成卡片；缓存 `hits>0` |

### 8.4 本轮确认有效的部分

- 默认拒绝小米年报索引、同源自证一律降级 `qualify / working_hypothesis`、脱敏导出、Markdown 结构保真、分层检索 tiers 统计、双写审计日志，均按预期工作。
- 服务端引文回验不是摆设：`quote="---"` 被真实拒绝并判 `unclear`，没有因为 mock 声称「原文支持」就放行。
- 小说导出脱敏命中 16 处；需求文档导出保留 14 张表格。
- 未验证边界不变：真实云端/本地大模型、真实 OCR 识别率（英文）、联网与外部 MCP 的中文长查询相关性。

---

## 9. 六项优化建议全部实施与复验（2026-12-07 10:40 GMT+8）

> 用户确认「全部同意」后实施。环境：Web `5201`、mock 模型 `5208`，全新数据目录 `.tmp-four-docs/data-final4`；脚本 `.tmp-four-docs/verify-four-final.mjs`，结果 `.tmp-four-docs/final/four-result.json`。
> 本节**改动了产品代码**，改动后四份文稿全链路重新跑通。

| 建议 | 实施落点 | 复验结果 |
|---|---|---|
| P0-1 核验包回放 | 导出时自动把历史卡片引用的 passage 纳入 evidence 并写真实 `passageId`/`sourcePath`；回放按 id 或原路径双路锚定；`bundle://` 来源不再按磁盘文件判 stale/unsourced | 回放卡片 verdict 全部 `support`；审计 `stale=0`、`unsourced=0`；新增回归测试 1 项 |
| P0-2 引文相关性 | 阈值 0.08 → 0.18；新增 `claimQuoteAlignment`，要求引文包含论断关键数字与结尾结论词；审计复用同一判据 | 章程两条引文变为「第十条 董事长为本行的法定代表人」「第八条 本行注册资本为…」；小说引文变为「钟会与姜维入府，见邓艾父子已被缚…」；`lowRelevance` 判据生效 |
| P1-1 OCR 英文与自适应 | 安装 `@tesseract.js-data/eng`；`ocrLanguage` 支持 `chi_sim/chi_tra/eng` 且可省略自动检测；指定 `ocrPages` 时只索引这些页 | 小米年报第 1 页自动识别为 `chi_tra`，可读率 **0.9583**，成功建立 1 页索引；Three language packs 回归测试通过 |
| P1-2 passage 与正文结构统一 | `looksLikeMarkdown` 改为结构计数阈值；无 Markdown 的 .md 走 `paragraphizePlainText` 按条款切段；`chunkText` 剥离 `---`/`##` 标记并用「第X条/第X章」作 heading | 章程正文 **4 → 265 段**、H3 标题 40 个；检索 heading 从统一书名变为「第五条 / 第一章 / 第四章」；需求文档 passage 不再带 `---`/`##` |
| P1-3 派生副本单列 | 审计 SQL 带出 `libraries.derived`，跨库重合且一侧派生时写入 `issues.derivedCopies`，不计入 `duplicates` | 三份可导入文稿 `duplicateGroups=0`；派生副本分别为 0 / 2 / 4 条单列 |
| P2-1 mock 引文与缓存 | mock 从 evidence 块挑与论断最相关、且含关键数字的逐字句；双写改用逐字回验（选区不是论断，不套断言级对齐）；复测脚本加重复核验 | 三份文稿双写均 `qualify` 且各生成 1 张卡片；缓存 `entries=5, hits=6`；需求文档首条核验生成卡片 |

复验账本：8 次模型调用 / 19,271 token，缓存 5 条命中 6 次，双写审计 3 条，四份文稿无失败步骤（小米年报按设计拒绝默认导入并走 OCR 兜底）。

**遗留与边界**
- 需求文档第二条 `role_type=10000` 仍为 `unclear`：mock 挑到的引文缺关键数字，服务端守卫按新规则正确拒绝。这是守卫生效的证明，不是漏判；真实模型若挑中附录 B 表格行即可通过。
- 本机 vitest 默认 fork worker 偶发 `Timeout waiting for worker to respond`（资源竞争），用 `npx vitest run --root . --maxWorkers=2` 可稳定通过；与产品代码无关。
- 最终工程验证：build、typecheck:web、**153 tests / 25 files**（`--maxWorkers=2`）、smoke、build:web、typecheck:addin、build:addin 全过，`npm audit` 0 漏洞。

---

## 10. 最新代码回归实测与优化建议（2026-12-07 11:19 GMT+8）

> 代码基线：`fc5003d`（含第 4.1 节顶栏样式修复与全功能实测修复）。
> 环境：Web `127.0.0.1:5210`，mock 模型 `127.0.0.1:5211`，全新数据目录 `.tmp-four-docs/data-latest`。
> 脚本：`.tmp-four-docs/verify-four-latest.mjs`；结果：`.tmp-four-docs/final-latest/four-result.json`；导出核验：`.tmp-four-docs/check-latest-exports.mjs`。
> 本节**只实测并给建议，未改动产品代码**。

### 10.1 四份文稿结果

| 文稿 | 导入 | passage / 正文结构 | 核验与卡片 | 导出 |
|---|---|---|---|---|
| Agent知识库开发需求文档.md | 通过 | 31 passage；H1 1 / H2 16 / H3 37 / 表格 14，30 个 `<p>` | 2 条：1 条 `qualify / working_hypothesis`（同源自证），1 条 `unclear / rejected`（守卫指出「论断中的数字 10000 未出现在引文」） | 30,765 B，14 张表格 |
| 《示范银行股份有限公司章程》_脱敏.md | 通过 | 74 passage；265 段、H3 40；引文能命中「第十条」「第八条」 | 2 条均 `qualify / working_hypothesis`，引文正确但 **heading 显示为「第五条」** | 49,875 B |
| Xiaomi 2025 AR_c.pdf | 默认拒绝索引（乱码防护生效） | OCR 兜底：第 1 页自动识别 `chi_tra`，`readableRatio=0.9583`，1 个 passage | 无失败卡片；OCR 警示保留 | 不导出 |
| 《七星宝刀》.docx | 通过 | 17 passage；198 段 | 1 条 `qualify / working_hypothesis`，引文为「钟会与姜维入府，见邓艾父子已被缚…」 | 25,685 B；手机号 / 学号 / 自定义词全部消失，标记 9 + 2 + 2 处 |

全链路无异常终止。Xiaomi 的 1 个 `failedStep` 是设计内的默认导入拒绝，随后 OCR 路径成功。账本：8 次模型调用 / 20,156 token，缓存 5 条命中 6 次，双写审计 3 条；核验包回放 `stale=0 / unsourced=0`。

### 10.2 新发现（按严重度）

**A. 核验包回放把同源自证「洗」成 `verified_fact`（P0）**

这是本轮最重要的问题。同一论断、同一引文，从当前稿件导出核验包再导入回同一草稿，卡片从 `qualify / working_hypothesis / selfReference=true` 变成 `support / verified_fact / selfReference=false`：

| 草稿 | 原卡片 | 回放卡片 |
|---|---|---|
| 需求文档 | #1 `qualify`，同源自证 | #2 `support / verified_fact`，`selfReference=false` |
| 银行章程 | #4、#5 `qualify`，同源自证 | #6、#7 `support / verified_fact`，`selfReference=false` |
| 小说 | #9 `qualify`，同源自证 | #10 `support / verified_fact`，`selfReference=false` |

根因在 `import_verification_bundle`：回放时把原文重建到派生库 `bundle://...`，机械回验引文后直接写 `verdict='support'`；重建 passage 不继承原包的 `draftId / sourceHash / selfReference`，`addEvidenceCard` 又没有写入 `self_reference`。回放后审计仍漏判：草稿 1 的 `selfReference.cardIds` 是 `[1,3]`，不含回放卡 #2。更矛盾的是回放卡 `conditions` 写着「未经过模型语义判断，需人工复核」，状态却是 `verified_fact`。

**B. 证据卡 heading 与引文条款不符（P1）**

章程 passage 43 的 `heading=第五条`，但该 passage 实际包含第五条至第十二条。核验「董事长为本行的法定代表人」时，引文是「第十条 董事长为本行的法定代表人。」，卡片来源标题却显示「第五条」。heading 取的是 passage 内第一个条款号，而不是引文所在条款，容易让人按错误条款回查原文。

**C. 派生副本混入通用库检索计数（P1）**

核验包回放后，`tiers=project,general` 检索「注册资本 21,142,984,272」得到 `project=8 / general=8`；general 命中的 8 条 `derived=true`、`independent=false`、`tierLabel=派生／不可独立佐证`，本质是同一批 passage 的副本。虽然 UI 有派生标签，但计数与排序没有把派生副本单列，用户会误以为通用库也有 8 条独立证据。

**D. passage 与引文仍保留行内 Markdown 标记（P2）**

需求文档卡片引文为：`系统必须同时支持三种知识库形态，对应 IMA 的 \`KnowledgeBaseType\` 枚举：**本地（MINE）/`。`cleanChunkText` 只剥离了行首 `#`、`---` 等块级标记，未处理反引号、`**` 等行内标记。结果虽能通过逐字回验，但展示脏、且真实模型若输出清洗后的引文会被误拒。

**E. OCR 质量判据在小样本上偏乐观（P2）**

小米年报第 1 页 OCR 仅 133 字符，质量样本 72 字符，`readableRatio=0.9583` 被判可读；但 heading 中「1810」被识别成「81810」。短样本比例不足以支撑「可引用」结论，应增加最小字符数与人工复核标记。

**F. 已知边界（非缺陷）**

需求文档 `role_type=10000` 仍为 `unclear`：mock 挑中的引文缺关键数字，服务端守卫按设计拒绝。真实模型若挑中附录 B 对应表格行即可通过，这属于 mock 夹具能力上限，不是守卫误判。

### 10.3 优化建议

| 优先级 | 建议 | 具体落点 | 验收标准 |
|---|---|---|---|
| **P0** | 核验包回放不得提升证据等级 | `import_verification_bundle` 读取包的 `draftId / sourceHash`；若与当前草稿相同，或引文命中该草稿已有同源自证卡片，则回放卡强制 `self_reference=1`、`verdict=qualify`、`epistemic_status=working_hypothesis`；`conditions` 与状态不得矛盾 | 本轮 A 表三组回放卡全部保持 `qualify`；回放后审计 `selfReference.cardIds` 包含回放卡 |
| P1 | 证据卡来源标题按引文所在条款定位 | 在 `validateCitations` / 卡片落库前，若 quote 含「第X条 / 第X章」，用该标识覆盖 `sourceHeading`；或按条款边界进一步切分 passage | 章程两条卡片 heading 分别为「第十条」「第八条」，不再显示「第五条」 |
| P1 | 派生副本单列，不混入通用库 | `search_tiered` 按 `derived` 分组：`counts` 增加 `derived` 字段，general 计数只算独立副本；UI 默认折叠派生命中 | 「注册资本」检索显示 `project=8 / general=0 / derived=8`，不再误读为 16 条独立证据 |
| P2 | 清洗行内 Markdown 标记 | `cleanChunkText` 去除反引号、`**`、`*` 等行内标记，保留纯文本；沿用 `rawLength` 维护原始偏移 | 需求文档卡片引文不再出现反引号与 `**`；原文切片清洗后仍与 passage 完全一致 |
| P2 | OCR 短样本降权 | `textQuality` 增加 `totalChars` 下限（如 200）；低于下限只标「预览／需人工复核」，不自动进入可引用证据 | 小米年报第 1 页仍可查看，但卡片状态为 `qualify` 且提示样本过短；误识「81810」被显式标注 |

### 10.4 本轮确认有效的部分

- Markdown 结构化保真：需求文档 14 张表、H1/H2/H3 齐全，导出 DOCX 仍保留 14 张表。
- 章程长文切块与条款守卫：74 passage，两条论断都挑中正确条款的逐字句；数字守卫拦下 `role_type=10000` 的弱引文。
- 乱码防护与 OCR 兜底：年报默认拒绝索引，显式 OCR 后自动识别 `chi_tra`，不再静默建立假证据。
- 脱敏导出：手机号、学号、自定义词在小说 DOCX 中全部消失。
- 本地优先级与缓存：项目库命中优先、派生副本被标记、缓存 5 条命中 6 次、双写审计 3 条完整。
- 核验包回放不再出现 `stale / unsourced`，但证据等级提升问题见 10.2-A。

**未验证边界**：仍是 mock 模型而非真实云/本地大模型；联网核查、外部 MCP、真实 Word 插件交互本轮未开启。

---

## 11. 五项修复后的真实模型复验（2026-12-07 11:46 GMT+8）

> 代码基线：第 10 节 5 项修复 + 本轮真实模型适配修复（工作区未提交）。
> 模型：与 WorkBuddy 相同的 `deepseek-flash`（DeepSeek-V4.1-Flash）。配置来自 `~/.workbuddy/models.json`，写入被 Git 忽略的 `.tmp-real-model/data4/model.json`，API Key 未进入仓库、未写入报告。
> 端点：OpenAI-compatible `https://api.deepseek.com/v1/chat/completions`；`reasoningEffort=low`；联网核查、外部 MCP 仍关闭。
> 脚本：`.tmp-four-docs/verify-four-real4.mjs`；结果：`.tmp-real-model/final-real4/four-result.json`。

### 11.1 第 10 节五项建议的落地与验收

| 建议 | 修复落点 | 真实模型复验结果 |
|---|---|---|
| P0 核验包回放不得提权 | 导出包携带 `draftId/sourceHash/selfReference`；回放继承草稿身份，同草稿强制 `qualify / working_hypothesis`，审计识别回放卡 | 三份可导出文稿回放 2 / 2 / 1 张卡，verdict **全部 `qualify`**；需求文档审计 `selfReference.cardIds=[1,2]` 已含回放卡；`stale=0`、`unsourced=0` |
| P1 heading 按引文条款覆盖 | 卡片落库时用引文内「第X条 / 第X章」覆盖 `sourceHeading` | 章程两张卡 heading 分别为 **「第十条」「第八条」**，不再是「第五条」 |
| P1 派生副本单列 | `search_tiered` 返回独立 `derived` 组与 `counts.derived`，UI 分组展示 | 「注册资本」检索 `project=8 / general=0 / derived=8`；小说同类查询为 `project=8 / general=8 / derived=8`，派生副本不再混入独立证据计数 |
| P2 清洗行内 Markdown | `cleanChunkText` 去反引号、`**` 等行内标记，并用 `rawLength` 维护原始偏移 | 需求文档卡片引文为「对应 IMA 的 KnowledgeBaseType 枚举：本地（M…）」，`literalBold=false`；表格 14 张保持不变 |
| P2 OCR 短样本降权 | passage 增加 `previewOnly`；低字符样本只标「预览／需人工复核」，核验强制 `qualify` | 小米年报第 1 页仍可查看，警示写明「样本仅 72 字符（低于 200）…核验卡片会强制 qualify」，并提示长数字可能多识一位 |

### 11.2 四份文稿真实模型结果

| 文稿 | 导入 / 结构 | 核验 | 双写 | 导出 |
|---|---|---|---|---|
| 需求文档 MD | 31 passage；H1 1 / H2 16 / H3 37 / 表 14；无行内 Markdown 残留 | 第一条 `qualify`，2 张卡且均为同源自证；第二条 `unclear`，0 卡——真实模型也只找到「本地库 role_type=10000 为创建者」，未越界断言共享库角色 | `qualify / working_hypothesis`，1 张卡 | 30,674 B，14 张表 |
| 银行章程 MD | 74 passage；265 段、H3 40 | 两条均 `qualify`，heading 为第十条 / 第八条，引文逐字准确 | `qualify / working_hypothesis`，1 张卡 | 50,022 B |
| 小米年报 PDF | 默认导入按乱码防护拒绝；OCR 第 1 页 1 个 passage，标记预览 | 未生成卡片（按设计，短样本不得当可引用证据） | 未运行 | 不导出 |
| 《七星宝刀》DOCX | 17 passage；198 段 | 1 条 `qualify`，引文「钟会与姜维入府，见邓艾父子已被缚」 | 重试后成功，`qualify`，1 张卡 | 25,723 B；手机号 / 学号 / 自定义词全部消失，标记 9 / 2 / 2 处 |

四份文稿**无异常失败步骤**（小米的 `import failedStep` 是设计内拒绝）。账本：8 次真实模型调用 / 20,345 token（核验 10,454 / 双写 9,891），缓存 5 条命中 6 次，双写审计 3 条。

### 11.3 仅真实模型暴露并已修复的问题

**推理模型把 `max_tokens` 吃光导致双写空响应。** 首轮真实运行时，小说双写返回 `Model returned an empty response`。调试日志显示 `finish_reason=length`、`completion_tokens=500` 且全部计为 `reasoning_tokens`，正文 `content=""`：不是网络错误，也不是提示词问题。修复：

1. `AppConfig.model.reasoningEffort` / `MODEL_REASONING_EFFORT` 可配置，请求中发送 `reasoning.effort`；供应商不支持时自动去掉该字段重试。
2. 对 `finish_reason=length` 统一按「截断」处理，**先于空内容判断**，自动加倍 `max_tokens` 重试（上限 4,000）；reasoning 吃光预算的空响应因此也能恢复。
3. 新增 3 项回归测试，本地 mock 覆盖「reasoning 字段不支持」「截断后加倍预算」「空正文但截断」三条路径。

修复后小说双写成功：`qualify / working_hypothesis`，1 张证据卡。

### 11.4 复验与边界

- 工程复验：**161 tests / 26 files**、`build`、`typecheck:web`、`smoke`、双 Agent smoke、`test:full` **143/143**、`npm audit` 0 漏洞，全部通过。
- 需求文档 `role_type=10000` 在真实模型下仍为 `unclear`：证据只说明本地库该值为「创建者」，附录 B 未给角色含义；守卫拒绝越界推断，属于正确行为。
- 本轮仍未开启联网核查、外部 MCP 与真实 Word 插件交互；模型输出质量以可回验、不提权、不越界为验收标准，不做文学性主观评分。
- API Key 仅保存在被 Git 忽略的 `.tmp-real-model/data*/model.json`；代码、报告与提交记录中均不含明文。
