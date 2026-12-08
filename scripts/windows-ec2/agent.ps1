# Remède Windows build agent. Runs at logon of the auto-logged-in Administrator
# (interactive session, so Electron windows and printing behave as on a real PC).
# It has no credentials and no inbound port: it reads numbered command scripts
# and writes their output through pre-signed S3 URLs listed in its config.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$root = 'C:\remede'
$config = Get-Content "$root\config.json" -Raw | ConvertFrom-Json
$nextFile = "$root\next.txt"
$deadlineFile = "$root\deadline.txt"

# Cost cap: the instance shuts down (and terminates) after its time limit.
if (-not (Test-Path $deadlineFile)) { (Get-Date).ToUniversalTime().AddHours([double]$config.hours).ToString('o') | Set-Content $deadlineFile }
$deadline = [datetime]::Parse((Get-Content $deadlineFile)).ToUniversalTime()

$n = 0
if (Test-Path $nextFile) { $n = [int](Get-Content $nextFile) }

while ($true) {
  if ((Get-Date).ToUniversalTime() -gt $deadline) { Stop-Computer -Force; break }
  try {
    $beat = "$(Get-Date -Format o) next=$n deadline=$($deadline.ToString('o'))"
    Invoke-WebRequest -Method Put -Uri $config.heartbeat -Body ([Text.Encoding]::UTF8.GetBytes($beat)) -UseBasicParsing | Out-Null
  } catch {}
  if ($n -ge $config.commands.Count) { Start-Sleep -Seconds 30; continue }
  $script = "$root\cmd-$n.ps1"
  try {
    Invoke-WebRequest -Uri $config.commands[$n] -OutFile $script -UseBasicParsing
  } catch {
    Start-Sleep -Seconds 6
    continue
  }
  $started = Get-Date
  $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script *>&1 | Out-String -Width 400
  $code = $LASTEXITCODE
  $output += "`n--- exit $code in $([int]((Get-Date) - $started).TotalSeconds) s"
  for ($try = 0; $try -lt 5; $try++) {
    try {
      Invoke-WebRequest -Method Put -Uri $config.outputs[$n] -Body ([Text.Encoding]::UTF8.GetBytes($output)) -UseBasicParsing | Out-Null
      break
    } catch { Start-Sleep -Seconds 5 }
  }
  $n++
  Set-Content $nextFile $n
}
