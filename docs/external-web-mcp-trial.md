# 联网核查与外部 MCP 真实通路实测

> 实测时间：2026-12-07 10:07–10:12（GMT+8）　结论先行：**两条外部通路均已真实跑通**，且默认不联网、外部证据只作 `qualify` 的约束在服务端生效。

## 1. 实测对象与环境

| 项 | 配置 |
|---|---|
| 服务 | evidence-writer Web（独立数据目录 `.tmp-external/data`，端口 5193） |
| 模型 | 本地 mock 模型 5204（只用于核验结论与 token 记账，不联网） |
| 外部 MCP | 本机已授权的**豆包搜索 MCP**，`npx -y github:alchaincyf/huashu-doubao-search`，stdio 传输，工具 `doubao_search` |
| 联网引擎 | Bing（`cn.bing.com` HTML），无需 API Key |
| 检索词 | `北京银行 2025 年度报告` |
| 凭证 | 豆包 API Key 仅由 Web 服务进程环境变量继承，**未写入 SQLite、脚本或前端配置** |

## 2. 九步实测结果

脚本：`.tmp-external/verify-external.mjs`；原始结果：`.tmp-external/result.json`。九步全部通过。

| # | 检查项 | 结果 | 关键证据 |
|---|---|---|---|
| 1 | 联网开关默认/复位 | 通过 | 脚本先强制 `enabled=false`（上轮中断残留），随后确认 `enabled=false` |
| 2 | 显式测试检索不改开关 | 通过 | `/api/web-search/test` 返回 3 条真实结果；事后 `enabled` 仍为 `false` |
| 3 | 关闭联网时零 web 命中 | 通过 | `counts.web=0`；SAG 本地维度返回 3 条，与联网无关 |
| 4 | 开启后 web 片段落库 | 通过 | `counts.web=3`；`passageId=3000000001…3`（外部 ID 段）；均带「需人工复核」 |
| 5 | 注册真实外部 MCP | 通过 | stdio 源 id=2，工具 `doubao_search` |
| 6 | MCP 连通性 | 通过 | `/api/mcp-sources/test` 返回 1 条真实年报检索结果，截断 4000 字，耗时 6.7 s（含 npx 启动） |
| 7 | 四层并列检索 | 通过 | `project=0, general=0, mcp=1, sag=0, web=3`；优先级串 `project > general > mcp > web` |
| 8 | 外部证据核验 | 通过 | 实际使用 1 条 MCP + 3 条 web 指针；`verdict=qualify`，理由「外部层级仅供比对，需人工独立核实」；卡片 1 张、拒绝 0 条 |
| 9 | 恢复默认状态 | 通过 | `enabled=false`，实测 MCP 源已删除 |

## 3. 关键观察

- **豆包 MCP 返回的是聚合长文本**，不是逐条结构化 JSON。按 `normalizeMcpPayload()` 的规则归一化为 1 条外部片段（截断 4000 字），标题退化为源名称、`path=mcp://豆包搜索（真实外部MCP）`。这符合「外部片段不可回验、只能比对」的设计，但无法逐条引用单篇年报。
- **Bing 中文长查询的相关性有限**：查询「北京银行 2025 年度报告」返回的头条是「北京市」百科与市政府门户，而非银行年报。通路真实可用，但摘要仍需人工点开原文核实——正与外部层 `qualify` 的定位一致。
- **ID 段有两套**：`search_tiered` 的 MCP 命中用 `MCP_ID_BASE=2e9`；进入核验链后，MCP 与 web 都写入 `external_snippets`，指针统一为 `EXTERNAL_ID_BASE=3e9`。前端展示与服务端回验各自一致，但跨层对照时需注意。
- **本地 SAG 维度顺带被验证**：在关闭联网、未注册 MCP 时，`counts.sag=3`，说明独立的本地 SAG 层仍在正常工作。

## 4. 本轮代码修复

| 文件 | 改动 |
|---|---|
| `src/web-search.ts` | 新增 `bing` provider：`cn.bing.com` HTML 解析、无需 Key、超时与结果数沿用配置；DuckDuckGo 在本机代理下超时，Bing 可作国内可达替代 |
| `web/src/api.ts`、`web/src/panels.tsx` | 前端配置类型与下拉框加入 Bing |
| `src/web/api.ts` | `/api/mcp-sources/test` 支持**仅传已保存源 id**；此前强制重传 `name`，导致已保存源无法直接复测（本轮实测首次失败即由此暴露） |
| `scripts/mock-model-server.ts` | mock 核验分支遵守「外部层级只作 qualify」提示，便于回归验证约束 |
| `tests/p5-6-web.test.ts` | 新增 Bing HTML 解析测试（无需 Key、URL 解码、摘要抽取、端点断言） |

## 5. 复现

```bash
# 1) mock 模型
npx tsx scripts/mock-model-server.ts 5204

# 2) Web 服务（豆包 Key 从会话环境继承，不写入项目文件）
EVIDENCE_WRITER_DATA=.tmp-external/data \
OPENAI_BASE_URL=http://127.0.0.1:5204/v1 OPENAI_API_KEY=test OPENAI_MODEL=mock-model \
WEB_PORT=5193 npx tsx src/index.ts web

# 3) 实测
EW_BASE=http://127.0.0.1:5193 node .tmp-external/verify-external.mjs
```

## 6. 未覆盖 / 已知限制

- 未使用真实云端大模型；`qualify` 结论由 mock 按提示返回，服务端对引文指针的回验是真实的。
- 未验证 Tavily / Serper / Brave（需各自 API Key）；DuckDuckGo 在本机代理下 `CONNECT tunnel failed 502`，默认引擎仍保留它，建议国内环境在设置中切到 Bing。
- 联网只取搜索摘要，不抓取全文；Bing 摘要含 `&ensp;` 等实体，已做基础解码但仍有少量残留符号。
- 外部 MCP 源配置不保存 API Key，依赖服务进程环境；若以系统服务方式部署，需在服务环境注入凭证。
