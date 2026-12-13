Option Explicit

Dim shell, args, command
Set args = WScript.Arguments
Set shell = CreateObject("WScript.Shell")
shell.Environment("Process")("MESSAGE_HUB_HOME") = args(2)
' Releases installed before the rename read only the legacy variable.
shell.Environment("Process")("IM_HUB_HOME") = args(2)
shell.Environment("Process")("FEISHU_BRIDGE_TASK") = args(3)

command = Chr(34) & args(0) & Chr(34) & " --disable-warning=ExperimentalWarning " _
    & Chr(34) & args(1) & Chr(34) & " --scheduled --task-name " & Chr(34) & args(3) & Chr(34)
WScript.Quit shell.Run(command, 0, True)
