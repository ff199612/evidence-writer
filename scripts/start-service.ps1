# Evidence Writer service launcher.
#
# Runs the HTTP service that backs the Word task pane. Designed for Windows Task
# Scheduler ("at log on"), but also safe to run by hand.
#
# The Node runtime is chosen by module ABI rather than by PATH, because
# better-sqlite3 is a native addon compiled for exactly one ABI and a machine-wide
# Node upgrade otherwise breaks the service at boot with an opaque dlopen error.

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

$LogFile = Join-Path $PSScriptRoot 'last-start.log'
$ErrFile = Join-Path $PSScriptRoot 'last-error.log'

function Write-Log([string]$Text) {
    $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    Add-Content -Path $LogFile -Value "[$stamp] $Text" -Encoding utf8
}

try {
    $node = & (Join-Path $PSScriptRoot 'select-node.ps1')
    if (-not $node) { throw 'select-node.ps1 returned no runtime' }
} catch {
    Set-Content -Path $ErrFile -Value $_.Exception.Message -Encoding utf8
    exit 1
}

Write-Log "starting with $node (root: $Root)"

# SAG knowledge base. Setting this here keeps the non-ASCII folder name out of a
# .cmd file, where cmd.exe would mangle it.
$SagDir = Join-Path $env:USERPROFILE 'OneDrive\AI大赛\知识库目录'
if (Test-Path $SagDir) {
    $env:SAG_DIRECTORY = $SagDir
    Write-Log "SAG_DIRECTORY=$SagDir"
}

$env:WEB_PORT = '5173'
# Trace add-in page requests. A blank task pane is otherwise undebuggable: this
# records whether Word asked for the page at all, and under which Host header.
$env:EVIDENCE_WRITER_ADDIN_LOG = Join-Path $PSScriptRoot 'addin-requests.log'
$env:WEB_HTTPS_PORT = '5174'
$key = Join-Path $Root 'certs\127.0.0.1.key.pem'
$cert = Join-Path $Root 'certs\127.0.0.1.cert.pem'
if ((Test-Path $key) -and (Test-Path $cert)) {
    $env:WEB_TLS_KEY = $key
    $env:WEB_TLS_CERT = $cert
}

$tsx = Join-Path $Root 'node_modules\tsx\dist\cli.mjs'
$entry = Join-Path $Root 'src\index.ts'

# Run in the foreground: Task Scheduler treats this process as the task, so the
# task shows Running while the service is up and stops when it exits.
& $node $tsx $entry web 2>&1 | ForEach-Object { Add-Content -Path $LogFile -Value $_ -Encoding utf8 }
