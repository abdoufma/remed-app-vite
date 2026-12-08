# Replace the staged backend bundle and public assets (keeps the Windows node_modules).
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$env:Path = "C:\Program Files\nodejs;$env:USERPROFILE\.bun\bin;$env:Path"
$backend = 'C:\remede\src\.web-build\backend'
Invoke-WebRequest '{{GET:backend.tgz}}' -OutFile C:\remede\backend.tgz -UseBasicParsing
Remove-Item -Recurse -Force "$backend\dist", "$backend\public"
tar -xzf C:\remede\backend.tgz -C C:\remede\src\.web-build
Get-ChildItem -Force "$backend\public" | Select-Object Name | Format-Wide -Column 4
"product remed in bundle: $((Select-String -Path "$backend\dist\app.cjs" -Pattern 'product: \"remed\"' -SimpleMatch | Measure-Object).Count)"
Push-Location C:\remede\src\node_modules\electron-winstaller; node script\select-7z-arch.js; Pop-Location
"7z.exe present: $(Test-Path C:\remede\src\node_modules\electron-winstaller\vendor\7z.exe)"
Remove-Item -Recurse -Force C:\remede\src\out -ErrorAction SilentlyContinue
