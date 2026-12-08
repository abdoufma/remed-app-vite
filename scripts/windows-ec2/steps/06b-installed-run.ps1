# Starts the installed apps through their Squirrel launchers, captures the
# screen (dialogs included), stops them, uninstalls and checks what is left.
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
function Shot($name) {
  $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
  $bitmap.Save("C:\remede\$name.png", [System.Drawing.Imaging.ImageFormat]::Png)
  $graphics.Dispose(); $bitmap.Dispose()
}
$setups = Get-ChildItem -Recurse C:\remede\src\out\make\squirrel.windows, C:\remede\src\out\client\make\squirrel.windows -Filter '*Setup.exe'
foreach ($setup in $setups) { if (-not (Test-Path "$env:LOCALAPPDATA\$(if ($setup.Name -like 'REMED Serveur*') {'Remed'} else {'RemedClient'})\app-1.0.6\resources")) { Start-Process $setup.FullName -ArgumentList '--silent' -Wait } }
$server = "$env:LOCALAPPDATA\Remed\remed-serveur.exe"
$t = [Diagnostics.Stopwatch]::StartNew()
Start-Process $server
$identity = $null
while ($t.Elapsed.TotalSeconds -lt 120 -and -not $identity) { try { $identity = Invoke-RestMethod http://127.0.0.1:3137/api/desktop/identity -TimeoutSec 2 } catch { Start-Sleep 1 } }
"installed server ready in $([math]::Round($t.Elapsed.TotalSeconds,1)) s: $($identity | ConvertTo-Json -Compress)"
Start-Sleep 8
Get-Process | Where-Object { $_.MainWindowTitle } | Select-Object ProcessName, MainWindowTitle | Format-Table -AutoSize | Out-String -Width 200
Shot 'installed-server'
Start-Process "$env:LOCALAPPDATA\RemedClient\remed.exe"
Start-Sleep 15
Get-Process | Where-Object { $_.MainWindowTitle } | Select-Object ProcessName, MainWindowTitle | Format-Table -AutoSize | Out-String -Width 200
Shot 'installed-client'
"--- firewall rules"
netsh advfirewall firewall show rule name=all | Select-String -Pattern 'Rule Name:.*(REMED|remed)' | ForEach-Object { $_.Line.Trim() }
"--- data folders"
Get-ChildItem "$env:APPDATA" -Directory | Where-Object { $_.Name -match 'Remed|REMED' } | Select-Object FullName | Format-Table -HideTableHeaders
foreach ($f in 'installed-server', 'installed-client') {
  Invoke-WebRequest -Method Put -Uri $(if ($f -eq 'installed-server') { '{{PUT:results/installed-server.png}}' } else { '{{PUT:results/installed-client.png}}' }) -InFile "C:\remede\$f.png" -UseBasicParsing | Out-Null
}
"--- quit and uninstall"
Start-Process $server -ArgumentList '--quit'; Start-Sleep 15
Get-Process remed -ErrorAction SilentlyContinue | Stop-Process -Force
Get-Process | Where-Object { $_.ProcessName -match 'remed|postgres' } | Select-Object ProcessName, Id | Format-Table -AutoSize
foreach ($id in 'Remed', 'RemedClient') { Start-Process "$env:LOCALAPPDATA\$id\Update.exe" -ArgumentList '--uninstall', '-s' -Wait }
Start-Sleep 45
foreach ($id in 'Remed', 'RemedClient') {
  "$id after uninstall:"; Get-ChildItem "$env:LOCALAPPDATA\$id" -Force -ErrorAction SilentlyContinue | Select-Object Name | Format-Wide -Column 5
}
"shortcuts left: $((Get-ChildItem "$env:USERPROFILE\Desktop" -Filter 'REMED*.lnk' | Measure-Object).Count)"
