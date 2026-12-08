# Accepts the firewall prompt of the installed server for real and checks the
# rules; a second start must not ask again.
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
netsh advfirewall firewall delete rule name="REMED Serveur" | Out-Null
netsh advfirewall firewall delete rule name="REMED Serveur (decouverte)" | Out-Null
Remove-Item -Recurse -Force "$env:LOCALAPPDATA\Remed" -ErrorAction SilentlyContinue
$setup = Get-ChildItem -Recurse C:\remede\src\out\make\squirrel.windows -Filter '*Setup.exe' | Select-Object -First 1
Start-Process $setup.FullName -ArgumentList '--silent' -Wait
Start-Sleep 5
Get-Process remed-serveur -ErrorAction SilentlyContinue | Stop-Process -Force
$server = "$env:LOCALAPPDATA\Remed\remed-serveur.exe"
"UAC admin approval for built-in Administrator: $((Get-ItemProperty HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System).FilterAdministratorToken)"
Start-Process $server
$shell = New-Object -ComObject WScript.Shell
$asked = $false
for ($i = 0; $i -lt 90 -and -not $asked; $i++) { Start-Sleep 1; $asked = $shell.AppActivate('Accès des postes du cabinet') }
"prompt shown: $asked after $i s"
Start-Sleep 1
Shot 'firewall-prompt'
$shell.SendKeys('{ENTER}')
Start-Sleep 12
"--- rules after Autoriser"
netsh advfirewall firewall show rule name="REMED Serveur" | Select-String -Pattern 'Rule Name|LocalPort|Profiles|Action|Protocol' | ForEach-Object { $_.Line.Trim() }
netsh advfirewall firewall show rule name="REMED Serveur (decouverte)" | Select-String -Pattern 'Rule Name|LocalPort' | ForEach-Object { $_.Line.Trim() }
Shot 'firewall-after'
"--- second start"
Start-Process $server -ArgumentList '--quit'; Start-Sleep 15
Start-Process $server
Start-Sleep 35
"asked again: $($shell.AppActivate('Accès des postes du cabinet'))"
Get-Process | Where-Object { $_.MainWindowTitle } | Select-Object ProcessName, MainWindowTitle | Format-Table -AutoSize | Out-String -Width 200
Start-Process $server -ArgumentList '--quit'; Start-Sleep 15
Get-Process | Where-Object { $_.ProcessName -match 'remed|postgres' } | Select-Object ProcessName, Id | Format-Table -AutoSize
Invoke-WebRequest -Method Put -Uri '{{PUT:results/firewall-prompt.png}}' -InFile C:\remede\firewall-prompt.png -UseBasicParsing | Out-Null
Invoke-WebRequest -Method Put -Uri '{{PUT:results/firewall-after.png}}' -InFile C:\remede\firewall-after.png -UseBasicParsing | Out-Null
