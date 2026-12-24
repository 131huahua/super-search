' Run ensure-hub.ps1 with no window (used by the 5-minute watchdog task).
' Usage: wscript.exe ensure-hub-hidden.vbs [port]
' Kept in VBS on purpose: powershell.exe with -WindowStyle Hidden still flashes
' a console briefly; wscript is a GUI-subsystem host and never shows one.
Option Explicit

Dim fso, sh, here, ps1, cmd, q, portArg
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

q = Chr(34)
here = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = fso.BuildPath(here, "ensure-hub.ps1")

' The watchdog must probe the same port the main task runs on; a port given to
' install-task.ps1/fix-task-hidden.ps1 has to reach this script as well.
portArg = ""
If WScript.Arguments.Count >= 1 Then portArg = " -Port " & WScript.Arguments(0)

cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File " & q & ps1 & q & portArg

sh.Run cmd, 0, True
