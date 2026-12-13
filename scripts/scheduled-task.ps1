param(
    [Parameter(Mandatory)][ValidateSet('Query', 'Export', 'Register')][string]$Action,
    [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9_-]+$')][string]$TaskName,
    [string]$Path
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

$taskPath = '\'
switch ($Action) {
    'Query' {
        $task = $null
        try {
            $task = Get-ScheduledTask -TaskName $TaskName -TaskPath $taskPath -ErrorAction Stop
        } catch {
            if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { throw }
        }
        if ($task) { [Console]::Out.Write($task.Actions[0].Arguments) }
    }
    'Export' {
        if (![IO.Path]::IsPathRooted($Path)) { throw 'Require an absolute path.' }
        $xml = Export-ScheduledTask -TaskName $TaskName -TaskPath $taskPath
        [IO.File]::WriteAllText($Path, $xml, [Text.UTF8Encoding]::new($false))
    }
    'Register' {
        if (![IO.Path]::IsPathRooted($Path)) { throw 'Require an absolute path.' }
        $task = Register-ScheduledTask -TaskName $TaskName -TaskPath $taskPath -Xml ([IO.File]::ReadAllText($Path))
        Start-ScheduledTask -InputObject $task
    }
}
