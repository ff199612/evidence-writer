# P5-8 编辑能力强化 / Word 式修订 / 图片 OCR 核查

本轮补齐写作台的三块能力，全部本地优先，不引入任何外部服务依赖。

## 一、基本编辑能力

| 能力 | 位置 | 说明 |
|---|---|---|
| 撤销 / 重做 | 格式行最左 | `Ctrl/Cmd+Z`、`Ctrl/Cmd+Shift+Z` |
| 字体 / 字号 / 颜色 | 格式行 | 仿宋/宋体/黑体/楷体/Times；小四→二号；颜色选择器 |
| 上标 / 下标 / 删除线 / 清除格式 | 格式行 | 基于 TextStyle 与独立 mark |
| 左/中/右/两端对齐 | 格式行 | 段落级 textAlign |
| 分割线 | 格式行 | Tiptap horizontalRule |
| 查找替换 | 格式行「查找」或 `Ctrl/Cmd+F` | 高亮全部命中、上一个/下一个、替换单个/全部 |
| 图片 | 格式行「🖼 图片」 | 上传后插入正文，点击图片进入 OCR 核查 |
| H3 / H4 | 标题行 | 标题层级扩到 4 级 |

上述格式在 DOCX 导出中均保留：字体、字号（pt→half-point）、颜色、对齐、上下标、分割线写入真实 Word 属性。

## 二、Word 式修订（Track Changes）

开启工具条「○ 修订」后，所有输入、粘贴、退格/删除都会被记录，而不是直接改动正文：

- **新增**：绿色下划线 `<ins data-revision="insertion">`
- **删除**：红色删除线 `<del data-revision="deletion">`，文字仍保留在文档中，不丢失
- 每条修订带 author / time / 唯一 id；署名可在「修订 N」面板修改（`localStorage` 持久化）
- 面板支持逐条「接受 / 拒绝 / 定位」，以及「全部接受 / 全部拒绝」
- 处理顺序按文档从后往前，避免位置漂移导致误改
- 关闭修订后正常编辑，已有修订标记继续保留

实现位于 `web/src/revisions.ts`：两个 ProseMirror Mark + 一个拦截 `handleTextInput` / `handleKeyDown` / `handlePaste` 的 Plugin；修订开关通过 transaction meta 切换。

## 三、图片 OCR 核查

流程：

1. 格式行「🖼 图片」上传本地 PNG/JPG/WebP/GIF/BMP（≤24MB，校验文件头），图片落到 `<dataDir>/images/<uuid>.<ext>`，草稿只保存 `/api/image/<id>` 引用。
2. 点击正文中的图片，弹出 OCR 对话框：
   - 在图上拖拽框选需要核查的区域（按显示尺寸比例换算回原图像素坐标）
   - 或点「识别整张图片」
3. 后端 `POST /api/ocr` 用 `tesseract.js` + 本地 `@tesseract.js-data/chi_sim` 语言包离线识别（`chi_sim+eng`），返回文字与置信度。Worker 懒加载并复用，冷启动约 1–2 秒，单张约 300ms。
4. 识别文字可直接「核查这段文字」（复用现有 `/api/verify` 证据链与卡片）或「插入正文」。

**隐私边界**：OCR 完全离线，图片和识别文字都不出本机；联网核查仍需用户单独开启。

**DOCX 导出**：草稿 HTML 里的 `<img src="/api/image/...">` 通过 `imageResolver` 读回二进制，作为真实 Word 图片嵌入（已实测导出的 DOCX 含 `word/media/image1.png` 与 `<w:drawing>`）。

## 相关文件

- `web/src/editor-extensions.ts`：字号 TextStyle 属性、查找高亮 decoration
- `web/src/revisions.ts`：修订 mark、拦截插件、接受/拒绝
- `web/src/Editor.tsx`：工具条、查找替换面板、修订面板、OCR 对话框
- `src/ocr.ts`：离线 OCR 引擎封装
- `src/image-store.ts`：图片落盘与读取（含路径穿越防护）
- `src/web/api.ts`：`/api/image/upload`、`/api/image/:id`、`/api/ocr`，导出时注入 imageResolver
- `src/html-docx.ts`：新增样式、上下标、修订标记、分割线、图片解析
- `tests/p5-8.test.ts`：8 个专项用例

## 已知限制

- OCR 依赖 `chi_sim` 语言包约 20MB（已作为 npm 依赖本地安装，不联网下载）
- 修订模式下，AI 生成/一键采纳等程序化插入走的是命令式写入，不会被标记为修订；手动输入、粘贴、删除均可留痕
- 表格样式仍按 GB/T 9704 简化处理，不做复杂合并单元格
- 图片在 DOCX 中按固定 480×320 缩放，未读取原始比例
