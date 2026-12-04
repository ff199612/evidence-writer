# 依赖安全审计（2026-12-04）

## 结论

`npm audit` 原报告 5 个漏洞：**2 critical、1 high、1 moderate、1 low**。已全部修复，当前 `npm audit` 为 **0 漏洞**。未使用 `npm audit fix --force`，而是逐个选择可验证且影响可控的版本。

## 漏洞明细

| 包 | 直接依赖 | 原级别 | 原范围 | 传递/影响 | 公告 | 修复选择 |
|---|---|---|---|---|---|---|
| `vitest` | 是 | critical | `0.0.95 - 4.1.10` | 自身及 `@vitest/mocker`、`tinypool` | [GHSA-82fw-gwwq-j7x9](https://github.com/advisories/GHSA-82fw-gwwq-j7x9) | 5.1.2 |
| `tinypool` | 否 | critical | `<=2.1.1` | 经 `vitest`；原型污染 gadget 可致 RCE | [GHSA-5gmw-xhrv-c9v3](https://github.com/advisories/GHSA-5gmw-xhrv-c9v3)、[GHSA-85c8-ppgw-ccpr](https://github.com/advisories/GHSA-85c8-ppgw-ccpr) | 随 vitest 5.1.2 修复 |
| `@vitest/mocker` | 否 | moderate | `<=4.1.11` | 经 `vitest`；路径穿越/任意文件读取、代码注入 | [GHSA-82fw-gwwq-j7x9](https://github.com/advisories/GHSA-82fw-gwwq-j7x9)、[GHSA-qxg6-89mg-rqv8](https://github.com/advisories/GHSA-qxg6-89mg-rqv8) | 随 vitest 5.1.2 修复 |
| `zod` | 是 | high | `<4.6.6` | 生产依赖；超大受限集合校验可耗尽内存 | [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) | 4.6.7 |
| `katex` | 是 | low | `0.11.0 - 0.18.1` | 前端渲染；已有原型污染可绕过 trust 限制 | [GHSA-238p-pmpm-9mq7](https://github.com/advisories/GHSA-238p-pmpm-9mq7) | 0.18.2 |

## 风险判断

- `vitest` / `tinypool` / `@vitest/mocker` 只在测试期加载，不进入 Web 写作台或 MCP Server 运行时产物；但测试基础设施若处理不可信输入仍有风险，因此仍升级。
- `zod` 是生产依赖，用于校验 MCP 工具入参；攻击者可能构造超大集合触发内存耗尽。工具 schema 虽有 `max(12)` 等上限，仍应升级到修复版本。
- `katex` 漏洞级别 low，且本项目只渲染本地编辑内容；但 0.18.2 已修复且仍在 Tiptap peer 范围内，升级成本低。

## 升级决策

| 包 | 原版本 | 新版本 | 理由 |
|---|---|---|---|
| `vitest` | 3.2.7 | 5.1.2 | npm 推荐的完整修复版本；本机 Node 22.22.2 满足 `^22.12.0` |
| `zod` | 3.25.x | 4.6.7 | 修复 high；MCP SDK 1.32.2 声明支持 `^3.25 \|\| ^4.0` |
| `katex` | 0.16.47 | 0.18.2 | 0.18.2 已修复；**不用 0.19.1**，因为超出 Tiptap `^0.16.4 \|\| ^0.17.0 \|\| ^0.18.0` peer 范围 |

## 代码适配

Zod 4 删除/改变了旧内部字段访问方式：

- 原 `src/server.ts` 手写 `schemaToJsonSchema()`，依赖 `_def.typeName` 与 `schema.isOptional()`；
- Zod 4 下 `schema.isOptional()` 不存在，构建报 `TS2339`；
- 改为直接使用 Zod 4 内置 `z.toJSONSchema(tool.schema)` 生成 MCP `inputSchema`，并删除手写映射函数。

该改动同时提升了 schema 保真度（默认值、枚举、数组、可选项均由 Zod 官方转换）。

## 验证

升级后执行：

```bash
npm audit
npm run build
npm run build:web
npm test
npm run smoke
npm run smoke:agents
npx tsx src/index.ts doctor
```

结果：

- `npm audit`：`0 vulnerabilities`
- `build` / `build:web`：通过
- `tests`：85 passed（P4-2 新增 9 个 Flowing 对应用例，P4-3 新增 2 个，P5-0 新增 1 个划词上下文用例，P5-1 新增 2 个 decoration 数据用例，P5-2 新增 7 个导入用例，P5-3 新增 8 个分级索引用例，P5-4 新增 9 个建议与采纳用例）
- `smoke`：21 工具全链路通过（含 `search_tiered` 分组断言、冲突裁定与撤销）
- `smoke:agents`：WorkBuddy + DeepSeek Harness 双端通过，21 工具可见
- `doctor`：SAG / PDF / 工具全部 OK
- 前端首屏 JS 为 45.53 KB（P5-4 新增卡片建议 UI 后；导入面板 7.42 KB、知识源面板 5.33 KB 均独立 chunk），拆包未退化
- P5-2 将 `fflate@0.8.3`（原为 `docx` 的传递依赖）声明为直接依赖用于读取 DOCX zip，`npm install --offline` 后 `npm audit` 仍为 0 漏洞
- P5-3 复用已安装的 `@modelcontextprotocol/sdk@1.32.2` 客户端能力，未新增依赖；MCP 桥接测试用真实 stdio 子进程，无额外测试依赖
- P5-4 未新增依赖；建议生成复用核验时的模型调用，采纳逻辑为纯前端 ProseMirror 事务，后端只新增卡片字段与状态接口

## 备份

- `.trash/package.json.bak.20261204-audit`
- `.trash/package-lock.json.bak.20261204-audit`
- `.trash/npm-audit-20261204.json`（原始审计 JSON）
