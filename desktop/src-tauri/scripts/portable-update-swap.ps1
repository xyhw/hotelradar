param(
  [Parameter(Mandatory=$true)][string]$Current,
  [Parameter(Mandatory=$true)][string]$Staged,
  [Parameter(Mandatory=$true)][int]$OldProcessId,
  [int]$StartupGraceSeconds = 8
)
$ErrorActionPreference = 'Stop'
$appDir = Split-Path -Parent $Current
$backup = "$Current.previous"
$log = "$Current.update.log"
$swapped = $false
$newProcess = $null
try {
  $deadline = [DateTime]::UtcNow.AddSeconds(60)
  while (Get-Process -Id $OldProcessId -ErrorAction Ignore) {
    if ([DateTime]::UtcNow -ge $deadline) { throw 'Old application did not exit within 60 seconds.' }
    Start-Sleep -Milliseconds 250
  }
  if (-not (Test-Path -LiteralPath $Current -PathType Leaf)) { throw 'Current executable is missing.' }
  if (-not (Test-Path -LiteralPath $Staged -PathType Leaf)) { throw 'Staged update is missing.' }
  if (Test-Path -LiteralPath $backup) { throw 'Previous backup still exists; refusing to overwrite it.' }
  [IO.File]::Replace($Staged, $Current, $backup)
  $swapped = $true
  $newProcess = Start-Process -FilePath $Current -WorkingDirectory $appDir -PassThru
  if ($newProcess.WaitForExit($StartupGraceSeconds * 1000)) { throw 'Updated application exited during startup.' }
  Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
  exit 0
} catch {
  $failure = $_.Exception.Message
  if ($swapped) {
    try {
      if ($newProcess -and -not $newProcess.HasExited) { $newProcess.Kill(); $newProcess.WaitForExit() }
      if (Test-Path -LiteralPath $Current) { Remove-Item -LiteralPath $Current -Force }
      [IO.File]::Move($backup, $Current)
      Start-Process -FilePath $Current -WorkingDirectory $appDir | Out-Null
      $failure += ' Previous application restored and restarted.'
    } catch { $failure += " Rollback failed: $($_.Exception.Message). Backup: $backup" }
  }
  try { $failure | Set-Content -LiteralPath $log -Encoding utf8 } catch {}
  exit 1
} finally {
  $workDir = Split-Path -Parent $PSCommandPath
  Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $workDir -PathType Container) {
    Remove-Item -LiteralPath $workDir -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue
  }
}
