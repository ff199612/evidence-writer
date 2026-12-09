# Evidence Writer 开机自启（方案 A）

Word 插件不能脱离本机服务进程运行，所以「打开 Word 就能用」= 服务必须在开机时自动起来。
这里用 Windows 计划任务实现，不依赖第三方工具，也不常驻托盘。

## 已安装状态

任务名 `EvidenceWriterService`，登录时自动启动，隐藏窗口，失败自动重试 3 次。

```powershell
Get-ScheduledTask -TaskName 'EvidenceWriterService' | Select-Object TaskName,State
Get-ScheduledTaskInfo -TaskName 'EvidenceWriterService'   # LastTaskResult 267009 = 正在运行
```

## 为什么不直接写 `.cmd`

试过 `.cmd` 启动器，栽在三个坑上，最终改用 PowerShell：

| 坑 | 现象 | 原因 |
| --- | --- | --- |
| Node ABI 不匹配 | `ERR_DLOPEN_FAILED`，NODE_MODULE_VERSION 127 vs 137 | `better-sqlite3` 是原生模块，按 ABI 127（Node 22）编译；系统装的 Node 24 是 ABI 137，加载失败 |
| PATH 不一致 | 交互式 shell 正常，计划任务里报错 | 计划任务看到的 PATH 与登录 shell 不同，`node` 解析到 `C:\Program Files\nodejs`（v24） |
| cmd 引号地狱 | `for /f` 取不到命令输出 | 嵌套反引号 + 中文路径，cmd 的转义规则无法可靠处理 |

现在的做法：`scripts/select-node.ps1` **按 ABI 选运行时**——依次尝试候选 node，跑一次
`probe-abi.mjs`，只接受输出 `127` 的那个。选型逻辑可验证，不依赖 PATH 顺序。

## 关键脚本

| 文件 | 作用 |
| --- | --- |
| `scripts/select-node.ps1` | 按 ABI 选出可用的 node.exe，打印绝对路径 |
| `scripts/probe-abi.mjs` | 打印当前 Node 的 `process.versions.modules` |
| `scripts/start-service.ps1` | 主启动器：选 node → 设环境变量 → 前台跑服务 |

**两个 .ps1 必须存为 UTF-8 with BOM。** PowerShell 5.1 按 ANSI 读取无 BOM 文件，
中文路径（`AI大赛\知识库目录`）会被当成字符串终止符，报「字符串缺少终止符」。

## 重建任务

```powershell
$root = 'C:\Users\93559\WorkBuddy\2026-12-04-09-21-18\evidence-writer'
$ps = Join-Path $root 'scripts\start-service.ps1'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$ps`"" `
  -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -Hidden
Register-ScheduledTask -TaskName 'EvidenceWriterService' -Action $action -Trigger $trigger `
  -Settings $settings -Description 'Evidence Writer local service for the Word add-in' -Force
```

`ExecutionTimeLimit = 0` 表示不限时，否则计划任务会在默认 3 天后杀掉服务。

## 排错

| 症状 | 检查 |
| --- | --- |
| 打不开插件 | `scripts\last-start.log`；`last-error.log` 有选 node 失败的记录 |
| 日志里有 `ERR_DLOPEN_FAILED` | node 版本与 `better-sqlite3` ABI 不符，跑 `npm rebuild better-sqlite3` |
| 端口被占 | `netstat -ano \| findstr :5173`，先杀占用进程 |
| 服务起来了但检索为空 | 检查 `/api/health`、`/api/model`、`/api/web-search` 三项配置 |

## 卸载

```powershell
Unregister-ScheduledTask -TaskName 'EvidenceWriterService' -Confirm:$false
```
