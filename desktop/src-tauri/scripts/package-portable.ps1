param(
  [string]$SourceExe = (Join-Path $PSScriptRoot '..\target\release\desktop.exe'),
  [string]$OutputDir = (Join-Path $PSScriptRoot '..\..\dist\portable')
)
$ErrorActionPreference = 'Stop'
$config = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\tauri.conf.json') -Raw | ConvertFrom-Json
$Version = $config.version
if ($Version -match '-') { throw 'Portable updater requires a stable x.y.z release version; prerelease builds are not eligible.' }
if (-not (Test-Path -LiteralPath $SourceExe -PathType Leaf)) { throw "Executable not found: $SourceExe" }
$OutputDir = [IO.Path]::GetFullPath($OutputDir)
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
$target = Join-Path $OutputDir 'HotelRadar-portable-windows-x64.exe'
if (-not [string]::Equals([IO.Path]::GetFullPath($SourceExe), [IO.Path]::GetFullPath($target), [StringComparison]::OrdinalIgnoreCase)) { Copy-Item -LiteralPath $SourceExe -Destination $target -Force }
Set-Content -LiteralPath (Join-Path $OutputDir 'hotelradar.portable') -Value 'HotelRadar portable distribution' -Encoding utf8
$meta = [ordered]@{
  version = $Version
  file = [IO.Path]::GetFileName($target)
  size = (Get-Item -LiteralPath $target).Length
  sha256 = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()
}
$manifest = Join-Path $OutputDir 'portable-manifest.json'
$meta | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $manifest -Encoding utf8
$sigPath = "$target.sig"
$zip = Join-Path $OutputDir "HotelRadar-portable-windows-x64-$Version.zip"
$zipEntries = @($target, (Join-Path $OutputDir 'hotelradar.portable'), $manifest)
if (Test-Path -LiteralPath $sigPath -PathType Leaf) { $zipEntries += $sigPath }
Compress-Archive -LiteralPath $zipEntries -DestinationPath $zip -Force
$swapTest = Join-Path $PSScriptRoot '..\..\tests\portable-update-swap.test.ps1'
& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $swapTest
if ($LASTEXITCODE -ne 0) { throw 'Windows update swap/rollback smoke tests failed; portable ZIP not accepted.' }
Write-Output "Portable distribution (extract the entire ZIP): $zip"
$meta | ConvertTo-Json -Depth 4 | Write-Output
