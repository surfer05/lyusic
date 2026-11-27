# Lyusic installer for Windows.
# Run in PowerShell (opened normally, not as administrator):
#   iwr -useb https://raw.githubusercontent.com/surfer05/lyusic/main/install.ps1 | iex
# It sets up everything: the Spotify app from spotify.com (replacing the Microsoft Store one if
# you say yes), Spicetify, and Lyusic. Run it again to update Lyusic, or after a Spotify update
# undoes it.
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"   # Invoke-WebRequest is very slow with the progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$repo = "surfer05/lyusic"
$spotifyDir = Join-Path $env:APPDATA "Spotify"
$spotifyExe = Join-Path $spotifyDir "Spotify.exe"
$spicetifyDir = Join-Path $env:LOCALAPPDATA "spicetify"

# Spotify runs as a normal user and cannot read files an administrator patched, and Spicetify
# refuses to run as administrator. A PowerShell opened normally is not administrator here.
$me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if ($me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "This PowerShell is running as Administrator." -ForegroundColor Red
    Write-Host "Close it, open PowerShell normally (not as Administrator) and run the command again." -ForegroundColor Yellow
    throw "Lyusic was not installed."
}

# ---- 1. Spotify from spotify.com ----
# The Microsoft Store version keeps its files locked, so nothing can load Lyusic into it.
$storeSpotify = $null
try { $storeSpotify = Get-AppxPackage -Name "SpotifyAB.SpotifyMusic" -ErrorAction SilentlyContinue } catch { }
if ($storeSpotify) {
    Write-Host ""
    Write-Host "You have Spotify from the Microsoft Store. Lyusic only works with the Spotify app from spotify.com." -ForegroundColor Yellow
    Write-Host "Your account, playlists and likes stay the same. You sign in again, and downloaded songs need downloading again."
    $answer = Read-Host "Replace the Microsoft Store Spotify with the spotify.com app now? (Y/N)"
    if ($answer -notmatch '^\s*[Yy]') { throw "Lyusic was not installed: it needs the Spotify app from spotify.com." }
    Write-Host "Removing the Microsoft Store Spotify..."
    Get-Process -Name Spotify -ErrorAction SilentlyContinue | Stop-Process -Force
    $storeSpotify | Remove-AppxPackage
}

if (-not (Test-Path $spotifyExe)) {
    Write-Host "Installing Spotify from spotify.com..."
    $setup = Join-Path $env:TEMP "SpotifySetup.exe"
    Invoke-WebRequest -UseBasicParsing "https://download.scdn.co/SpotifySetup.exe" -OutFile $setup
    # No -Wait: Windows PowerShell would also wait for the Spotify the setup starts at the end.
    Start-Process -FilePath $setup -ArgumentList "/silent" | Out-Null
    # The setup downloads the app; wait until it is really there.
    for ($i = 0; $i -lt 150 -and -not (Test-Path (Join-Path $spotifyDir "Apps\xpui.spa")); $i++) { Start-Sleep 2 }
    if (-not (Test-Path $spotifyExe)) {
        throw "Spotify did not install. Install it from https://www.spotify.com/download, then run this again."
    }
}

# Spotify writes its settings file on its first start; Spicetify needs it.
$prefs = Join-Path $spotifyDir "prefs"
if (-not (Test-Path $prefs)) {
    Write-Host "Starting Spotify once so it sets itself up..."
    if (-not (Get-Process -Name Spotify -ErrorAction SilentlyContinue)) { Start-Process -FilePath $spotifyExe }
    for ($i = 0; $i -lt 90 -and -not (Test-Path $prefs); $i++) { Start-Sleep 2 }
    if (-not (Test-Path $prefs)) { throw "Spotify did not finish setting up. Open Spotify once, then run this again." }
}

# ---- 2. Spicetify (the tool that lets Spotify load Lyusic) ----
if (-not (Get-Command spicetify -ErrorAction SilentlyContinue)) {
    if (Test-Path (Join-Path $spicetifyDir "spicetify.exe")) {
        $env:PATH = "$spicetifyDir;$env:PATH"
    }
    else {
        Write-Host "Installing Spicetify..."
        # The latest version from the release page's redirect (…/releases/tag/v2.46.7).
        # Not the GitHub API: it limits requests per network and can refuse.
        $page = Invoke-WebRequest -UseBasicParsing "https://github.com/spicetify/cli/releases/latest"
        $finalUrl = if ($page.BaseResponse.ResponseUri) { $page.BaseResponse.ResponseUri.AbsoluteUri } else { $page.BaseResponse.RequestMessage.RequestUri.AbsoluteUri }
        if ($finalUrl -notmatch '/tag/v([0-9.]+)$') { throw "Could not find the latest Spicetify version ($finalUrl)." }
        $version = $Matches[1]
        $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } elseif ([Environment]::Is64BitOperatingSystem) { "x64" } else { "x32" }
        $zip = Join-Path $env:TEMP "spicetify.zip"
        Invoke-WebRequest -UseBasicParsing "https://github.com/spicetify/cli/releases/download/v$version/spicetify-$version-windows-$arch.zip" -OutFile $zip
        New-Item -ItemType Directory -Force -Path $spicetifyDir | Out-Null
        Expand-Archive -Path $zip -DestinationPath $spicetifyDir -Force
        Remove-Item $zip -Force
        # Keep it on PATH for later runs too.
        $userPath = [Environment]::GetEnvironmentVariable("PATH", "User")
        if (($userPath -split ';') -notcontains $spicetifyDir) {
            [Environment]::SetEnvironmentVariable("PATH", "$userPath;$spicetifyDir", "User")
        }
        $env:PATH = "$spicetifyDir;$env:PATH"
    }
}

# ---- 3. Lyusic ----
# Spicetify's own config folder; its first run may print a setup line before the path.
# When Spicetify refuses to run, the last line is its message instead.
$userData = "$(spicetify path userdata 2>&1 | Select-Object -Last 1)".Trim()
$found = $false
try { $found = Test-Path -LiteralPath $userData -PathType Container } catch { }
if (-not $found) {
    Write-Host "Spicetify could not run:" -ForegroundColor Red
    spicetify path userdata 2>&1 | Write-Host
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

Write-Host "Applying to Spotify (Spotify restarts)..."
spicetify apply
if ($LASTEXITCODE -ne 0) { spicetify backup apply }
if ($LASTEXITCODE -ne 0) { throw "Spicetify could not patch Spotify. Send a screenshot of this window." }

Write-Host ""
Write-Host "Done. Sign in to Spotify if it asks, then press Ctrl+Shift+L to paste your Groq key." -ForegroundColor Green
