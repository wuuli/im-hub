param([ValidatePattern('^[A-Za-z0-9_-]+$')][string]$TaskName = 'FeishuAtMeBridge')
$ErrorActionPreference = 'Stop'

$taskPath = '\'
$repo = (Get-Item -LiteralPath (Join-Path $PSScriptRoot '..')).FullName
$cli = Join-Path $repo 'daemon.mjs'
$runnerArguments = ' --disable-warning=ExperimentalWarning "{0}" --scheduled --task-name "{1}"' -f $cli, $TaskName
$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$task = $null
try {
    $task = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction Stop
} catch {
    if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { throw }
}

if ($task) {
    $expectedLauncher = Join-Path $PSScriptRoot 'run-autostart.vbs'
    if (!$task.Actions[0].Arguments.StartsWith(('//B //Nologo "{0}" ' -f $expectedLauncher), [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The registered task belongs to another installation.'
    }
    if ($task.State -eq 'Running') {
        Stop-ScheduledTask -InputObject $task
    }
    Unregister-ScheduledTask -InputObject $task -Confirm:$false
}

# Task Scheduler stops WScript, which can leave its hidden Node child running.
$runners = Get-CimInstance -ClassName Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine.EndsWith($runnerArguments, [StringComparison]::OrdinalIgnoreCase)
}
foreach ($runner in $runners) {
    $owner = Invoke-CimMethod -InputObject $runner -MethodName GetOwnerSid
    if ($owner.Sid -ne $currentSid) { continue }
    $child = Get-Process -Id $runner.ProcessId -ErrorAction SilentlyContinue
    if (!$child) { continue }
    Stop-Process -InputObject $child
    if (!$child.WaitForExit(5000)) { throw 'The background Node process did not stop.' }
}
Write-Output "$taskName is uninstalled."
