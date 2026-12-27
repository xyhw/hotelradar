param(
  [string]$Version,
  [string]$SigningKeyPath = (Join-Path $HOME '.hotelradar-keys\updater.key')
)
$ErrorActionPreference = 'Stop'
$desktopDir = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$configPath = Join-Path $PSScriptRoot '..\tauri.conf.json'
$cargoTomlPath = Join-Path $PSScriptRoot '..\Cargo.toml'
$cargoLockPath = Join-Path $PSScriptRoot '..\Cargo.lock'
$originalConfig = [IO.File]::ReadAllText($configPath)
$originalCargoToml = [IO.File]::ReadAllText($cargoTomlPath)
$originalCargoLock = [IO.File]::ReadAllText($cargoLockPath)
$config = $originalConfig | ConvertFrom-Json
if (-not $Version) { $Version = $config.version }
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw 'Portable online updates require a stable x.y.z version.' }
if (-not (Test-Path -LiteralPath $SigningKeyPath -PathType Leaf)) { throw "Signing key not found: $SigningKeyPath" }
$versionedConfig = $originalConfig -replace '"version"\s*:\s*"[^"]+"', ('"version": "' + $Version + '"')
$versionedCargoToml = $originalCargoToml -replace '(?m)^version\s*=\s*"[^"]+"', ('version = "' + $Version + '"')
$versionedCargoLock = [regex]::Replace($originalCargoLock, '(?ms)(\[\[package\]\]\s*\r?\nname = "desktop"\s*\r?\n)version = "[^"]+"', ('$1version = "' + $Version + '"'), 1)
if ($versionedConfig -eq $originalConfig -or $versionedCargoToml -eq $originalCargoToml -or $versionedCargoLock -eq $originalCargoLock) { throw 'Could not update all build version sources.' }
[IO.File]::WriteAllText($configPath, $versionedConfig, [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText($cargoTomlPath, $versionedCargoToml, [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText($cargoLockPath, $versionedCargoLock, [Text.UTF8Encoding]::new($false))
try {
  Push-Location $desktopDir
  try {
    $env:PATH = "$env:USERPROFILE\.cargo\bin;C:\BuildTools\VC\Tools\MSVC\14.44.35207\bin\Hostx64\x64;$env:PATH"
    & (Join-Path $desktopDir 'node_modules\.bin\tauri.cmd') build --no-bundle
    if ($LASTEXITCODE -ne 0) { throw "Tauri build failed with exit code $LASTEXITCODE" }
    $releaseExe = Join-Path $PSScriptRoot '..\target\release\desktop.exe'
    $dist = Join-Path $PSScriptRoot '..\..\dist\portable'
    New-Item -ItemType Directory -Force -Path $dist | Out-Null
    $portableExe = Join-Path $dist 'HotelRadar-portable-windows-x64.exe'
    Copy-Item -LiteralPath $releaseExe -Destination $portableExe -Force
    $tauri = Join-Path $desktopDir 'node_modules\.bin\tauri.cmd'
    & $tauri signer sign -f $SigningKeyPath --app-version $Version $portableExe
    if ($LASTEXITCODE -ne 0) { throw "Minisign signing failed with exit code $LASTEXITCODE" }
    $fixtureExe = Join-Path $desktopDir 'tests\portable-binary-fixture.exe'
    $fixtureSig = "$fixtureExe.sig"
    Copy-Item -LiteralPath $portableExe -Destination $fixtureExe -Force
    Copy-Item -LiteralPath "$portableExe.sig" -Destination $fixtureSig -Force
    $env:PATH = "$env:USERPROFILE\.cargo\bin;C:\BuildTools\VC\Tools\MSVC\14.44.35207\bin\Hostx64\x64;$env:PATH"
    cargo test --manifest-path (Join-Path $PSScriptRoot '..\Cargo.toml') --locked portable_update::tests
    if ($LASTEXITCODE -ne 0) { throw "Signed updater tests failed with exit code $LASTEXITCODE" }
    & (Join-Path $PSScriptRoot 'package-portable.ps1')
    if ($LASTEXITCODE -ne 0) { throw "Portable packaging failed with exit code $LASTEXITCODE" }
    $finalHash = (Get-FileHash -LiteralPath $portableExe -Algorithm SHA256).Hash.ToLowerInvariant()
    $zipPath = Join-Path $dist "HotelRadar-portable-windows-x64-$Version.zip"
    Write-Output "Built, signed, and verified portable release: $zipPath"
    Write-Output "SHA-256: $finalHash"
  } finally { Pop-Location }
} finally {
  [IO.File]::WriteAllText($configPath, $originalConfig, [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText($cargoTomlPath, $originalCargoToml, [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText($cargoLockPath, $originalCargoLock, [Text.UTF8Encoding]::new($false))
}
