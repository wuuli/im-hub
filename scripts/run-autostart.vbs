Option Explicit

Dim shell, args, command
Set args = WScript.Arguments
Set shell = CreateObject("WScript.Shell")

command = Chr(34) & args(0) & Chr(34) & " --disable-warning=ExperimentalWarning " _
    & Chr(34) & args(1) & Chr(34) & " run --scheduled"
WScript.Quit shell.Run(command, 0, True)
