<#
Installe le lanceur WinTips IA sur le PC du propriétaire (PowerShell 5.1, sans droits administrateur).

  - copie run.ps1, prompt.fr.md et delivery.schema.json dans C:\WinTipsAI ;
  - crée une clé SSH réservée à la boîte aux lettres (elle ne peut que déposer un coupon et lire son état) ;
  - reprend l'empreinte du serveur depuis le known_hosts de l'utilisateur (aucune confiance aveugle) ;
  - enregistre la tâche planifiée « WinTips IA » : chaque jour à 09:00 puis toutes les 20 minutes jusqu'à 12:45,
    à l'ouverture de session, et au démarrage si 09:00 a été manqué. Fenêtre invisible.
Affiche la clé publique à installer côté serveur. Ne touche à rien d'autre.
#>
param([string]$Target = 'C:\WinTipsAI', [string]$Server = '46.202.159.40', [string]$Claude = '')

$ErrorActionPreference = 'Stop'
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Utf8 = New-Object System.Text.UTF8Encoding($false)
foreach ($Dir in '', 'keys', 'state', 'logs', 'empty', 'bin') { New-Item -ItemType Directory -Force (Join-Path $Target $Dir) | Out-Null }
foreach ($File in 'run.ps1', 'prompt.fr.md', 'delivery.schema.json') { Copy-Item -Force (Join-Path $Here $File) (Join-Path $Target $File) }

# Claude Code doit connaître --restricted (version récente). Par défaut : copie stable du binaire
# fourni avec l'extension VS Code (son dossier change à chaque mise à jour de l'extension).
if (-not $Claude) {
    $Bundled = Get-ChildItem (Join-Path $env:USERPROFILE '.vscode\extensions') -Directory -Filter 'anthropic.claude-code-*-win32-x64' -ErrorAction SilentlyContinue |
        Sort-Object { [version](($_.Name -replace '^anthropic\.claude-code-', '') -replace '-win32-x64$', '') } |
        Select-Object -Last 1
    $Source = if ($Bundled) { Join-Path $Bundled.FullName 'resources\native-binary\claude.exe' } else { "$env:USERPROFILE\.local\bin\claude.exe" }
    $Claude = Join-Path $Target 'bin\claude.exe'
    Copy-Item -Force $Source $Claude
}
if (-not ((& $Claude --help) -match '--restricted')) { throw "$Claude est trop ancien (option --restricted absente)." }

$Ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$Keygen = Join-Path $env:WINDIR 'System32\OpenSSH\ssh-keygen.exe'
$Key = Join-Path $Target 'keys\wintips_ai_ed25519'
$KnownHosts = Join-Path $Target 'keys\known_hosts'

$ConfigPath = Join-Path $Target 'config.json'
if (-not (Test-Path $ConfigPath)) {
    $Config = [ordered]@{ claude = $Claude; model = 'opus'; effort = 'high'; timeoutMinutes = 25; maxAttempts = 3; ssh = $Ssh
                          key = $Key; knownHosts = $KnownHosts; mailbox = "wintips-ai@$Server" }
    [System.IO.File]::WriteAllText($ConfigPath, ($Config | ConvertTo-Json), $Utf8)
}

if (-not (Test-Path $Key)) {
    $Process = Start-Process -FilePath $Keygen -ArgumentList ('-q -t ed25519 -N "" -C wintips-ai-pc -f "' + $Key + '"') -NoNewWindow -Wait -PassThru
    if ($Process.ExitCode -ne 0) { throw 'ssh-keygen a échoué' }
}
# La clé privée n'est lisible que par l'utilisateur (exigence d'OpenSSH).
& icacls.exe $Key /inheritance:r /grant:r ("{0}:F" -f $env:USERNAME) | Out-Null

$Known = & $Keygen -F $Server -f (Join-Path $env:USERPROFILE '.ssh\known_hosts') | Where-Object { $_ -and -not $_.StartsWith('#') }
if (-not $Known) { throw "Empreinte du serveur $Server absente de ~\.ssh\known_hosts : se connecter une fois au serveur d'abord." }
[System.IO.File]::WriteAllText($KnownHosts, (($Known -join "`n") + "`n"), $Utf8)

$Action = New-ScheduledTaskAction -Execute (Join-Path $env:WINDIR 'System32\conhost.exe') `
    -Argument ('--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + (Join-Path $Target 'run.ps1') + '"') `
    -WorkingDirectory $Target
$Daily = New-ScheduledTaskTrigger -Daily -At '09:00'
$Daily.Repetition = (New-ScheduledTaskTrigger -Once -At '09:00' -RepetitionInterval (New-TimeSpan -Minutes 20) `
    -RepetitionDuration (New-TimeSpan -Hours 3 -Minutes 45)).Repetition
$Logon = New-ScheduledTaskTrigger -AtLogOn -User ("{0}\{1}" -f $env:USERDOMAIN, $env:USERNAME)
$Logon.Delay = 'PT2M'
$Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 45) -MultipleInstances IgnoreNew
$Principal = New-ScheduledTaskPrincipal -UserId ("{0}\{1}" -f $env:USERDOMAIN, $env:USERNAME) -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'WinTips IA' -Action $Action -Trigger @($Daily, $Logon) -Settings $Settings -Principal $Principal `
    -Description 'Coupon IA WinTips (free + VIP) : 09:00-12:45 heure du Cameroun. Voir C:\WinTipsAI\logs.' -Force | Out-Null

Write-Output ('Tâche « WinTips IA » enregistrée. Clé publique à installer sur le serveur :')
Get-Content ($Key + '.pub')
