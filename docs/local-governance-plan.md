# 本地替代治理方案（提案 · 待确认 · 尚未实现）

> 对照对象：Flowing 的会员/账号外壳（Free / Go / Pro / Pro+、token pack、设备授权、邀请返 token、更强模型档位）。
> 本方案只替代其**治理职能**，不照搬其商业模式：无支付、无云账号、无设备绑定、无遥测、无邀请返利。
> 当前代码仅实现「用量账本 + 月度 token 额度 + 本地额度提示」，其余条目均为提案。

## 一、总原则

1. **本地优先**：所有治理数据留在 `EVIDENCE_WRITER_DATA`，不上传。
2. **模型不可信，账本可信**：额度按服务端记账的 `usage_events` 计，模型自报不算数。
3. **离线可用**：断网时全部治理功能仍可用；云端只是可选端点。
4. **可逆**：裁定、额度、策略都能撤销或回滚，不产生不可逆状态。

## 二、四层治理映射

| 治理层 | Flowing 对应 | 本地替代方案 | 当前状态 |
|---|---|---|---|
| 身份与授权 | 邮箱账号、设备数、登录态 | 单用户本地 profile；多用户走操作系统账户 + 数据目录隔离，无应用内账号 | 隐式单用户已可用；profile 切换待实现 |
| 额度与成本 | 月费档位、token pack、超额购买 | `usage_events` 账本 + 月度/日度 token 上限 + 按工具上限 + 预警阈值；超额只提示降级，不收费 | 基础账本与月度硬上限已实现；预设与软阈值待实现 |
| 模型与数据边界 | 免费/付费模型档位 | 端点白名单 + 本地/云端模型标记 + 证据库密级标签 + 云端调用前确认 | 模型可替换已实现；策略层待实现 |
| 审计与追溯 | 云端历史、会员记录 | 证据卡 + `conflict_decisions` 裁定日志 + 可导出的审计包（JSON/CSV） | 证据链与裁定日志已实现；审计包导出待实现 |

## 三、额度替代：从「付费档位」到「本地预设」

### 3.1 已实现

- `usage_events`：记录 `draft_id / tool / model / prompt_tokens / completion_tokens / total_tokens / created_at`。
- `EVIDENCE_WRITER_MONTHLY_TOKEN_QUOTA`：默认 `0` 表示不限量；超限后所有模型调用被服务端拒绝，检索、回验、冲突裁定等离线功能仍可用。
- `get_usage` MCP 工具与写作台「用量」面板：按工具、按模型汇总，显示剩余额度。

### 3.2 提案的预设（待确认后实现）

| 预设 | 月度 token 上限 | 日度上限 | 适用 |
|---|---:|---:|---|
| `off` | 0（不限） | 0（不限） | 全本地模型、内网环境 |
| `light` | 200,000 | 20,000 | 轻量本地模型，控制响应时长 |
| `standard` | 1,000,000 | 100,000 | 本机中大型模型日常写作 |
| `cloud-capped` | 200,000 | 30,000 | 临时接云端模型，成本封顶 |

拟增加配置项：

- `EVIDENCE_WRITER_QUOTA_PRESET`：上表四选一，默认 `off`。
- `EVIDENCE_WRITER_DAILY_TOKEN_QUOTA`：日度硬上限，默认 `0`。
- `EVIDENCE_WRITER_TOOL_LIMITS`：JSON，例如 `{"ask_with_context":50000,"continue_writing":100000}`，按工具细分。
- `EVIDENCE_WRITER_QUOTA_WARN_PERCENT`：达到百分比时提示，默认 `80`。

**不做**：充值、购买 token pack、超额自动扣费、套餐升级弹窗。

## 四、模型与数据边界：从「模型档位」到「端点策略」

### 4.1 风险

当前模型端点可填任意 OpenAI-compatible 地址。内网材料一旦误填云端端点，正文与证据片段会随请求出网——这是 Flowing 云端后端最需要本地替代的治理点。

### 4.2 提案（待确认后实现）

| 策略 | 行为 |
|---|---|
| `local-only` | 仅允许回环地址（127.0.0.1 / localhost / ::1）与显式白名单网段；云端端点直接拒绝 |
| `allow-cloud-confirm` | 云端端点可用，但每次调用前在写作台弹窗确认，并在 `usage_events` 标记 `egress=cloud` |
| `allow-cloud` | 不拦截，仅记录（适合已获授权的云模型） |

配套：

- `EVIDENCE_WRITER_ALLOWED_ENDPOINTS`：逗号分隔的 host/CIDR 白名单。
- 证据库增加 `sensitivity` 标签（`internal` / `public`）；标为 `internal` 的库在 `allow-cloud` 策略下仍禁止出网，除非显式临时放行。
- 写作台顶栏显示当前端点类别（本地 / 云端 / 未配置），避免误用。

**不做**：按付费等级解锁模型；Flowing 的「更强模型」本质是云端商业档位，本项目以「用户自带端点」替代。

## 五、审计与追溯：从「会员记录」到「证据审计包」

### 5.1 已有可审计数据

- `evidence_cards`：claim、verdict、逐字引文、源文件路径、文件哈希、页码/行号/字符偏移、逐字回验结果。
- `conflict_decisions`：裁定动作、理由、涉及卡片 ID、操作时间；`resolve_conflict` / `reopen_conflict` 全部可回溯。
- `usage_events`：每次模型调用的 token 与工具归属。

### 5.2 提案（待确认后实现）

新增只读导出工具 `export_audit_bundle` 与 API `/api/export/audit`：

- `manifest.json`：导出时间、数据目录、配置摘要（不含 API Key）、各表行数。
- `evidence-cards.csv`：卡片全字段，含复核状态与裁定 ID。
- `conflict-decisions.csv`：裁定记录与理由。
- `usage.csv`：模型调用账本。
- `drafts/`：草稿正文（可选开关）。

用途：内审留痕、项目归档、交接。导出过程不删改原库，不生成云端链接。

## 六、身份与多用户

- **现状**：工作区即身份，谁有文件系统权限谁能用；MCP Server 以当前进程用户运行。
- **提案**：`EVIDENCE_WRITER_PROFILE` 指定 profile 名，数据落在 `<dataDir>/profiles/<name>/`；不同 profile 可配不同模型端点、额度与证据库。
- **不做**：邮箱注册、密码、OAuth、会话、设备数限制、邀请返 token——这些只服务于订阅计费，不提升本地证据治理。

## 七、实施顺序建议

| 阶段 | 内容 | 前置 |
|---|---|---|
| P4-4a | 额度预设 + 日度上限 + 按工具上限 + 80% 预警 | 用户确认预设数值 |
| P4-4b | 端点白名单 + 本地/云端策略 + 云端确认弹窗 | 用户确认内网网段 |
| P4-4c | 审计包导出 + 证据库密级标签 | 无 |
| P4-4d | 多 profile 隔离 | 确认是否需要多人共用一台机器 |

每阶段沿用现有验收方式：`build` / `build:web` / `test` / `smoke` / `smoke:agents` / `doctor` / `npm audit`，并在写作台实测。

## 八、明确不实现

Stripe 支付、订阅计费、邮箱账号、设备绑定与授权数、邀请返 token、云端同步、使用遥测、按会员等级解锁模型。
理由：这些能力把材料和使用行为重新推回云端，与本项目「内网、本地优先、证据可回验」的定位冲突。
