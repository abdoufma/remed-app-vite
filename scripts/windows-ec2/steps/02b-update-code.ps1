# Replace the code with a newer source.tgz, keeping node_modules and .web-build.
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
Invoke-WebRequest '{{GET:source.tgz}}' -OutFile C:\remede\source.tgz -UseBasicParsing
tar -xzf C:\remede\source.tgz -C C:\remede\src
Get-ChildItem -Recurse -Force -Filter '._*' C:\remede\src -ErrorAction SilentlyContinue | Where-Object { $_.FullName -notmatch '\\node_modules\\' } | Remove-Item -Force
Select-String -Path C:\remede\src\forge.config.ts -Pattern 'win32metadata' | Select-Object -First 1 | ForEach-Object { $_.Line.Trim() }
