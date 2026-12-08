# Sources (code + staged web resources built on the Mac).
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$src = 'C:\remede\src'
if (Test-Path $src) { Remove-Item -Recurse -Force $src }
New-Item -ItemType Directory -Force $src | Out-Null
Invoke-WebRequest '{{GET:source.tgz}}' -OutFile C:\remede\source.tgz -UseBasicParsing
Invoke-WebRequest '{{GET:web-build.tgz}}' -OutFile C:\remede\web-build.tgz -UseBasicParsing
tar -xzf C:\remede\source.tgz -C $src
New-Item -ItemType Directory -Force "$src\.web-build" | Out-Null
tar -xzf C:\remede\web-build.tgz -C "$src\.web-build"
Get-ChildItem $src | Select-Object Name | Format-Wide -Column 6
Get-ChildItem "$src\.web-build", "$src\.web-build\backend" | Select-Object FullName | Format-Table -HideTableHeaders
