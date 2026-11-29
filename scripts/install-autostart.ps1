$ErrorActionPreference = 'Stop'

$taskName = 'LarkOrcaBridge'
$taskPath = '\'
$repo = (Get-Item -LiteralPath (Join-Path $PSScriptRoot '..')).FullName
$currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$nodePath = (Get-Command node.exe -CommandType Application).Source
$nodeVersion = [string](& $nodePath --version)
if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v22\.(\d+)\.\d+$' -or [int]$Matches[1] -lt 13) {
    throw 'Activate Node.js 22.13 or later in the 22.x series before installing.'
}
if ($env:NVM_HOME) {
    $versionedNode = Join-Path $env:NVM_HOME "$nodeVersion\node.exe"
    if (Test-Path -LiteralPath $versionedNode -PathType Leaf) {
        $nodePath = (Get-Item -LiteralPath $versionedNode).FullName
    }
}

$hostPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
$launcher = Join-Path $PSScriptRoot 'run-autostart.vbs'
$cli = Join-Path $repo 'cli.mjs'
$action = New-ScheduledTaskAction -Execute $hostPath -WorkingDirectory $repo `
    -Argument ('//B //Nologo "{0}" "{1}" "{2}"' -f $launcher, $nodePath, $cli)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Action $action -Trigger $trigger `
    -Principal $principal -Settings $settings -Description 'Read-only Feishu and Lark message bridge for Orca.' `
    -Force | Out-Null
$task = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath
if ($task.State -ne 'Running') {
    Start-ScheduledTask -InputObject $task
}
Write-Output "$taskName is installed and has been started."
