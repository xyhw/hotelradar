param(
  [Parameter(Mandatory=$true)][string]$Version,
  [string]$NotesFile,
  [string]$ReleaseDir = (Join-Path $PSScriptRoot '..\..\dist\portable'),
  [string]$SigningKeyPath = (Join-Path $HOME '.hotelradar-keys\updater.key'),
  [switch]$Publish
)
$ErrorActionPreference = 'Stop'
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw 'Online updates require a stable x.y.z version.' }
$config = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\tauri.conf.json') -Raw | ConvertFrom-Json
if ($config.version -ne $Version) { throw 'Version must match tauri.conf.json and the compiled executable.' }
$cargoVersion = ([regex]::Match([IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\Cargo.toml')), '(?m)^version\s*=\s*"([^"]+)"')).Groups[1].Value
if ($cargoVersion -ne $Version) { throw 'Cargo package version must match the release version.' }
if ($Version -match '-') { throw 'This updater tracks GitHub latest stable releases; prerelease versions cannot receive updates.' }
if (-not (Test-Path -LiteralPath $SigningKeyPath -PathType Leaf)) { throw "Signing key not found: $SigningKeyPath" }
$asset = Join-Path ([IO.Path]::GetFullPath($ReleaseDir)) 'HotelRadar-portable-windows-x64.exe'
$manifest = Get-Content -LiteralPath (Join-Path $ReleaseDir 'portable-manifest.json') -Raw | ConvertFrom-Json
if ($manifest.version -ne $Version -or $manifest.sha256 -ne (Get-FileHash -LiteralPath $asset -Algorithm SHA256).Hash.ToLowerInvariant()) { throw 'Portable manifest version/hash mismatch; rebuild and repackage first.' }
if (-not (Test-Path -LiteralPath (Join-Path $ReleaseDir 'hotelradar.portable') -PathType Leaf)) { throw 'Portable marker missing; package the full portable distribution first.' }
$swapTest = Join-Path $PSScriptRoot '..\..\tests\portable-update-swap.test.ps1'
& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $swapTest
if ($LASTEXITCODE -ne 0) { throw 'Windows updater swap/rollback smoke tests failed; not publishing.' }
$tauri = Join-Path $PSScriptRoot '..\..\node_modules\.bin\tauri.cmd'
if (-not (Test-Path -LiteralPath $tauri)) { throw 'Run npm install in desktop first.' }
# The private key remains in its file. The .sig is Tauri-encoded Minisign with signed version binding.
& $tauri signer sign -f $SigningKeyPath --app-version $Version $asset
if ($LASTEXITCODE -ne 0) { throw "Signing failed with exit code $LASTEXITCODE" }
$signature = "$asset.sig"
$zip = Join-Path $ReleaseDir "HotelRadar-portable-windows-x64-$Version.zip"
if (-not (Test-Path -LiteralPath $zip -PathType Leaf)) { throw "Portable ZIP not found: $zip" }
if (-not $Publish) { Write-Output 'Signed locally only. Nothing uploaded. Add -Publish explicitly to create a draft Release.'; return }
if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { throw 'GitHub CLI (gh) is required to publish.' }
if (-not $NotesFile -or -not (Test-Path -LiteralPath $NotesFile -PathType Leaf)) { throw 'Release notes file is required to publish.' }
$tag = "v$Version"
# Require an existing pushed tag. Never let gh silently tag unrelated remote HEAD.
& git -C (Join-Path $PSScriptRoot '..\..\..') ls-remote --exit-code --tags origin "refs/tags/$tag" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Push a reviewed release tag $tag first; this script does not push code." }
$existingReleases = & gh release list --repo xyhw/hotelradar --limit 100 --json tagName | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Could not query existing GitHub Releases; refusing to publish without a reliable duplicate check.' }
if (@($existingReleases | Where-Object { $_.tagName -eq $tag }).Count -gt 0) { throw "Release $tag already exists; refusing to replace it." }
& gh release create $tag $asset $signature $zip --repo xyhw/hotelradar --verify-tag --draft --title "HotelRadar $Version (portable)" --notes-file $NotesFile
if ($LASTEXITCODE -ne 0) { throw "gh release create failed with exit code $LASTEXITCODE" }
