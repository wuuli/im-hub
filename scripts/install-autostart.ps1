param(
    [ValidatePattern('^[A-Za-z0-9_-]+$')][string]$TaskName = 'FeishuAtMeBridge',
    [string]$DataDirectory,
    [string]$NodePath
)
$ErrorActionPreference = 'Stop'

if (!$DataDirectory) {
    $DataDirectory = @($env:MESSAGE_HUB_HOME, $env:IM_HUB_HOME, $env:FEISHU_BRIDGE_HOME) | Where-Object { $_ } | Select-Object -First 1
}
if (!$DataDirectory) {
    $DataDirectory = Join-Path $env:LOCALAPPDATA 'message-hub'
    $legacy = Join-Path $env:LOCALAPPDATA 'im-hub'
    if (!(Test-Path -LiteralPath $DataDirectory) -and (Test-Path -LiteralPath $legacy)) { $DataDirectory = $legacy }
}

$taskPath = '\'
$repo = (Get-Item -LiteralPath (Join-Path $PSScriptRoot '..')).FullName
$currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$explicitNode = [bool]$NodePath
if ($explicitNode) { $NodePath = (Get-Item -LiteralPath $NodePath).FullName }
else { $NodePath = (Get-Command node.exe -CommandType Application).Source }
$nodeVersion = [string](& $nodePath --version)
if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v22\.(\d+)\.\d+$' -or [int]$Matches[1] -lt 13) {
    throw 'Activate Node.js 22.13 or later in the 22.x series before installing.'
}
if (!$explicitNode -and $env:NVM_HOME) {
    $versionedNode = Join-Path $env:NVM_HOME "$nodeVersion\node.exe"
    if (Test-Path -LiteralPath $versionedNode -PathType Leaf) {
        $nodePath = (Get-Item -LiteralPath $versionedNode).FullName
    }
}

$hostPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
$launcher = Join-Path $PSScriptRoot 'run-autostart.vbs'
$cli = (Get-Item -LiteralPath (Join-Path $repo 'daemon.mjs')).FullName
if (![IO.Path]::IsPathRooted($DataDirectory) -or $DataDirectory.Contains('"')) { throw 'Require an absolute data directory.' }
$DataDirectory = [IO.Path]::GetFullPath($DataDirectory)
$action = New-ScheduledTaskAction -Execute $hostPath -WorkingDirectory $repo `
    -Argument ('//B //Nologo "{0}" "{1}" "{2}" "{3}" "{4}"' -f $launcher, $nodePath, $cli, $DataDirectory, $TaskName)
$logon = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$watchdog = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) `
    -RepetitionInterval (New-TimeSpan -Minutes 5)
$watchdog.Repetition.StopAtDurationEnd = $false
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$settings.Priority = 5

$existing = Get-ScheduledTask -TaskName $TaskName -TaskPath $taskPath -ErrorAction SilentlyContinue
if ($existing -and $existing.Actions[0].Arguments -ne $action.Arguments) {
    throw 'Uninstall the existing task with its previous installer before changing the action.'
}
$orca = Get-Command orca.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
& $NodePath --disable-warning=ExperimentalWarning (Join-Path $PSScriptRoot 'configure-orca-entry.mjs') $DataDirectory $orca.Source
if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the local Orca CLI path.' }
Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Action $action -Trigger @($logon, $watchdog) `
    -Principal $principal -Settings $settings -Description 'Message Hub read-only message service.' `
    -Force | Out-Null
$task = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath
if ($task.State -ne 'Running') {
    Start-ScheduledTask -InputObject $task
}
Write-Output "$taskName is installed and has been started."
