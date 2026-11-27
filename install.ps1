# Lyusic installer for Windows.
# Run in PowerShell:  iwr -useb https://raw.githubusercontent.com/surfer05/lyusic/main/install.ps1 | iex
# Run it again to update Lyusic, or after a Spotify update undoes it.
$ErrorActionPreference = "Stop"
$repo = "surfer05/lyusic"

if (-not (Get-Command spicetify -ErrorAction SilentlyContinue)) {
    Write-Host "Installing Spicetify (the tool that lets Spotify load Lyusic)..."
    Invoke-WebRequest -UseBasicParsing https://raw.githubusercontent.com/spicetify/cli/main/install.ps1 | Invoke-Expression
    $env:PATH = "$env:LOCALAPPDATA\spicetify;$env:PATH"
}

# Spicetify's own config folder; its first run may print a setup line before the path.
# When Spicetify refuses to run (it does as administrator), the last line is its message instead.
$userData = "$(spicetify path userdata 2>&1 | Select-Object -Last 1)".Trim()
$found = $false
try { $found = Test-Path -LiteralPath $userData -PathType Container } catch { }
if (-not $found) {
    Write-Host "Spicetify could not run:" -ForegroundColor Red
    spicetify path userdata 2>&1 | Write-Host
    Write-Host "If PowerShell was opened as Administrator, close it, open PowerShell normally and run the command again." -ForegroundColor Yellow
    throw "Lyusic was not installed."
}
$extDir = Join-Path $userData "Extensions"
New-Item -ItemType Directory -Force -Path $extDir | Out-Null
Write-Host "Downloading the latest Lyusic..."
Invoke-WebRequest -UseBasicParsing "https://github.com/$repo/releases/latest/download/lyusic.js" -OutFile (Join-Path $extDir "lyusic.js")

# Spicetify prints to stderr on harmless things; do not let that stop the script.
$ErrorActionPreference = "Continue"
# Remove-then-add keeps the extension listed exactly once.
spicetify config extensions lyusic.js- | Out-Null
spicetify config extensions lyusic.js

Write-Host "Applying to Spotify..."
spicetify apply
if ($LASTEXITCODE -ne 0) { spicetify backup apply }
Write-Host "Done. Open Spotify, then press Ctrl+Shift+L (or profile menu -> Lyusic) to paste your Groq key."
