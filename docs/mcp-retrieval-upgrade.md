# 外部 MCP 检索能力系统升级（P0/P1）

> 结论先行：**外部片段从「追加在本地结果尾部、随便就被截掉」变成「与本地通道一起参与 RRF 融合」，并且核验门控开始排除自引稿。** 三条互为前提的改动缺一不可，单独任何一条都修不好「0 张外部卡片」。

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

`trace.externalGate = { consulted, reason, independentLocal }`，前端核验提示直接显示「未问外部（原因）」或「外部 N 源 M 命中（跨源去重 K）· X 源异常」。**「0 条外部片段」不再与「源配置坏了」混为一谈**。

## 3. 基准（`npm run eval:retrieval`，7 条案例，真实 SAG 语料）

隔离数据目录 `.tmp-real-model/eval5`（真实库 `data4` 的 SQLite 快照），不动原库。

| 通道 | 平均覆盖 | 平均污染 | 违规 | p50 | p95 |
|---|---|---|---|---|---|
| `project,general,mcp` | 90% | 48% | 0 | 69ms | 11927ms（首次含握手） |
| 仅 `mcp` | 90% | **0%** | 0 | 34ms | 81ms |
| 仅 `project,general` | 70% | 75% | 0 | 26ms | 39ms |

污染全部来自本地通用库的跨库召回，与 MCP 无关。改前 p95 为 5368ms（含 SAG 握手），规划与并发扇出后单次查询 30–80ms。

## 4. 端到端验收

```
verdict qualify | cards 1
gate {"consulted": true, "reason": "本地独立命中仅 0 条，不足 3 条", "independentLocal": 0}
mcp  [{"name":"SAG Wiki","hits":6,"queries":["景元四年 魏元帝","征西大 钟会","统领 人马"]}]
reason 仅自引稿本复述该句…外源材料又称司马昭拜钟会为镇西将军、邓艾为征西将军，与「魏元帝以钟会为征西大将军」有出入。
[0] mcp  昭遂拜钟会为镇西将军，假节钺，都督关中人马…令邓艾为征西将军…
```

不可引用原则不变：MCP 片段永不写入 `passages`，只给合成 `passageId` 与「需人工复核」警告，但保留 `heading`/`lineStart`/`lineEnd`/`locator` 供人工回验。

## 5. 本轮代码修复（摘要）

| 文件 | 改动 |
|---|---|
| `src/mcp/{probe,plan,score,normalize,stats,scope}.ts` | 六个新模块：探测、规划与预算、打分、规整、指标、范围路径规范化 |
| `src/mcp-bridge.ts` | 重写为单一入口 `queryMcpSource`，多查询并发 + 能力缓存 + 双分数 |
| `src/tools/retrieval.ts` | MCP 由 append 改为 RRF 列表；门控排除自引；外部保留位；跨源指纹去重 |
| `src/db.ts` | `mcp_sources` 增加 `capabilities/paths/weight/max_queries/min_coverage`；`external_snippets` 增加定位字段 |
| `src/web/api.ts` | `GET /api/mcp-sources/health`、`PATCH /api/mcp-sources/:id/policy`；`test` 返回 `{hits, capabilities, plan, ms}` 并持久化探测 |
| `web/src/SourcesPanel.tsx` | 展示能力探测结果、策略摘要与健康度（调用/命中/过滤/空结果/失败/p50），`<details>` 内可改范围、权重、每轮查询数、门槛 |
| `tests/mcp-capability.test.ts` | 31 条：探测、别名、钉死工具优先、指纹、规划（两两成对）、预算分配、打分、规整、跨源去重、门控三条 |
| `scripts/eval-retrieval.ts` | `npm run eval:retrieval` 离线基准（覆盖/来源/污染/耗时/违规，`--strict` 可当门禁） |

## 6. 已知限制与下一步

- **跨源去重按内容指纹**（头/中/尾三个 40 字窗口），同一本书不同译本不会被合并——这是有意的，译本差异本身就是证据。
- **总预算 8 次**是经验值：源超过 8 个时每源只能拿 1 次查询，召回会明显退化；需要时把 `MCP_TOTAL_QUERY_BUDGET` 与 `MCP_ENV_ALLOWLIST` 一起做配置面。
- **范围路径已规范化**（`C:\a`、`C:\\a`、`C://a` 收敛为 `C:/a`），但历史脏行需要重新保存一次才会被写回。
- 未做：外部片段的**跨库同文合并到同一卡片**（当前只去重不合并来源标注）。
