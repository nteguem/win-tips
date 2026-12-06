<#
WinTips IA - lanceur local (tâche planifiée Windows, PowerShell 5.1).

Toutes les 20 minutes entre 09:00 et 12:45 (heure du Cameroun), tant que le jour n'est pas réglé :
  1. demande l'état du jour à la boîte aux lettres du serveur ;
  2. lit le menu du jour (matchs et cotes que le serveur a relevés sur SportyTrader, qui refuse les assistants IA) ;
  3. lance Claude Code en mode restreint (recherche web uniquement, aucune commande, aucun fichier) ;
  4. dépose la proposition (JSON) dans la boîte aux lettres ;
  5. attend le verdict du serveur, qui vérifie tout (règles du propriétaire, SportyTrader) avant de publier.
Au plus maxAttempts lancements de Claude par jour (config.json, 3 par défaut) : chaque essai consomme l'abonnement.
Ce script ne publie rien lui-même. À 13:00, le serveur bascule seul sur RDJ + SportyTrader.

  -Now   ignore la fenêtre horaire (essai manuel).
  -DryRun   lance Claude et vérifie la réponse, sans rien déposer sur le serveur.
  -MenuFile   avec -DryRun : utilise ce menu (JSON) au lieu de celui du serveur.
#>
param([switch]$Now, [switch]$DryRun, [string]$MenuFile)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$Config = [System.IO.File]::ReadAllText((Join-Path $Here 'config.json'), $Utf8) | ConvertFrom-Json
foreach ($Dir in 'state', 'logs', 'empty') { New-Item -ItemType Directory -Force (Join-Path $Here $Dir) | Out-Null }

# Heure du Cameroun = UTC+1 toute l'année, quel que soit le fuseau du PC.
$Cameroon = [DateTime]::UtcNow.AddHours(1)
$Edition = $Cameroon.ToString('yyyy-MM-dd')
$Minutes = $Cameroon.Hour * 60 + $Cameroon.Minute
$LogPath = Join-Path $Here ('logs\' + $Cameroon.ToString('yyyy-MM') + '.log')

function Write-Log([string]$Message) {
    $Line = '{0} [{1}] {2}' -f [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ'), $Edition, $Message
    [System.IO.File]::AppendAllText($LogPath, $Line + "`r`n", $Utf8)
}

function Show-Toast([string]$Title, [string]$Text) {
    try {
        [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
        $Xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
        $Nodes = $Xml.GetElementsByTagName('text')
        $Nodes.Item(0).AppendChild($Xml.CreateTextNode($Title)) | Out-Null
        $Nodes.Item(1).AppendChild($Xml.CreateTextNode($Text)) | Out-Null
        $App = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($App).Show([Windows.UI.Notifications.ToastNotification]::new($Xml))
    } catch { Write-Log ('notification impossible : ' + $_.Exception.Message) }
}

# Règles de citation des arguments Windows (CommandLineToArgvW).
function ConvertTo-Argument([string]$Value) {
    if ($Value -ne '' -and $Value -notmatch '[\s"]') { return $Value }
    $Out = New-Object System.Text.StringBuilder
    [void]$Out.Append('"')
    $Slashes = 0
    foreach ($Char in $Value.ToCharArray()) {
        if ($Char -eq '\') { $Slashes++; continue }
        if ($Char -eq '"') { [void]$Out.Append('\', 2 * $Slashes + 1) } elseif ($Slashes) { [void]$Out.Append('\', $Slashes) }
        $Slashes = 0
        [void]$Out.Append($Char)
    }
    [void]$Out.Append('\', 2 * $Slashes)
    [void]$Out.Append('"')
    return $Out.ToString()
}

# Lance un programme, lui passe un texte UTF-8 sur l'entrée standard, et coupe au-delà du délai.
function Invoke-Program([string]$File, [string[]]$Arguments, [string]$InputText, [int]$TimeoutSeconds, [string]$WorkingDirectory) {
    $Info = New-Object System.Diagnostics.ProcessStartInfo
    $Info.FileName = $File
    $Info.Arguments = ($Arguments | ForEach-Object { ConvertTo-Argument $_ }) -join ' '
    $Info.UseShellExecute = $false
    $Info.CreateNoWindow = $true
    $Info.RedirectStandardInput = $true
    $Info.RedirectStandardOutput = $true
    $Info.RedirectStandardError = $true
    $Info.StandardOutputEncoding = $Utf8
    $Info.StandardErrorEncoding = $Utf8
    if ($WorkingDirectory) { $Info.WorkingDirectory = $WorkingDirectory }
    $Process = [System.Diagnostics.Process]::Start($Info)
    $Output = $Process.StandardOutput.ReadToEndAsync()
    $Errors = $Process.StandardError.ReadToEndAsync()
    $Stdin = New-Object System.IO.StreamWriter($Process.StandardInput.BaseStream, $Utf8)
    if ($InputText) { $Stdin.Write($InputText) }
    $Stdin.Close()
    if (-not $Process.WaitForExit($TimeoutSeconds * 1000)) {
        try { $Process.Kill() } catch { }
        return @{ Code = -1; Output = ''; Errors = 'délai dépassé' }
    }
    $Process.WaitForExit()
    return @{ Code = $Process.ExitCode; Output = $Output.Result; Errors = $Errors.Result }
}

# Connexion compressée et surveillée : le menu (~60 Ko) passe aussi sur une connexion lente.
function Invoke-MailboxText([string]$Verb, [string]$Body, [int]$TimeoutSeconds = 90) {
    $Arguments = @('-C', '-i', $Config.key, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'IdentitiesOnly=yes',
                   '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4',
                   '-o', 'StrictHostKeyChecking=yes', '-o', ('UserKnownHostsFile=' + $Config.knownHosts), $Config.mailbox,
                   ($Verb + ' ' + $Edition))
    return Invoke-Program $Config.ssh $Arguments $Body $TimeoutSeconds $null
}

function Invoke-Mailbox([string]$Verb, [string]$Body) {
    $Result = Invoke-MailboxText $Verb $Body
    try { return ($Result.Output | ConvertFrom-Json) } catch {
        Write-Log ('boîte aux lettres illisible (code ' + $Result.Code + ') : ' + $Result.Errors.Trim())
        return $null
    }
}

if (-not $Now -and ($Minutes -lt 9 * 60 -or $Minutes -ge 12 * 60 + 45)) { exit 0 }
$DonePath = Join-Path $Here ('state\' + $Edition + '.done')
if ((Test-Path $DonePath) -and -not $DryRun) { exit 0 }

# Une seule exécution à la fois.
try { $Lock = [System.IO.File]::Open((Join-Path $Here 'state\run.lock'), 'OpenOrCreate', 'ReadWrite', 'None') } catch { exit 0 }

function Get-Field($Object, [string]$Name) {
    if ($null -ne $Object -and $Object.PSObject.Properties.Name -contains $Name) { return $Object.$Name }
    return $null
}

$FeedbackPath = Join-Path $Here ('state\' + $Edition + '.feedback.json')
$AttemptsPath = Join-Path $Here ('state\' + $Edition + '.attempts')
$MaxAttempts = 3
if ((Get-Field $Config 'maxAttempts') -as [int]) { $MaxAttempts = [int]$Config.maxAttempts }

# Les raisons du refus servent au prochain essai de Claude.
function Save-Feedback($Status) {
    $Reasons = ConvertTo-Json -InputObject @(Get-Field $Status 'reasons') -Depth 10 -Compress
    [System.IO.File]::WriteAllText($FeedbackPath, [string]$Reasons, $Utf8)
    Write-Log ('refusé (' + $Status.state + ') : ' + $Reasons)
}

# Le menu du jour, tel que le serveur l'a écrit (texte JSON), ou $null s'il n'est pas prêt.
function Get-Menu {
    if ($MenuFile) { $Text = [System.IO.File]::ReadAllText($MenuFile, $Utf8) }
    else {
        $Result = Invoke-MailboxText 'menu' '' 240
        $Text = [string]$Result.Output
        if (-not $Text.Trim()) {
            Write-Log ('menu du jour : pas de réponse du serveur (code ' + $Result.Code + ', ' + ([string]$Result.Errors).Trim() + ') : nouvel essai plus tard')
            return $null
        }
    }
    try { $Menu = $Text | ConvertFrom-Json } catch { Write-Log 'menu du jour illisible'; return $null }
    $Count = 0
    if ($null -ne $Menu -and $Menu.PSObject.Properties.Name -contains 'matches') { $Count = @($Menu.matches).Count }
    if ((Get-Field $Menu 'state') -ne 'ready' -or (Get-Field $Menu 'edition') -ne $Edition -or $Count -eq 0) {
        Write-Log ('menu du jour pas prêt (' + (Get-Field $Menu 'state') + ', ' + $Count + ' matchs) : nouvel essai plus tard')
        return $null
    }
    Write-Log ('menu du jour : ' + $Count + ' matchs')
    return $Text.Trim()
}

# Notification au plus une fois par jour et par sujet.
function Show-ToastOnce([string]$Kind, [string]$Text) {
    $Marker = Join-Path $Here ('state\' + $Edition + '.toast-' + $Kind)
    if (Test-Path $Marker) { return }
    [System.IO.File]::WriteAllText($Marker, [DateTime]::UtcNow.ToString('o'), $Utf8)
    Show-Toast 'WinTips IA' $Text
}

# Claude s'est arrêté sans rien faire (connexion, limite d'usage, panne de l'API) : l'essai est rendu.
function Test-ClaudeIdle($Run) {
    try { $Answer = $Run.Output | ConvertFrom-Json } catch { return $null }
    if ($null -eq $Answer -or (Get-Field $Answer 'is_error') -ne $true) { return $null }
    $Tokens = Get-Field (Get-Field $Answer 'usage') 'output_tokens'
    $HttpStatus = Get-Field $Answer 'api_error_status'
    if ($Tokens -or ($null -eq $HttpStatus -and (Get-Field $Answer 'terminal_reason') -ne 'api_error')) { return $null }
    return @{ Status = $HttpStatus; Text = [string](Get-Field $Answer 'result') }
}

function Resolve-ClaudeFailure($Run) {
    $Idle = Test-ClaudeIdle $Run
    if ($null -eq $Idle) {
        Write-Log ('Claude a échoué (code ' + $Run.Code + ') : ' + (([string]$Run.Errors + ' ' + [string]$Run.Output).Trim() -replace '\s+', ' '))
        return
    }
    Write-Log ('Claude n''a pas pu travailler (HTTP ' + $Idle.Status + ') : ' + $Idle.Text + ' ; essai non compté')
    if (-not $DryRun) { [System.IO.File]::WriteAllText($AttemptsPath, [string]$Attempts, $Utf8) }
    if ($Idle.Status -eq 401 -or $Idle.Text -match 'log ?in') {
        Show-ToastOnce 'login' 'Claude Code n''est pas connecté sur ce PC : ouvrez Claude Code et reconnectez-vous (/login). Nouvel essai dans 20 minutes.'
    } elseif ($Idle.Status -eq 429 -or $Idle.Text -match 'limit') {
        Show-ToastOnce 'limit' 'Limite d''usage Claude atteinte : nouvel essai dans 20 minutes, sinon RDJ + SportyTrader à 13:00.'
    }
}

try {
    $Settled = @('accepted', 'published', 'fallback', 'closed')
    if (-not $DryRun) {
        $Status = Invoke-Mailbox 'status' ''
        if ($null -eq $Status) { exit 0 }
        if ($Settled -contains $Status.state) {
            Write-Log ('déjà réglé côté serveur : ' + $Status.state)
            [System.IO.File]::WriteAllText($DonePath, $Status.state, $Utf8)
            exit 0
        }
        if ($Status.state -eq 'retry') { Write-Log 'le serveur revérifie encore la dernière proposition'; exit 0 }
        if (@('rejected', 'declined') -contains $Status.state) { Save-Feedback $Status }
        $Attempts = 0
        if (Test-Path $AttemptsPath) { $Attempts = [int]([System.IO.File]::ReadAllText($AttemptsPath, $Utf8)) }
        if ($Attempts -ge $MaxAttempts) {
            Write-Log ('plus d''essai aujourd''hui (' + $Attempts + ' lancements de Claude)')
            [System.IO.File]::WriteAllText($DonePath, 'abandon', $Utf8)
            Show-Toast 'WinTips IA' 'Pas de coupon IA validé aujourd''hui : le serveur publie RDJ + SportyTrader à 13:00.'
            exit 0
        }
    }
    # Sans menu, aucun essai n'est consommé.
    $MenuText = Get-Menu
    if (-not $MenuText) { exit 0 }
    if (-not $DryRun) { [System.IO.File]::WriteAllText($AttemptsPath, [string]($Attempts + 1), $Utf8) }

    $Feedback = ''
    if (Test-Path $FeedbackPath) {
        $Feedback = "`n## Ta proposition précédente a été refusée par le serveur`nRaisons (JSON) : " +
                    [System.IO.File]::ReadAllText($FeedbackPath, $Utf8) + "`nPropose un nouveau coupon qui corrige ces points.`n"
    }
    # Le menu est inséré en dernier : son texte n'est jamais relu comme un modèle.
    $Prompt = [System.IO.File]::ReadAllText((Join-Path $Here 'prompt.fr.md'), $Utf8)
    $Prompt = $Prompt.Replace('{{EDITION}}', $Edition).Replace('{{FEEDBACK}}', $Feedback).Replace('{{MENU}}', $MenuText)
    # Le schéma tient sur une ligne : une chaîne JSON ne contient jamais de saut de ligne.
    $Schema = ([System.IO.File]::ReadAllText((Join-Path $Here 'delivery.schema.json'), $Utf8) -split "`r?`n" |
               ForEach-Object { $_.Trim() }) -join ''

    Write-Log 'Claude démarre'
    $Arguments = @('-p', '--output-format', 'json', '--json-schema', $Schema, '--model', $Config.model, '--effort', $Config.effort,
                   '--restricted', '--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch',
                   # SportyTrader refuse les assistants IA : Claude ne l'ouvre pas, le menu suffit.
                   '--disallowedTools', 'WebFetch(domain:www.sportytrader.com)', 'WebFetch(domain:sportytrader.com)',
                   '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence',
                   '--permission-mode', 'dontAsk', '--permission-prompts', 'none')
    $Run = Invoke-Program $Config.claude $Arguments $Prompt ([int]$Config.timeoutMinutes * 60) (Join-Path $Here 'empty')
    if ($Run.Code -ne 0 -or $null -ne (Test-ClaudeIdle $Run)) { Resolve-ClaudeFailure $Run; exit 0 }
    $Answer = $Run.Output | ConvertFrom-Json
    if ($Answer.is_error -or -not ($Answer.PSObject.Properties.Name -contains 'structured_output') -or $null -eq $Answer.structured_output) {
        Write-Log ('réponse de Claude inutilisable : ' + $Answer.subtype + ' ' + [string]$Answer.result)
        exit 0
    }
    $Delivery = $Answer.structured_output
    $Delivery | Add-Member -NotePropertyName edition -NotePropertyValue $Edition -Force
    $Json = $Delivery | ConvertTo-Json -Depth 30 -Compress
    [System.IO.File]::WriteAllText((Join-Path $Here ('state\' + $Edition + '.last-delivery.json')), $Json, $Utf8)
    Write-Log ('proposition prête (' + $Json.Length + ' octets)')
    if ($DryRun) { Write-Output $Json; exit 0 }

    $Receipt = Invoke-Mailbox 'submit' $Json
    if ($null -eq $Receipt -or $Receipt.state -ne 'received') {
        $Reason = ''
        if ($null -ne $Receipt -and $Receipt.PSObject.Properties.Name -contains 'reason') { $Reason = $Receipt.reason }
        Write-Log ('dépôt refusé : ' + $Reason)
        exit 0
    }
    Write-Log ('déposé : ' + $Receipt.submission)

    # Le serveur vérifie chaque match sur SportyTrader : attendre son verdict jusqu'à 10 minutes.
    $Deadline = [DateTime]::UtcNow.AddMinutes(10)
    while ([DateTime]::UtcNow -lt $Deadline) {
        Start-Sleep -Seconds 30
        $Status = Invoke-Mailbox 'status' ''
        if ($null -eq $Status -or -not ($Status.PSObject.Properties.Name -contains 'submission') -or $Status.submission -ne $Receipt.submission) { continue }
        if ($Settled -contains $Status.state) {
            $Mode = Get-Field $Status 'mode'
            Write-Log ('accepté : ' + $Status.state + ' (mode ' + $Mode + ')')
            [System.IO.File]::WriteAllText($DonePath, $Status.state, $Utf8)
            if (Test-Path $FeedbackPath) { Remove-Item $FeedbackPath }
            if ($Mode -eq 'shadow') { Show-Toast 'WinTips IA' 'Coupon IA du jour validé (test à blanc : rien n''est publié).' }
            else { Show-Toast 'WinTips IA' 'Coupon IA du jour validé par le serveur.' }
            exit 0
        }
        if (@('rejected', 'declined') -contains $Status.state) {
            Save-Feedback $Status
            Show-Toast 'WinTips IA' 'Coupon IA refusé par le serveur : nouvel essai dans 20 minutes.'
            exit 0
        }
    }
    Write-Log 'pas de verdict après 10 minutes'
} catch {
    Write-Log ('erreur : ' + $_.Exception.Message)
} finally {
    if ($Lock) { $Lock.Dispose() }
}
