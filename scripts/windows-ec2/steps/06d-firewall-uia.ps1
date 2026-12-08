# Clicks "Autoriser" in the firewall prompt of the installed server through UI
# Automation (SendKeys cannot take the foreground), then checks the rules and
# that a second start does not ask again.
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
function Shot($name) {
  $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
  $bitmap.Save("C:\remede\$name.png", [System.Drawing.Imaging.ImageFormat]::Png)
  $graphics.Dispose(); $bitmap.Dispose()
}
$root = [System.Windows.Automation.AutomationElement]::RootElement
function FindPrompt {
  $condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Accès des postes du cabinet')
  $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
}
$server = "$env:LOCALAPPDATA\Remed\remed-serveur.exe"
Start-Process $server -ArgumentList '--quit'; Start-Sleep 12
Get-Process remed-serveur -ErrorAction SilentlyContinue | Stop-Process -Force
netsh advfirewall firewall delete rule name="REMED Serveur" | Out-Null
netsh advfirewall firewall delete rule name="REMED Serveur (decouverte)" | Out-Null
Start-Process $server
$prompt = $null
for ($i = 0; $i -lt 90 -and -not $prompt; $i++) { Start-Sleep 1; $prompt = FindPrompt }
"prompt found: $([bool]$prompt) after $i s"
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class Mouse {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  public static void Click(int x, int y) { SetCursorPos(x, y); mouse_event(2, 0, 0, 0, UIntPtr.Zero); mouse_event(4, 0, 0, 0, UIntPtr.Zero); }
}
"@
# Every element of the prompt, to see how the command links are exposed.
$all = $prompt.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$all | ForEach-Object { "  $($_.Current.ControlType.ProgrammaticName) '$($_.Current.Name)' $($_.Current.BoundingRectangle)" } | Select-Object -First 20
$target = $all | Where-Object { $_.Current.Name -eq 'Autoriser' } | Select-Object -First 1
if ($target) {
  $r = $target.Current.BoundingRectangle
  $x = [int]($r.X + $r.Width / 2); $y = [int]($r.Y + $r.Height / 2)
} else {
  # Offsets of "Autoriser" inside the dialog, measured on the screenshot.
  $r = $prompt.Current.BoundingRectangle
  $x = [int]($r.X + 116); $y = [int]($r.Y + 157)
}
"click at $x,$y"
[Mouse]::Click($x, $y)
"clicked Autoriser"
Start-Sleep 15
Shot 'firewall-after'
"--- rules"
netsh advfirewall firewall show rule name="REMED Serveur" | Select-String -Pattern 'Rule Name|LocalPort|Profiles|Action|Protocol|Enabled' | ForEach-Object { $_.Line.Trim() }
netsh advfirewall firewall show rule name="REMED Serveur (decouverte)" | Select-String -Pattern 'Rule Name|LocalPort|Protocol' | ForEach-Object { $_.Line.Trim() }
"--- second start"
Start-Process $server -ArgumentList '--quit'; Start-Sleep 15
Start-Process $server
Start-Sleep 40
"asked again: $([bool](FindPrompt))"
Start-Process $server -ArgumentList '--quit'; Start-Sleep 15
Get-Process | Where-Object { $_.ProcessName -match 'remed|postgres' } | Select-Object ProcessName, Id | Format-Table -AutoSize
Invoke-WebRequest -Method Put -Uri '{{PUT:results/firewall-after.png}}' -InFile C:\remede\firewall-after.png -UseBasicParsing | Out-Null
