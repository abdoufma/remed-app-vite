# Installs both Squirrel setups silently, checks the installed apps and
# shortcuts, starts the installed server, then uninstalls everything.
$ProgressPreference = 'SilentlyContinue'
Set-Location C:\remede\src
$setups = Get-ChildItem -Recurse out\make\squirrel.windows, out\client\make\squirrel.windows -Filter '*Setup.exe'
$setups | Select-Object Name, @{n='MB';e={[math]::Round($_.Length/1MB,1)}} | Format-Table -AutoSize
foreach ($setup in $setups) {
  "=== install $($setup.Name)"
  Start-Process -FilePath $setup.FullName -ArgumentList '--silent' -Wait
}
Start-Sleep -Seconds 25
foreach ($id in 'Remed', 'RemedClient') {
  $dir = "$env:LOCALAPPDATA\$id"
  "--- $dir"
  Get-ChildItem $dir -ErrorAction SilentlyContinue | Select-Object Name | Format-Wide -Column 5
}
"--- shortcuts"
Get-ChildItem "$env:USERPROFILE\Desktop", "$env:APPDATA\Microsoft\Windows\Start Menu\Programs" -Recurse -Filter '*.lnk' | Where-Object { $_.Name -match 'REMED' } | Select-Object FullName | Format-Table -HideTableHeaders
"--- running after install (Squirrel first run)"
Get-Process | Where-Object { $_.ProcessName -match 'remed' } | Select-Object ProcessName, Id, Path | Format-Table -AutoSize | Out-String -Width 300
$identity = $null
for ($i = 0; $i -lt 40 -and -not $identity; $i++) { try { $identity = Invoke-RestMethod http://127.0.0.1:3137/api/desktop/identity -TimeoutSec 2 } catch { Start-Sleep 3 } }
"installed server identity: $($identity | ConvertTo-Json -Compress)"
"--- firewall rules"
netsh advfirewall firewall show rule name=all | Select-String -Pattern 'REMED|remed' | Select-Object -First 6
"--- stop and uninstall"
$server = Get-ChildItem "$env:LOCALAPPDATA\Remed" -Recurse -Filter 'remed-serveur.exe' | Where-Object { $_.DirectoryName -match 'app-' } | Select-Object -First 1
if ($server) { Start-Process $server.FullName -ArgumentList '--quit'; Start-Sleep 15 }
Get-Process remed -ErrorAction SilentlyContinue | Stop-Process -Force
Get-Process | Where-Object { $_.ProcessName -match 'remed|postgres' } | Select-Object ProcessName, Id | Format-Table -AutoSize
foreach ($id in 'Remed', 'RemedClient') {
  $update = "$env:LOCALAPPDATA\$id\Update.exe"
  if (Test-Path $update) { Start-Process $update -ArgumentList '--uninstall', '-s' -Wait }
}
Start-Sleep 10
foreach ($id in 'Remed', 'RemedClient') { "$id left after uninstall: $(Test-Path "$env:LOCALAPPDATA\$id\app-1.0.6")" }
