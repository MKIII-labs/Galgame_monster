param(
    [Parameter(Mandatory = $true)][string]$Payload
)
# NOTE: keep this file ASCII-only. PowerShell 5.1 reads script files using the
# system ANSI codepage unless they carry a BOM, so non-ASCII here would garble.
# All localized text (Chinese title/body) is read from the UTF-8 JSON payload.
$ErrorActionPreference = 'Stop'

$raw = Get-Content -LiteralPath $Payload -Raw -Encoding UTF8
$data = $raw | ConvertFrom-Json
$title = [string]$data.title
$text = [string]$data.text
$repeat = [string]$data.repeat
if (-not $title) { $title = 'Galgame_monster' }
if (-not $text) { $text = 'Reminder' }

# If the app is already running it shows its own clickable notification
# (click = restore window + jump to the session). This scheduled toast cannot
# be clicked through to the app, so showing it too would just be a dead toast.
$dataDir = Split-Path -Parent (Split-Path -Parent $Payload)
$portFile = Join-Path $dataDir 'app_port.txt'
if (Test-Path -LiteralPath $portFile) {
    $portText = (Get-Content -LiteralPath $portFile -Raw -ErrorAction SilentlyContinue)
    $port = 0
    if ([int]::TryParse(([string]$portText).Trim(), [ref]$port)) {
        $client = New-Object System.Net.Sockets.TcpClient
        try {
            $iar = $client.BeginConnect('127.0.0.1', $port, $null, $null)
            if ($iar.AsyncWaitHandle.WaitOne(300)) {
                $client.EndConnect($iar)
                if ($client.Connected) { exit 0 }
            }
        } catch { } finally { $client.Close() }
    }
}

# XML-escape so &, <, > in the text cannot break the toast markup
$title = [System.Security.SecurityElement]::Escape($title)
$text = [System.Security.SecurityElement]::Escape($text)

[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null

$tpl = @"
<toast duration="long">
  <visual>
    <binding template="ToastGeneric">
      <text>$title</text>
      <text>$text</text>
    </binding>
  </visual>
</toast>
"@

$doc = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]::New()
$doc.LoadXml($tpl)
$toast = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]::New($doc)

# The launcher writes the AUMID it actually uses (pinned taskbar item or the
# default one) to aumid.txt and keeps a Start Menu shortcut with the same ID.
# Reuse it so the toast shows app.ico / Galgame_monster; fall back to the
# built-in PowerShell AUMID when the app has never run.
$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
$appData = [Environment]::GetFolderPath('ApplicationData')
$startLnk = Join-Path $appData 'Microsoft\Windows\Start Menu\Programs\Galgame_monster.lnk'
$aumidFile = Join-Path $dataDir 'aumid.txt'
if (Test-Path -LiteralPath $aumidFile -PathType Leaf) {
    $saved = (Get-Content -LiteralPath $aumidFile -Raw -ErrorAction SilentlyContinue)
    if ($saved) { $saved = $saved.Trim() }
    if ($saved -and (Test-Path -LiteralPath $startLnk)) { $appId = $saved }
}
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]::CreateToastNotifier($appId).Show($toast)

# One-shot reminders unregister themselves after showing, so Task Scheduler does
# not accumulate dead entries; repeating reminders keep their trigger.
if (-not $repeat) {
    try {
        $key = [System.IO.Path]::GetFileNameWithoutExtension($Payload)
        $taskName = 'Galgame_monster_Reminder_' + $key
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    } catch { }
    try { Remove-Item -LiteralPath $Payload -Force -ErrorAction SilentlyContinue } catch { }
}
