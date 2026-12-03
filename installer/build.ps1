# Builds both setup files:
#   installer\output\Ke5ucy's Allmap Setup.exe       (online: downloads Node.js and .NET while installing)
#   installer\output\Ke5ucy's Allmap Setup Full.exe  (offline: everything inside)
#
# Steps: compile the launcher and the audio helper, copy a clean program tree
# (no settings, logs, heard lists, map caches or personal files) to
# installer\stage, install the production node_modules there, then run Inno
# Setup twice.
#
# Needs: .NET 8 SDK, Node.js/npm, Inno Setup 6, and installer\cache\ holding
# node.exe, windowsdesktop-runtime-8-win-x64.exe, zadig.exe and drivers\
# (fetch-cache.ps1 fills the downloadable ones).

$ErrorActionPreference = 'Stop'
$here  = Split-Path -Parent $MyInvocation.MyCommand.Path
$root  = Split-Path -Parent $here
$stage = Join-Path $here 'stage'
$app   = Join-Path $stage 'app'
$cache = Join-Path $here 'cache'
# dotnet publish breaks on an output path containing an apostrophe, so it builds here
$tmpBuild = Join-Path $env:TEMP 'ke5ucy-allmap-build'

$iscc = @("$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe", "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe", "$env:ProgramFiles\Inno Setup 6\ISCC.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) { throw 'Inno Setup 6 (ISCC.exe) not found' }
foreach ($f in 'node.exe', 'windowsdesktop-runtime-8-win-x64.exe', 'zadig.exe', 'drivers') {
  if (-not (Test-Path (Join-Path $cache $f))) { throw "installer\cache\$f is missing" }
}

# ARDOP for Winlink HF: ardopcf (MIT, github.com/pflarue/ardop), a pinned release,
# fetched once into modules\winlink\bin (git-ignored like the other programs there)
$ardopVer = '1.0.4.1.3'
$ardopExe = Join-Path $root 'modules\winlink\bin\ardopcf.exe'
if (-not (Test-Path $ardopExe)) {
  New-Item -ItemType Directory -Force (Split-Path $ardopExe) | Out-Null
  Invoke-WebRequest -UseBasicParsing "https://github.com/pflarue/ardop/releases/download/$ardopVer/ardopcf_amd64_Windows_64.exe" -OutFile $ardopExe
}

function Copy-Tree($src, $dst, [string[]]$excludeDirs = @(), [string[]]$excludeFiles = @()) {
  $args = @($src, $dst, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP')
  if ($excludeDirs.Count)  { $args += '/XD'; $args += $excludeDirs }
  if ($excludeFiles.Count) { $args += '/XF'; $args += $excludeFiles }
  & robocopy @args | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy failed: $src" }
}

Write-Host '== clean stage'
foreach ($d in $stage, $tmpBuild) { if (Test-Path $d) { Remove-Item -Recurse -Force $d } }
New-Item -ItemType Directory -Force $app | Out-Null

Write-Host '== launcher'
& dotnet publish (Join-Path $root 'launcher\AllmapLauncher.csproj') -c Release -o (Join-Path $tmpBuild 'launcher') --nologo -v q
if ($LASTEXITCODE) { throw 'launcher build failed' }
Get-ChildItem (Join-Path $tmpBuild 'launcher') -File | Where-Object { $_.Extension -ne '.pdb' } | Copy-Item -Destination $app

Write-Host '== audio helper'
& dotnet publish (Join-Path $root 'modules\aprs\helper\AprsAudio.csproj') -c Release -o (Join-Path $tmpBuild 'aprsaudio') --nologo -v q
if ($LASTEXITCODE) { throw 'audio helper build failed' }

Write-Host '== program files'
Get-ChildItem $root -File | Where-Object { $_.Extension -in '.js', '.json' -and $_.Name -notlike "Ke5ucy*" } | Copy-Item -Destination $app
Copy-Item (Join-Path $root 'VERSION.txt') $app
Copy-Tree (Join-Path $root 'public') (Join-Path $app 'public') @((Join-Path $root 'public\maps'))
# Base map and reference data go in separate folders so setup can install them
# only when missing (Update never replaces map or data files).
New-Item -ItemType Directory -Force (Join-Path $stage 'basemap'), (Join-Path $stage 'refdata') | Out-Null
Copy-Item (Join-Path $root 'public\maps\world.pmtiles'), (Join-Path $root 'public\maps\us-overview.pmtiles') (Join-Path $stage 'basemap')
Copy-Tree (Join-Path $root 'data') (Join-Path $stage 'refdata') @() @('repeaters*.csv')   # repeaters = your own RepeaterBook export, not shipped

Write-Host '== modules'
New-Item -ItemType Directory -Force (Join-Path $stage 'profiles') | Out-Null
foreach ($m in Get-ChildItem (Join-Path $root 'modules') -Directory) {
  if (-not (Test-Path (Join-Path $m.FullName 'manifest.json'))) { continue }
  $dst = Join-Path $stage "modules\$($m.Name)"
  Copy-Tree $m.FullName $dst @((Join-Path $m.FullName 'data'), (Join-Path $m.FullName 'helper'), (Join-Path $m.FullName 'catProfiles')) @('*.log', '*.sqlite', '*.pdb')
  $bin = Join-Path $dst 'bin'
  if (Test-Path (Join-Path $bin 'aprsaudio.exe')) {
    Remove-Item (Join-Path $bin 'aprsaudio.*') -Force
    Get-ChildItem (Join-Path $tmpBuild 'aprsaudio') -File | Where-Object { $_.Extension -ne '.pdb' } | Copy-Item -Destination $bin
  }
}
Copy-Item (Join-Path $root 'modules\radioControl\catProfiles\*.json') (Join-Path $stage 'profiles')

Write-Host '== node_modules (production only)'
Push-Location $app
$ErrorActionPreference = 'Continue'   # npm writes notices to stderr
& cmd /c "npm ci --omit=dev --no-audit --no-fund --loglevel=error --update-notifier=false 2>&1" | Out-Host
$npmExit = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
Pop-Location
if ($npmExit) { throw 'npm ci failed' }

Write-Host '== check: no personal or runtime data in stage'
$bad = Get-ChildItem $stage -Recurse -File | Where-Object {
  $_.FullName -match '\\(config|data)\\' -and $_.FullName -notmatch '\\node_modules\\' -and $_.FullName -notmatch '\\refdata\\'
}
if ($bad) { $bad.FullName; throw 'stage contains config/data files' }

Write-Host '== Inno Setup'
& $iscc /Q (Join-Path $here 'allmap.iss')
if ($LASTEXITCODE) { throw 'online setup build failed' }
& $iscc /Q /DFULL (Join-Path $here 'allmap.iss')
if ($LASTEXITCODE) { throw 'full setup build failed' }
Get-ChildItem (Join-Path $here 'output') | Select-Object Name, @{n='MB';e={[math]::Round($_.Length/1MB,1)}}
