# 外部 MCP 检索能力系统升级（P0/P1 + 基准/印证/降级/健康度）

> 结论先行：**外部片段从「追加在本地结果尾部、随便就被截掉」变成「与本地通道一起参与 RRF 融合」，并且核验门控开始排除自引稿。** 三条互为前提的改动缺一不可，单独任何一条都修不好「0 张外部卡片」。在此之上补齐了回归护栏（A）、跨源印证（B）、零命中降级与能力过期重探（C）、健康度持久化（D）。

## 1. 问题：一次 0 命中事故的四层根因

以「景元四年，魏元帝以钟会为征西大将军」为例（SAG 有《三国演义》原文，作者稿是改编文本），改前实测：三条断言全部 `qualify`、**0 张 MCP 卡片**、理由「本稿自引」，MCP 一次未被查询。

| 层 | 现象 | 根因 |
|---|---|---|
| 触发 | 外部源从未被调用 | 门控规则 `found >= enough` 只数总命中，自引稿永远命中 3 条 → 外部永远不问 |
| 规划 | 整句当查询发出 | 26 字中文长句对关键词引擎是一个巨大 token，返回噪声或空 |
| 打分 | 命中了也被丢 | 源不返回 score，融合阶段无法给外部片段排序；用整句做门槛时，窄查询的命中覆盖度必然不足 |
| 融合 | 命中进不了窗口 | 12 条指针窗口里，自引段落在 4 个本地列表各得分，外部片段只在一个列表 → 被完全挤出 |

## 2. 六阶段实现

| 阶段 | 文件 | 做法 |
|---|---|---|
| 能力探测 | `src/mcp/probe.ts` | 从 `inputSchema.properties` 推断 query/limit/scope 参数名（兼容 `topK`/`top_k`/`top-k`），按配置指纹缓存并持久化到 `mcp_sources.capabilities`；operator 的 `default_args` 永不被生成参数覆盖 |
| 查询规划 | `src/mcp/plan.ts` | ≤16 字且单子句且无顿号逗号 → 按字面查询；否则专名**两两成对**分别查询（实测 4 词→1 命中、3 词→2、2 词→4，召回随词数近线性下降），多子句再补一条分句查询 |
| 并发扇出 | `src/mcp-bridge.ts` | `Promise.allSettled` 并发多查询，单次调用预算 `max(800, timeout*0.6)`；`allocateQueryBudget` 控制**跨源总预算 8 次**，每源至少 1 次 |
| 结果规整 | `src/mcp/normalize.ts` | 清洗 `</p><p>`/`<br/>`/实体、去 `\\?\` 前缀、生成定位符 `第116回 · L1230-L1260`；`snippetKey`（同文不同位置算不同证据）+ `textFingerprint`（同一段话跨源合并） |
| 打分归一 | `src/mcp/score.ts` | `coverageScore` 按词长加权（上限 8），无词返回中性 0.5，默认门槛 `0.2`；剔除「整条断言当专名」的伪词 |
| 融合与门控 | `src/tools/retrieval.ts` | 每源一条 `RankedList` 参与 RRF；层级权重 `1 - 0.02*rank`；门控改为「排除自引的独立覆盖不足 **或** 长断言」；`RESERVED_EXTERNAL_POINTERS = 4` 保留位 |

### 2.1 双分数：保留与排序必须分开

窄查询命中之后，若仍用**整条断言**的覆盖度做保留判定，几次「命中被判死」都会发生。因此：

- **保留**用「本次执行查询」的覆盖度 vs 门槛；
- **排序**用「整条断言」的覆盖度。

### 2.2 门控原因要写进 trace

`trace.externalGate = { consulted, reason, independentLocal }`，前端核验提示直接显示「未问外部（原因）」或「外部 N 源 M 命中（合并 K 源）· X 源异常」。**「0 条外部片段」不再与「源配置坏了」混为一谈**。

## 3. 第二阶段：A/B/C/D

### A. 基准扩容与 CI 门禁

`scripts/eval-cases.json` 从 7 条扩到 **21 条**（`fact` / `negative` / `edge`），加 `expectMinHits` 与「弱命中」判定——返回了东西但条数不够算回归，避免阈值变化被平均覆盖掩盖。平均覆盖只统计 `fact`，边界样本不参与。`--json` 输出逐案明细，`--strict` 在覆盖/污染/弱命中任一不达标时退出码 1。

`tests/retrieval-baseline.test.ts` 用固定两段语料（相关演义 + 无关公文）的 fixture MCP 在 `verify` 里守四条契约，并对案例 JSON 做结构 lint，不依赖真机 SAG。

实测踩出的口径：银行类断言和「祝融」都不能当负例——SAG 知识库确有银行材料、《三国演义》有祝融夫人。现用负例为宋代人事与量子退火（实测 union 中两词皆缺）。

### B. 跨源印证聚合

同文片段不再丢弃：`textFingerprint` 相同者保留主片段，其余来源写入 `external_snippets.also_seen_in` 并透传到 `evidence_cards.also_seen_in` → API → 卡片。卡片显示「N 源印证」角标，展开可看每源名称与定位符。trace 的 `duplicates` 改为 `merged`，提示语改为「合并 K 源」。

数据库列通过 `PRAGMA table_info` 迁移添加，旧库打开即升级，无需手工 DDL。

### C. 零命中降级链 + 探测 TTL

三条规划查询全空时，`fallbackQueries` 逐级降级：**整句字面 → 关键词对 → 分句**，每级仍受总查询预算约束，trace 记录 `labels: ['fallback', ...]`。能力探测加 `probedAt` 与 `MCP_PROBE_TTL_DAYS`（可用环境变量覆盖），超期或连续出错后强制重探——服务升级换了工具名/参数名时，不再表现为「以前能查，现在静默查不到」。

### D. 健康度落库与趋势

新增 `mcp_source_stats`，按 `(source_id, day)` 聚合调用/失败/空结果/过滤/命中/总耗时/最大耗时/最后错误。`queryMcpSource` 通过 `onCall` 回调写入，`GET /api/mcp-sources/health` 同时返回进程内指标与 7 日趋势；SourcesPanel 每天一个色块（绿=有命中、灰=空、红=有失败），鼠标悬停看明细。重启后内存指标清零但趋势仍在。

## 4. 基准与实测

`npm run eval:retrieval` 用真实库 `data4` 的 SQLite 快照（`.tmp-real-model/eval5`）跑，原库零写入。

| 通道 | 案例 | 平均覆盖 | 平均污染 | 违规 | 弱命中 | p50 |
|---|---|---|---|---|---|---|
| `project,general,mcp` | 21 | 96% | 60% | 0 | 0 | 59ms |
| 仅 `mcp`（7 条基线） | 7 | 90% | **0%** | 0 | — | 34ms |
| 仅 `project,general`（7 条基线） | 7 | 70% | 75% | 0 | — | 26ms |

污染全部来自本地通用库的跨库召回，与 MCP 无关；单次查询已从改前的秒级降到 30–80ms。

**真实服务端到端（5173，data4，带全四个环境变量）**：

```
status=200 time=7.88s
verdict qualify | cards 1
gate {"consulted": true, "reason": "本地独立命中仅 0 条，不足 3 条", "independentLocal": 0}
mcp  [{"name":"SAG Wiki","hits":6,"queries":["魏元帝封 征西大","钟会 统领","人马 领西征人"]}]
reason 稿内第1801段属本文稿自身（self-referential）…《三国演义》第3000000422段称司马昭拜钟会为镇西将军、
       邓艾为征西将军，官号与封授者存在明显出入，需外部史料核实。
health trend [{"day":"2026-12-08","calls":1,"hits":6,"errors":0,"filtered":4,"avgMs":82}]
```

不可引用原则不变：MCP 片段永不写入 `passages`，只给合成 `passageId` 与「需人工复核」警告，但保留 `heading`/`lineStart`/`lineEnd`/`locator` 供人工回验。

## 5. 质量基线

`npm run verify` **48 文件 / 349 条全过**（340→349）；`lint`、`typecheck`（前后端）、`build:web` 全绿。新增/改动的关键文件：

| 文件 | 改动 |
|---|---|
| `src/mcp/{probe,plan,score,normalize,stats,scope}.ts` | 六个模块：探测（含 TTL）、规划（含降级）、打分、规整与跨源指纹、指标、范围路径规范化 |
| `src/mcp-bridge.ts` | 单一入口 `queryMcpSource`：并发扇出 + 能力缓存 + 双分数 + 降级链 + `onCall` 指标 |
| `src/tools/retrieval.ts` | MCP 由 append 改为 RRF 列表；门控排除自引；外部保留位；跨源合并来源而非丢弃 |
| `src/db.ts` | `external_snippets` / `evidence_cards` 增加 `also_seen_in`；新增 `mcp_source_stats` 与 `recordMcpSourceStat` / `mcpSourceTrend`；全部带迁移 |
| `src/web/api.ts` | `GET /api/mcp-sources/health` 合并内存指标与 7 日趋势；策略 PATCH；卡片透传 `alsoSeenIn` |
| `web/src/SourcesPanel.tsx` / `panels.tsx` | 7 日趋势色块；卡片「N 源印证」角标与展开列表 |
| `tests/mcp-capability.test.ts`（34 条）/ `tests/retrieval-baseline.test.ts`（6 条） | 探测 TTL、降级链、跨源合并、门控、固定语料基线 |
| `scripts/eval-retrieval.ts` / `eval-cases.json` | 21 条案例、分类汇总、JSON 输出、`--strict` 门禁 |

## 6. 已知限制

- **内容指纹按头/中/尾三个 40 字窗口**，同一本书不同译本不会被合并——这是有意的，译本差异本身就是证据。
- **总预算 8 次**是经验值：源超过 8 个时每源只能拿 1 次查询，召回会明显退化；需要时把 `MCP_TOTAL_QUERY_BUDGET` 做成配置项。
- **范围路径已规范化**（`C:\a`、`C:\\a`、`C://a` 收敛为 `C:/a`），但历史脏行需要重新保存一次才会被写回。
- **健康度趋势按天聚合**，不保留单次调用明细；要查「昨天那次失败是什么原因」只能看到当天最后一条错误。
- **CI 门禁用 fixture MCP 而非真机 SAG**：真机语料会变，放进 CI 会抖动；需要真机回归时手动跑 `npm run eval:retrieval`。
