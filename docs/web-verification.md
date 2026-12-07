# P5-6 联网核查

## 1. 目标与优先级

把联网检索作为**最低优先级**的兜底证据源，接进既有证据链，而不是另起一套" asking the internet "的不可信流程。

```
项目知识库 (project)
  ＞ 通用知识库 (general)
  ＞ 外部 MCP 知识库（实时检索）
  ＞ 联网核查（实时检索，需显式启用）

SAG Wiki 是独立的本地维度，与上述阶梯并行收集。
```

`collectEvidence()` 按阶梯顺序检索：只要上一级拿到 **3 条**（或本次 `limit` 上限）证据，就不再调用下一级。这样本地资料充足时既省 token 也避免把检索词发到外网。

## 2. 隐私边界（重要）

- 联网核查**默认关闭**。`config.web.enabled` 为 `false` 时，任何路径都不会调用外部搜索服务。
- 写作台必须在「联网」设置里显式启用；Word 插件还有一层本地开关（保存在浏览器 `localStorage`）。
- 只有**核验用的检索词 / 查询串**会发给搜索服务；不会上传整篇正文、证据库文件或模型 API Key。
- 涉密、内部敏感稿件请保持关闭。若误开，可在写作台顶栏点「联网 ON」→「关闭联网核查」立即停掉。
- 界面、批注、DOCX 附录都会对联网来源打上「需人工复核」标记，防止被误当作权威依据。

## 3. 配置方式

### 3.1 写作台（推荐）

顶栏点击 `联网 OFF/ON` → 打开设置面板：

| 项 | 说明 |
|---|---|
| 搜索服务 | Bing（无需 Key，国内可达）、DuckDuckGo（无需 Key）、Tavily、Serper、Brave Search |
| API Key | 后三者必填；只写本地 `web-search.json`，接口只回 `apiKeySet` |
| 单次结果数 | 1–20，默认 6 |
| 测试检索 | 用测试词验证连通性，**不修改**已保存的启用状态 |

左侧召回区的「联网」chip 控制**本次检索是否包含联网维度**；顶栏开关控制**服务是否允许联网**。两者都打开才会真正发起外网请求。

### 3.2 HTTP API

```bash
curl -X PUT http://127.0.0.1:5173/api/web-search \
  -H 'Content-Type: application/json' \
  -d '{"enabled":true,"provider":"tavily","apiKey":"tvly-...","maxResults":6}'

curl http://127.0.0.1:5173/api/web-search          # 不含明文 Key
curl http://127.0.0.1:5173/api/status              # web.enabled / web.provider
curl -X POST http://127.0.0.1:5173/api/web-search/test \
  -H 'Content-Type: application/json' -d '{"query":"测试","enabled":true}'
```

### 3.3 环境变量

```bash
EVIDENCE_WRITER_WEB_SEARCH=1        # 或 true，默认关闭
WEB_SEARCH_PROVIDER=bing            # bing|duckduckgo|tavily|serper|brave
WEB_SEARCH_API_KEY=...
WEB_SEARCH_TIMEOUT_MS=12000
WEB_SEARCH_MAX_RESULTS=6
```

运行时 `web-search.json` 的优先级高于环境变量。

## 4. 证据落库与回验

联网结果不是"让模型随便看看网页"，而是先存成可回验快照：

- 新表 `external_snippets`：`kind`（`mcp` / `web`）、`source_path`、`title`、`url`、`text`、`file_hash`、`fetched_at`。
- 公开 `passageId = 3_000_000_000 + id`，与本地 passage 和 SAG（`1_000_000_000 + id`）都不冲突。
- `getEvidencePointers()` 会把快照转成 `EvidencePointer`，带 `sourceKind: 'web'`、`url`、`fetchedAt`。
- 模型返回的引文仍走 `validateCitations()` 逐字回验：引文不在快照原文里就被丢弃。
- 缓存键包含 web 配置指纹（provider / enabled / Key 指纹），改配置不会命中旧结果。
- 外部 MCP 命中同样落 `external_snippets`（`kind='mcp'`），因此现在也能进入核验链，但仍标注「仅供比对」。

## 5. 模型约束

`evidenceBlock()` 给每段证据写入 tier 标记：

- `tier: web (lowest priority, live internet excerpt, fetched <time> — must be qualified and verified manually)`
- `tier: mcp (external knowledge base, comparison only — must be qualified and verified manually)`

`VERIFY_SYSTEM` 明确要求：对 `mcp` / `web` 证据不得判 `support` 式定论，只能 `qualify` 并说明需独立核实。

## 6. 工具与前端参数

| 入口 | 参数 |
|---|---|
| `verify_claim` | `includeWeb?: boolean`、`tiers?: ('project'\|'general'\|'mcp'\|'sag'\|'web')[]` |
| `verify_document` | 同上 |
| `search_tiered` | `tiers` 增加 `web`，`includeWeb?: boolean`；返回 `counts.web`、`priority` |
| `/api/verify` | 透传 `includeWeb` / `tiers` |
| `/api/search/tiered` | 支持 `tiers=project,general,mcp,sag,web`、`includeWeb=true` |

写作台：「联网」chip + 卡片「联网核查」标签 + 点击卡片打开原文链接。
Word 插件：连接设置里的「允许联网核查兜底」复选框 + 卡片「打开联网原文」+ 批注 `【联网核查·需人工复核】`。

## 7. 测试

`tests/p5-6-web.test.ts`（9 项）覆盖：

- 未启用时**零网络调用**；
- DuckDuckGo HTML 解析（含 `uddg` 跳转 URL 解码）；
- Bing HTML 解析（无需 Key，国内可达）；
- Tavily JSON 解析与失败降级为 warning；
- 外部快照可回验（URL / 抓取时间 / 文本）；
- 本地证据充足时不触发联网；
- `search_tiered` 只有显式请求才返回 web 维度；
- 设置 API 不回传 API Key，且测试检索不改变持久化开关。

完整套件：**147 tests / 25 files** 全部通过。

真实联网与外部 MCP 的端到端实测见 `docs/external-web-mcp-trial.md`。其中修复了 `/api/mcp-sources/test` 必须重传 `name` 才能复测已保存源的问题：现在可只传 `id`。

## 8. 已知限制

- DuckDuckGo 方式是解析 HTML 页面，结构变化或网络受限时可能返回空结果（本机代理下 `CONNECT tunnel failed 502`）；此时改用 Bing 或 Tavily / Serper / Brave。Bing 中文长查询的相关性也有限，摘要必须人工点开原文核实。
- 联网搜索只返回摘要片段，不抓取全文；片段可能过时、片面或被篡改，必须人工点开原文核实。
- 没有做机构级白名单/审计日志；如果需要合规审计，应在本服务前置网关或改用自建搜索服务。
- Word 桌面加载项从微软 CDN 加载 Office.js；内网机器需放通该域名或本地化脚本。
