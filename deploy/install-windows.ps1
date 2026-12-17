# Io Windows Installer (WSL2 backend)
# Sets up an isolated WSL2 Linux workspace for Io without touching your existing WSL distros.
# Run as a normal user in PowerShell (requires WSL2 enabled: `wsl --install --no-distribution`).
$ErrorActionPreference = "Stop"

$IoHome = Join-Path $env:USERPROFILE ".io"
$KitDir = Join-Path $IoHome "kit"
New-Item -ItemType Directory -Force -Path $IoHome, $KitDir | Out-Null

Write-Host "1/4 Checking Windows WSL2..."
$wslCheck = & wsl.exe --status 2>&1
if ($LASTEXITCODE -ne 0) {
  Write-Error "WSL2 is not installed or enabled. Run once as Administrator: wsl --install --no-distribution   then reboot."
  exit 1
}

Write-Host "2/4 Checking Deno runtime..."
$DenoBin = Join-Path $IoHome "bin\deno.exe"
if (-not (Test-Path $DenoBin)) {
  New-Item -ItemType Directory -Force -Path (Split-Path $DenoBin) | Out-Null
  $zip = Join-Path $env:TEMP "deno-x86_64-pc-windows-msvc.zip"
  Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip" -OutFile $zip
  Expand-Archive -Path $zip -DestinationPath (Split-Path $DenoBin) -Force
  Remove-Item $zip -Force
}

Write-Host "3/4 Fetching Debian 13 minimal rootfs for isolated Io WSL2 distro..."
$Rootfs = Join-Path $KitDir "rootfs.tar.gz"
if (-not (Test-Path $Rootfs)) {
  Invoke-WebRequest -UseBasicParsing -Uri "https://cloud.debian.org/images/cloud/trixie/latest/debian-13-generic-amd64.tar.xz" -OutFile "$Rootfs.tmp"
  Move-Item "$Rootfs.tmp" $Rootfs -Force
}

Write-Host "4/4 Ready! Io Windows WSL2 workspace kit installed at $IoHome"
Write-Host "    Start Io with: $DenoBin run --allow-all <io-repo>\src\cli.ts"
