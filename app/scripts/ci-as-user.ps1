# CI only: run a command line as a normal (non-administrator) user and wait for it.
# GitHub's Windows machines run as administrator; runas /trustlevel:0x20000 drops that, like a
# PowerShell or a double-click by a regular user. Output goes to C:\lyusic-ci\<Name>.log.
param(
    [Parameter(Mandatory)] [string] $Command,
    [Parameter(Mandatory)] [string] $Name,
    [int] $Minutes = 20
)
$ErrorActionPreference = "Stop"
$dir = "C:\lyusic-ci"
New-Item -ItemType Directory -Force $dir | Out-Null
$log = Join-Path $dir "$Name.log"
$done = Join-Path $dir "$Name.exit"
Remove-Item $done, $log -ErrorAction SilentlyContinue
Set-Content -Encoding ASCII (Join-Path $dir "$Name.cmd") "@echo off`r`n$Command > `"$log`" 2>&1`r`necho %errorlevel% > `"$done`"`r`n"
runas /trustlevel:0x20000 "cmd /c `"$dir\$Name.cmd`""
$end = (Get-Date).AddMinutes($Minutes)
while (-not (Test-Path $done) -and (Get-Date) -lt $end) { Start-Sleep 2 }
if (Test-Path $log) { Get-Content $log }
if (-not (Test-Path $done)) { throw "$Name did not finish within $Minutes minutes" }
$code = (Get-Content $done | Select-Object -First 1).Trim()
if ($code -ne "0") { throw "$Name failed with exit code $code" }
