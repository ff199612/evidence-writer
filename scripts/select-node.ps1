# Select the Node runtime whose module ABI matches the prebuilt better-sqlite3
# binary, then print its absolute path.
#
# Why this exists: better-sqlite3 is a native addon compiled for exactly one ABI
# (127 = Node 22). A machine-wide Node 24 (ABI 137) cannot dlopen it, and Task
# Scheduler sees a different PATH than an interactive shell, so "just use node
# from PATH" fails in a way that only shows up after a reboot. This script makes
# the choice explicit and verifiable instead of relying on PATH order.

$WantedAbi = '127'

# Order matters only for preference among equally valid runtimes.
$Candidates = @(
    "$env:USERPROFILE\.workbuddy\binaries\node\versions\22.23.4-6\node.exe"
    "$env:USERPROFILE\.workbuddy\binaries\node\versions\22.12.0\node.exe"
    'C:\Program Files\nodejs\node.exe'
)

# Probe with the bundled script so the check exercises the same Node binary that
# will later load the native module.
$Probe = Join-Path $PSScriptRoot 'probe-abi.mjs'

foreach ($candidate in $Candidates) {
    if (-not (Test-Path $candidate)) { continue }
    try {
        $abi = (& $candidate $Probe 2>$null | Out-String).Trim()
        if ($abi -eq $WantedAbi) { Write-Output $candidate; exit 0 }
    } catch {
        # A runtime that cannot even run the probe is not a candidate.
    }
}

Write-Error "no node.exe with ABI $WantedAbi found; run: npm rebuild better-sqlite3"
exit 1
