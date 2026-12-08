# Node 22 LTS (the version package.json pins) and Bun.
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$node = '22.14.0'
if (-not (Test-Path 'C:\Program Files\nodejs\node.exe')) {
  Invoke-WebRequest "https://nodejs.org/dist/v$node/node-v$node-x64.msi" -OutFile C:\remede\node.msi -UseBasicParsing
  Start-Process msiexec.exe -ArgumentList '/i', 'C:\remede\node.msi', '/qn', '/norestart' -Wait
}
if (-not (Test-Path "$env:USERPROFILE\.bun\bin\bun.exe")) {
  Invoke-WebRequest 'https://bun.sh/install.ps1' -OutFile C:\remede\bun-install.ps1 -UseBasicParsing
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\remede\bun-install.ps1
}
$env:Path = "C:\Program Files\nodejs;$env:USERPROFILE\.bun\bin;$env:Path"
"node $(node -v) / npm $(npm -v) / bun $(bun -v)"
Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, @{n='RAM GB';e={[math]::Round($_.TotalVisibleMemorySize/1MB,1)}} | Format-List
Get-PSDrive C | Select-Object Used, Free | Format-List
"user: $env:USERNAME session: $((Get-Process -Id $PID).SessionId)"
