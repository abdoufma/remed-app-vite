# Smoke test of the packaged server, then the LAN end-to-end scenario with both
# packaged apps. Printing goes to a paused test printer so jobs stay queued.
$ProgressPreference = 'SilentlyContinue'
$env:Path = "C:\Program Files\nodejs;$env:USERPROFILE\.bun\bin;$env:Path"
Set-Location C:\remede\src
if (-not (Get-Printer -Name 'REMED Test' -ErrorAction SilentlyContinue)) {
  Add-PrinterPort -Name 'C:\remede\print-test.pdf' -ErrorAction SilentlyContinue
  Add-Printer -Name 'REMED Test' -DriverName 'Microsoft Print To PDF' -PortName 'C:\remede\print-test.pdf'
}
Get-CimInstance Win32_Printer -Filter "Name='REMED Test'" | Invoke-CimMethod -MethodName Pause | Out-Null
"=== smoke"
bun scripts\smoke-mac.mjs 2>&1 | Where-Object { $_ -match 'PASS|PASSED|rror|fail' } | Select-Object -Last 20
"smoke exit $LASTEXITCODE"
"=== e2e"
bun scripts\e2e-lan.mjs "--print=REMED Test" 2>&1 | Where-Object { $_ -match '^(PASS|FAIL)|rror|Logs' } | Select-Object -Last 30
"e2e exit $LASTEXITCODE"
Get-Process | Where-Object { $_.ProcessName -match 'remed|postgres' } | Select-Object ProcessName, Id | Format-Table -AutoSize
Compress-Archive -Force -Path logs\e2e\* -DestinationPath C:\remede\e2e-win.zip
Invoke-WebRequest -Method Put -Uri '{{PUT:results/e2e-win.zip}}' -InFile C:\remede\e2e-win.zip -UseBasicParsing | Out-Null
"uploaded e2e artifacts"
