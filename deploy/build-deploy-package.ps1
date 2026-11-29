# Builds deploy-package.zip: everything needed to host the full site (PHP API + MySQL) online.
# Run from the project root:  powershell -ExecutionPolicy Bypass -File deploy\build-deploy-package.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root 'deploy-package'
$zip = Join-Path $root 'deploy-package.zip'

if (Test-Path $out) { Remove-Item $out -Recurse -Force }
if (Test-Path $zip) { Remove-Item $zip -Force }
New-Item -ItemType Directory -Path $out | Out-Null

$files = @(
    '.htaccess', 'index.html', 'client-dashboard.html', 'site-config.js', 'manifest.webmanifest', 'icon.svg',
    'client-portal-banner.jpg', 'api\index.php', 'api\config.php', 'api\config.local.example.php',
    'api\admin-dashboard.js', 'api\private-reports\.htaccess', 'uploads\gallery\.htaccess',
    'database\report-import-template.csv'
)
foreach ($f in $files) {
    $src = Join-Path $root $f
    $dst = Join-Path $out $f
    New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
    Copy-Item $src $dst -Force
}

# Hosted SQL: shared hosts give you a ready-made database, so drop CREATE DATABASE / USE.
$sql = Get-Content (Join-Path $root 'database\jen_salon.sql') -Raw
$sql = [regex]::Replace($sql, '(?ms)^CREATE DATABASE.*?;\s*', '')
$sql = [regex]::Replace($sql, '(?m)^USE\s+\w+;\s*', '')
New-Item -ItemType Directory -Path (Join-Path $out 'database') -Force | Out-Null
Set-Content -Path (Join-Path $out 'database\jen_salon_hosted.sql') -Value $sql -Encoding UTF8

# Server config: prefilled with the RFID key from the firmware secrets so the ESP32 matches automatically.
$key = 'SAME_KEY_AS_FIRMWARE_secrets.h'
$secrets = Join-Path $root 'firmware\SalonRfidReader\secrets.h'
if (Test-Path $secrets) {
    $m = [regex]::Match((Get-Content $secrets -Raw), 'RFID_API_KEY\s*=\s*"([^"]+)"')
    if ($m.Success) { $key = $m.Groups[1].Value }
}
$cfg = (Get-Content (Join-Path $root 'api\config.local.example.php') -Raw).Replace('SAME_KEY_AS_FIRMWARE_secrets.h', $key)
[System.IO.File]::WriteAllText((Join-Path $out 'api\config.local.php'), $cfg, (New-Object System.Text.UTF8Encoding($false)))

# Zip with forward-slash entry names (works on Linux hosts).
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [System.IO.Compression.ZipFile]::Open($zip, 'Create')
try {
    Get-ChildItem $out -Recurse -File -Force | ForEach-Object {
        $rel = $_.FullName.Substring($out.Length + 1).Replace('\', '/')
        [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $_.FullName, $rel)
    }
} finally {
    $archive.Dispose()
}

Write-Output "Built: $zip"
Write-Output 'Next: follow DEPLOY_ONLINE.md (upload zip, import database/jen_salon_hosted.sql, edit api/config.local.php).'
Write-Output 'This zip contains your RFID key. Do NOT commit or share it.'
