# P4-1 多 Agent 联调说明

## 结论

`evidence-writer` 已同时注册到 **WorkBuddy** 与 **DeepSeek Harness**，并通过同一套 stdio MCP 协议完成工具发现与真实调用回归。联调脚本直接读取两端实际配置文件，因此验证的是「配置 → MCP Server → 工具 → SAG 真实索引 → Evidence Card」的完整链路，而不是另写一份测试配置。

- WorkBuddy 配置：`C:\Users\93559\.workbuddy\mcp.json`
- DeepSeek Harness 配置：`C:\Users\93559\.sla\dsh\profiles\web\cordis.patch.yml`
- 数据目录：`D:\WorkBuddy\evidence-writer-data`
- MCP Server：`dist/index.js serve`
- SAG 索引目录：`C:\Users\93559\OneDrive\AI大赛\知识库目录`

## 1. WorkBuddy 接入

已在 `~/.workbuddy/mcp.json` 的 `mcpServers` 中新增：

```json
{
  "evidence-writer": {
    "command": "node",
    "args": [
      "/absolute/path/to/evidence-writer/dist/index.js",
      "serve"
    ],
    "cwd": "/absolute/path/to/evidence-writer",
    "env": {
      "EVIDENCE_WRITER_DATA": "/absolute/path/to/evidence-writer-data",
      "SAG_CLI_PATH": "/absolute/path/to/sag",
      "SAG_DIRECTORY": "/absolute/path/to/your-sag-directory",
      "SAG_SEARCH_MODE": "auto",
      "PYTHONIOENCODING": "utf-8"
    },
    "disabled": false
  }
}
```

注意：新增 MCP Server 不会在当前已打开的会话里自动生效。需要在 WorkBuddy 的自定义连接器入口对新 server 点击信任/启用，并重启会话后再调用工具。

## 2. DeepSeek Harness 接入

已安装插件：

```bash
pnpm --dir "/absolute/path/to/dsh-profile" add "@deepseek-ai/dsh-mcp-client@0.0.1-rc.1"
```

本机 Harness 源码中的 `dsh-mcp-client` 版本为 `0.1.0-rc.5`，但 npm 未发布该版本；已发布且与当前 profile 可桥接的版本是 `0.0.1-rc.1`。`pnpm peers check` 会报若干 peer 版本警告，但 MCP 工具发现与调用在联调中正常。

已在 `~/.sla/dsh/profiles/web/cordis.patch.yml` 追加：

```yaml
- id: mcp-evidence-writer
  name: "@deepseek-ai/dsh-mcp-client"
  config:
    serverName: evidence_writer
    transport: stdio
    command: node
    args:
      - "/absolute/path/to/evidence-writer/dist/index.js"
      - "serve"
    cwd: "/absolute/path/to/evidence-writer"
    env:
      EVIDENCE_WRITER_DATA: "/absolute/path/to/evidence-writer-data"
      SAG_CLI_PATH: "/absolute/path/to/sag"
      SAG_DIRECTORY: "/absolute/path/to/your-sag-directory"
      SAG_SEARCH_MODE: "auto"
      PYTHONIOENCODING: "utf-8"
    toolCallTimeoutMs: 120000
    failOnStartupError: true
```

Harness 会把工具注册为 `mcp__evidence_writer__<tool>`，例如：

- `mcp__evidence_writer__list_libraries`
- `mcp__evidence_writer__search_evidence`
- `mcp__evidence_writer__verify_claim`
- `mcp__evidence_writer__draft_with_evidence`
- `mcp__evidence_writer__verify_document`

修改 `cordis.patch.yml` 后请重启 Harness Host（或触发 HMR 重载）以加载插件。

## 3. 联调回归

运行：

```bash
cd /absolute/path/to/evidence-writer
npm run smoke:agents
```

脚本行为：

1. 读取两端真实配置，分别建立 stdio MCP 连接；
2. 启动本地 mock OpenAI-compatible 模型，避免消耗真实 token；
3. 检查 11 个 MCP 工具全部可见；
4. 调用 `list_libraries` 确认 SAG 可用；
5. 用 `商业银行合规风险管理指引` 做真实 SAG 检索；
6. 把 SAG `passageId` 交给 `verify_claim` / `draft_with_evidence` / `verify_document`；
7. 断言 Evidence Card 的 `sourceKind: "sag"`、行号与逐字引文标记。

本次结果：

```text
[agent-smoke] targets: WorkBuddy + DeepSeek Harness
[WorkBuddy] PASS: tools=11, SAG passageId=1000000001, line=1
[WorkBuddy] verify_claim=support, cards=1, draftId=1
[DeepSeek Harness] PASS: tools=11, SAG passageId=1000000001, line=1
[DeepSeek Harness] verify_claim=support, cards=1, draftId=2
[agent-smoke] PASS
```

## 4. 内网 / 本地模型

联调脚本默认使用 mock 模型，仅用于验证链路。实际使用时在任一配置的 `env` 中加入：

```json
{
  "OPENAI_BASE_URL": "http://127.0.0.1:11434/v1",
  "OPENAI_API_KEY": "ollama",
  "OPENAI_MODEL": "qwen2.5:14b-instruct"
}
```

即可切换到 Ollama / vLLM / LM Studio，材料不出网。注意运行时配置 `model.json` 的优先级高于环境变量；如果曾在 Web 写作台保存过模型配置，请先确认数据目录中的 `model.json`。

## 5. 排障

| 现象 | 处理 |
|---|---|
| WorkBuddy 看不到工具 | 在自定义连接器入口信任/启用 `evidence-writer`，重启会话 |
| Harness 看不到 `mcp__evidence_writer__*` | 确认插件已安装、`cordis.patch.yml` 条目存在，重启 Host |
| Harness 报 `serverName already in use` | 检查是否有重复 `mcp-evidence-writer` 实例 |
| `list_libraries` 显示 SAG 不可用 | 运行 `sag list --json`，核对 `SAG_CLI_PATH` / `SAG_DIRECTORY` |
| 中文路径乱码 | 保留 `PYTHONIOENCODING=utf-8`，必要时显式设置 `PYTHON_PATH` |
| 模型 429 / 5xx | 客户端已自动重试；内网建议改本地端点 |

## 6. 备份

修改前的配置已备份：

- `C:\Users\93559\.workbuddy\mcp.json.bak.20261204-p4`
- `C:\Users\93559\.sla\dsh\profiles\web\package.json.bak.20261204-p4`
- `C:\Users\93559\.sla\dsh\profiles\web\cordis.patch.yml.bak.20261204-p4`

## 7. 剩余 P4 工作

- P4-2：Tauri 桌面壳，双击即用；
- P4-3：多模型对比，本地小模型与云端模型逐段差异高亮；
- P4-4：冲突人工裁定并写回证据集；
- P4-5：增量重索引，源文件变更时只重建受影响 passage。
