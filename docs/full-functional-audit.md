# evidence-writer 全功能实测与优化报告

> 实测时间：2026-12-07 10:56–11:04（GMT+8）
> 代码基线：`362ec98` + 本轮修复
> 环境：临时数据目录、离线 mock 模型、真实 stdio MCP 客户端、真实本地 HTTP 服务、真实 PDF/PNG 夹具
> 目标：不只跑单测，而是把 **26 个 MCP 工具、66 个 HTTP 路由、Web/Word 静态资源** 全部实际调用一遍。

---

## 1. 结论先行

全功能实测 **143/143 通过**，工程回归 **154 单测 / 25 文件、build、typecheck:web、smoke、双 Agent smoke、npm audit 0 漏洞** 全部通过。

本轮发现并修复 1 个证据可信度缺陷（P0）、1 个 API 易用性缺陷（P2）和 2 个测试夹具/文档缺陷，并新增可重复执行的 `npm run test:full` 全量入口。

---

## 2. 测试范围与方法

| 层面 | 覆盖内容 | 验证方式 | 结果 |
|---|---|---|---|
| 单元测试 | 25 个测试文件 | `npx vitest run --root . --maxWorkers=2` | **154 passed** |
| MCP 协议层 | 26 个工具逐个真实调用 | stdio `Client` 连接 `src/index.ts serve` | **26/26** |
| HTTP API 层 | 66 个路由逐个真实请求 | 本地临时端口 + `fetch` | **66/66** |
| 静态资源 | Web 首页、JS 入口、Word 任务窗格 | HTTP GET | 通过 |
| 外部依赖 | SAG 真实索引、WorkBuddy/Harness 配置 | `npm run smoke:agents` | 两端均 26 工具可见 |
| 安全 | 依赖漏洞 | `npm audit --audit-level=low` | 0 漏洞 |
| 构建 | 服务端、Web、Word 插件 | build / typecheck / build:web / build:addin | 通过 |

关键做法：

- 模型调用走本地 mock OpenAI-compatible 服务，按 system prompt 分支返回核验、Ask、润色、补全、续写、双写等结构化响应；**不调用任何真实云模型**。
- 联网维度显式关闭，MCP 外部源使用仓库内 stdio fixture；SAG 只在 `smoke:agents` 中按既有本机索引验证。
- PDF 与 OCR 使用真实夹具（PyMuPDF 生成），不是假的 base64 占位。
- 所有库都写在系统临时目录，结束后清理；不触碰用户资料库。

新增入口：

```bash
npm run test:full
```

脚本位置：`scripts/full-check.ts`。它会打印每一项的 PASS/FAIL，并在失败时设置非零退出码。

---

## 3. 本轮发现与修复

### P0：Markdown 清洗后引文偏移错位

**现象**：`chunkText` 为让 passage 文本干净，会剥掉 `#`、`---` 等 Markdown 标记；但 `offset_end` 仍按清洗后的文本长度计算，导致 `raw.slice(offsetStart, offsetEnd)` 与 passage 不对应。

**影响**：证据卡片的 `fileHash / offsetStart / offsetEnd` 是回验核心；偏移错位会让「回到原文」定位到错误位置，特别是带标题、分隔线的需求文档、制度文本。

**验证**：临时脚本导入：

```md
# Title

## Section

Body sentence with **bold** text.

---

Another paragraph.
```

修复前：`start=0, end=70`，原文切片到 `Another p` 就截断；清洗后 passage 长 79 字符。

**修复**：`TextChunk` 新增 `rawLength`，`chunkText` 用原始文本消费长度计算偏移；同时修正段落前导空白造成的起点偏移。`import_text` 改用 `c.offset + c.rawLength` 写入 `offset_end`。

**回归**：`tests/four-doc-fixes.test.ts` 新增「keeps source offsets aligned after Markdown markers are stripped」，断言每个 passage 的原文切片经同样清洗后与 passage 文本完全一致。

### P2：库信息 PATCH 不支持部分更新

**现象**：`PATCH /api/libraries/:id` 只传 `description` 会因 `name` 为空而 400；只传 `name` 会清空说明。

**修复**：改为真正局部更新——字段缺省时保留原值，只有显式空名才拒绝；库不存在返回 404。已在全端点测试中覆盖。

### 测试夹具：mock 模型未识别双写提示词

**现象**：`scripts/smoke.ts` 的 mock 判断 `academic co-writer`，而真实 `COWRITE_SYSTEM` 写的是 `inline co-writer`，导致 `cowrite` 拿到草稿格式响应。

**修复**：两个 mock 均兼容两种写法；全功能实测中 `cowrite` 已返回真实改写文本、认知状态与审计 ID。

### 文档：功能状态与工具清单过期

README 仍写 21 个工具、113 tests，工具表缺 P7/P8 五个工具，联网供应商列表缺 Bing。已全部更新，并补上 `npm run test:full` 快速开始命令。

---

## 4. 全功能实测明细

`npm run test:full` 最终输出摘要：

```text
FULL CHECK: 143/143 passed, 0 failed
```

其中：

- HTTP：健康检查、状态、库 CRUD、项目库、文本/PDF/批量导入、分页检索、分级检索、逐条核验、全文核验、冲突裁定（含真实冲突与非法动作拒绝）、引用失效检查、证据卡建议、核验包导出/回放、Recall/Ask/Polish/Autocomplete/Continue、人机双写与审计、参考文献、用量与缓存、项目 CRUD、PDF 预览与 block map、图片上传/读取/OCR、DOCX 脱敏导出、联网设置、模型设置、MCP 源 CRUD/测试、静态资源。
- MCP：26 个工具全部经 stdio 调用，含冲突生成→裁定→撤销、核验包回放、双写审计日志等需要前置状态的链路。
- 负面验证：无效冲突动作被 400 拒绝；未知导入任务 404；MCP 源按 id 重测可用。

工程回归最终输出摘要：

```text
Test Files  25 passed (25)
Tests  154 passed (154)
[smoke] PASS
[WorkBuddy] PASS: tools=26, SAG passageId=1000000001, line=1
[DeepSeek Harness] PASS: tools=26, SAG passageId=1000000001, line=1
[agent-smoke] PASS
found 0 vulnerabilities
=== ALL REGRESSION PASS ===
```

---

## 4.1 知识库 / 证据库页面补测

在 API 全端点测试之外，用 WorkBuddy 内置浏览器对页面交互做了一轮补充验证：

- **项目库页**：输入项目名并点击「新建空白项目」，页面提示“项目 [UI 检查项目] 已创建”，项目数与绑定知识库数同步从 1 变为 2。
- **证据库页**：项目知识库 / 通用知识库 / MCP 知识库三个 Tab 切换正常；点击「健康检查」返回 0 项待处理，并正确展示高度重合、低相关、引用失效、无本地来源、同源自证五组结果；SAG 状态显示 ON。
- **写作台**：召回面板的项目库 / 通用库 / SAG / 联网四个分级按钮可见，状态与后端配置一致。

页面级发现并修复一处窄窗口样式缺陷：窗口宽度 ≤760px 时，顶栏品牌区与导航按钮被右侧控件挤压，导航文字竖排且「项目库」按钮被挤出可视区域。现已改为品牌区固定不收缩、导航按钮不换行、右侧控件自动换行；在 672px 宽度下复验，三个页面按钮单行完整显示，证据库页功能不受影响。

## 5. 仍需注意的边界

- 本轮使用 mock 模型，验证的是协议、回验、状态机和审计链路，**不评价真实模型的改写质量**。
- 联网与外部 MCP 在 `test:full` 中显式关闭；此前真实联网/Bing 与外部豆包 MCP 验证见 `docs/external-web-mcp-trial.md` 与 `docs/web-verification.md`。
- Word 插件只验证了静态构建与任务窗格可访问，未在本机 Word 里做真实插入/回写交互。
- WorkBuddy 沙箱对清空超过 50 个文件的目录有 safe-delete 保护；重跑 `build:web` 前需把旧 `web-dist` 归档到 `.trash`。这是环境限制，不是产品缺陷。

---

## 6. 变更文件

- `src/tools/registry.ts`：修复切块偏移；新增 `TextChunk.rawLength`。
- `src/web/api.ts`：库信息 PATCH 支持局部更新。
- `tests/four-doc-fixes.test.ts`：新增偏移对齐回归测试。
- `scripts/full-check.ts`：新增全工具/全端点实测脚本。
- `scripts/smoke.ts`：修复双写 mock 提示词匹配。
- `package.json`：新增 `test:full` 脚本。
- `README.md`：更新工具数、测试数、工具表、联网供应商与快速开始。
- `docs/full-functional-audit.md`：本报告。
