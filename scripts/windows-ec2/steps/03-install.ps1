# Electron project dependencies, then the backend's native modules for win32-x64
# (same versions as the Mac staging) in place of the macOS ones.
$ProgressPreference = 'SilentlyContinue'
$env:Path = "C:\Program Files\nodejs;$env:USERPROFILE\.bun\bin;$env:Path"
$src = 'C:\remede\src'
Set-Location $src
bun install 2>&1 | Select-Object -Last 15
# Bun does not run electron's download script on Windows: fetch the binary explicitly.
node node_modules\electron\install.js 2>&1 | Select-Object -Last 5
"electron.exe present: $(Test-Path node_modules\electron\dist\electron.exe)"
# Same for electron-winstaller, whose install script puts 7z.exe in place for Squirrel.
Push-Location node_modules\electron-winstaller; node script\select-7z-arch.js; Pop-Location
"7z.exe present: $(Test-Path node_modules\electron-winstaller\vendor\7z.exe)"
"--- native modules"
$native = 'C:\remede\native'
if (Test-Path $native) { Remove-Item -Recurse -Force $native }
New-Item -ItemType Directory -Force $native | Out-Null
@'
{ "private": true, "dependencies": {
  "pg": "8.16.3", "libsql": "0.5.17", "sharp": "0.34.5", "@resvg/resvg-js": "2.6.2",
  "@jitl/quickjs-singlefile-mjs-release-sync": "0.32.0", "embedded-postgres": "18.4.0-beta.17" } }
'@ | Set-Content "$native\package.json"
Set-Location $native
npm install --omit=dev --no-audit --no-fund 2>&1 | Select-Object -Last 10
$target = "$src\.web-build\backend\node_modules"
if (Test-Path $target) { Remove-Item -Recurse -Force $target }
robocopy "$native\node_modules" $target /E /NFL /NDL /NJH /NJS /NP | Out-Null
'{"platform":"win32","arch":"x64","builtAt":"' + (Get-Date).ToUniversalTime().ToString('o') + '","stagedFrom":"darwin"}' | Set-Content "$src\.web-build\build.json"
Get-ChildItem "$target\@embedded-postgres", "$target\@img", "$target\@libsql", "$target\@resvg" | Select-Object FullName | Format-Table -HideTableHeaders
Test-Path "$target\@embedded-postgres\windows-x64\native\bin\pg_ctl.exe"
