# Kazini Link installer for Windows.  Usage (PowerShell):  iwr https://YOUR-KAZINI/install/install.ps1 | iex
# Downloads one binary into %LOCALAPPDATA%\KaziniLink, checks its SHA-256 against the release manifest, and registers the kazini:// link handler for you only.
# No administrator rights needed. Set $env:KAZINI_RELEASE_URL (and optionally $env:KAZINI_UPDATE_KEY) first.
$ErrorActionPreference = "Stop"
if (-not $env:KAZINI_RELEASE_URL) { throw "Set KAZINI_RELEASE_URL to your Kazini release location (your admin has it)." }
$arch = if ([Environment]::Is64BitOperatingSystem) { if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" } } else { throw "32-bit Windows is not supported" }
$name = "kazini-link-win32-$arch.exe"
$dest = Join-Path $env:LOCALAPPDATA "KaziniLink"; New-Item -ItemType Directory -Force -Path $dest | Out-Null
$tmp = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString()); New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  Invoke-WebRequest "$($env:KAZINI_RELEASE_URL)/manifest.json" -OutFile "$tmp\manifest.json"
  Invoke-WebRequest "$($env:KAZINI_RELEASE_URL)/$name" -OutFile "$tmp\$name"
  $m = Get-Content "$tmp\manifest.json" -Raw | ConvertFrom-Json
  $want = ($m.artifacts | Where-Object { $_.os -eq "win32" -and $_.arch -eq $arch }).sha256
  $got = (Get-FileHash "$tmp\$name" -Algorithm SHA256).Hash.ToLower()
  if (-not $want -or $want -ne $got) { throw "Checksum mismatch. Nothing was installed." }
  if ($env:KAZINI_UPDATE_KEY) { & "$tmp\$name" verify-manifest "$tmp\manifest.json" $env:KAZINI_UPDATE_KEY | Out-Null; if ($LASTEXITCODE -ne 0) { throw "The release manifest signature is not valid. Nothing was installed." } } else { Write-Warning "KAZINI_UPDATE_KEY not set, so the manifest signature was not checked." }
  Copy-Item "$tmp\$name" "$dest\kazini-link.exe" -Force
  $k = "HKCU:\Software\Classes\kazini"
  New-Item -Path "$k\shell\open\command" -Force | Out-Null
  Set-ItemProperty -Path $k -Name "(default)" -Value "URL:Kazini Link"; Set-ItemProperty -Path $k -Name "URL Protocol" -Value ""
  Set-ItemProperty -Path "$k\shell\open\command" -Name "(default)" -Value "`"$dest\kazini-link.exe`" pair `"%1`""
  Write-Host "Installed $dest\kazini-link.exe"
  Write-Host "Next: kazini-link pair <your pairing code or kazini:// link>, then kazini-link run."
  Write-Host "On a work laptop, get your IT or security team's approval before you run it."
} finally { Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue }
