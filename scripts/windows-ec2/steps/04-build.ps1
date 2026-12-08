# Package and make both apps (Squirrel installers). Web resources are reused
# from the Mac staging (REMED_SKIP_WEB_BUILD=1) with Windows native modules.
$ProgressPreference = 'SilentlyContinue'
$env:Path = "C:\Program Files\nodejs;$env:USERPROFILE\.bun\bin;$env:Path"
Set-Location C:\remede\src
Get-ChildItem -Recurse -Force -Filter '._*' -ErrorAction SilentlyContinue | Remove-Item -Force
Test-Path node_modules\electron\dist\electron.exe
# Bun's Windows shims are .exe files (no .cmd).
$forge = '.\node_modules\.bin\electron-forge.exe'
$env:REMED_SKIP_WEB_BUILD = '1'
foreach ($flavor in 'server', 'client') {
  $env:REMED_FLAVOR = $flavor
  "=== make $flavor"
  $log = "C:\remede\make-$flavor.log"
  & cmd.exe /c "$forge make > $log 2>&1"
  "exit $LASTEXITCODE"
  Get-Content $log | Where-Object { $_ -match '✔|✖|Error|error|failed' } | Select-Object -Last 25
}
"=== outputs"
Get-ChildItem -Recurse out\make, out\client\make -File -ErrorAction SilentlyContinue | Select-Object @{n='MB';e={[math]::Round($_.Length/1MB,1)}}, FullName | Format-Table -AutoSize | Out-String -Width 300
