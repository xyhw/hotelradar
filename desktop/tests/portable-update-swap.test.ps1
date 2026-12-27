$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ("HotelRadar swap test " + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
$helper = Join-Path $PSScriptRoot '..\src-tauri\scripts\portable-update-swap.ps1'
try {
  # Harmless executable fixtures: never launch/replace the user's actual application.
  $good = Join-Path $root 'good.exe'
  $bad = Join-Path $root 'bad.exe'
  Add-Type -TypeDefinition 'public class GoodUpdateFixture { public static void Main() { System.IO.File.WriteAllText(System.IO.Path.Combine(System.AppDomain.CurrentDomain.BaseDirectory, "started.txt"), "ready"); System.Threading.Thread.Sleep(30000); } }' -OutputAssembly $good -OutputType WindowsApplication
  Add-Type -TypeDefinition 'public class BadUpdateFixture { public static void Main() { System.Environment.Exit(1); } }' -OutputAssembly $bad -OutputType WindowsApplication
  foreach ($scenario in @('success', 'rollback', 'missing-stage', 'existing-backup')) {
    $dir = Join-Path $root ("$scenario 中文 ' folder")
    New-Item -ItemType Directory -Path $dir | Out-Null
    $current = Join-Path $dir 'renamed portable.exe'
    $workDir = Join-Path $dir '.hotelradar-update-test'
    New-Item -ItemType Directory -Path $workDir | Out-Null
    $staged = Join-Path $workDir 'update.exe'
    $script = Join-Path $workDir 'swap.ps1'
    Copy-Item -LiteralPath $helper -Destination $script
    if ($scenario -eq 'success') {
      Copy-Item -LiteralPath $bad -Destination $current
      Copy-Item -LiteralPath $good -Destination $staged
      $expected = (Get-FileHash -LiteralPath $good).Hash
    } else {
      Copy-Item -LiteralPath $good -Destination $current
      $expected = (Get-FileHash -LiteralPath $good).Hash
      if ($scenario -ne 'missing-stage') { Copy-Item -LiteralPath $bad -Destination $staged }
      if ($scenario -eq 'existing-backup') { Copy-Item -LiteralPath $good -Destination "$current.previous" }
    }
    & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script -Current $current -Staged $staged -OldProcessId 2147483647 -StartupGraceSeconds 1
    $expectedExit = if ($scenario -eq 'success') { 0 } else { 1 }
    if ($LASTEXITCODE -ne $expectedExit) { $details = if (Test-Path -LiteralPath "$current.update.log") { Get-Content -LiteralPath "$current.update.log" -Raw } else { '' }; throw "$scenario returned unexpected exit code $LASTEXITCODE $details" }
    if ((Get-FileHash -LiteralPath $current).Hash -ne $expected) { $details = Get-Content -LiteralPath "$current.update.log" -Raw; throw "$scenario left incorrect executable bytes: $details" }
    if ($scenario -in @('success', 'rollback') -and -not (Test-Path -LiteralPath (Join-Path $dir 'started.txt'))) { throw "$scenario did not restart the executable" }
    if ($scenario -eq 'success' -and (Test-Path -LiteralPath "$current.previous")) { throw 'Success did not clean backup' }
    if ($scenario -ne 'success' -and -not (Test-Path -LiteralPath "$current.update.log")) { throw "$scenario did not log failure" }
    Write-Output "PASS: $scenario (Unicode/spaces/apostrophe path)"
  }
} finally {
  Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.Id -Force -Confirm:$false }
  Remove-Item -LiteralPath $root -Recurse -Force -Confirm:$false
}
