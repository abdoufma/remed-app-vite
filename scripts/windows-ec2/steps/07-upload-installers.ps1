# Uploads the Windows installers to the build bucket.
$ProgressPreference = 'SilentlyContinue'
Set-Location C:\remede\src
$server = Get-ChildItem -Recurse out\make\squirrel.windows -Filter '*Setup.exe' | Select-Object -First 1
$client = Get-ChildItem -Recurse out\client\make\squirrel.windows -Filter '*Setup.exe' | Select-Object -First 1
Invoke-WebRequest -Method Put -Uri '{{PUT:results/REMED-Serveur-Setup.exe}}' -InFile $server.FullName -UseBasicParsing | Out-Null
Invoke-WebRequest -Method Put -Uri '{{PUT:results/REMED-Setup.exe}}' -InFile $client.FullName -UseBasicParsing | Out-Null
"$($server.Name) $([math]::Round($server.Length/1MB,1)) MB"
"$($client.Name) $([math]::Round($client.Length/1MB,1)) MB"
Get-FileHash $server.FullName, $client.FullName -Algorithm SHA256 | Select-Object Hash, Path | Format-Table -AutoSize | Out-String -Width 300
