' super-search hidden launcher.
' Usage: wscript.exe run-hub-hidden.vbs [port] [node.exe]
' Why this exists: with an interactive logon task, launching cmd.exe directly
' gives the hub a visible console window. Closing that window sends
' CTRL_CLOSE_EVENT and node exits with 0xC000013A, so the hub dies at every
' logon. Run with window style 0 (hidden) and wait=True so the task instance
' stays alive exactly as long as the hub does.
Option Explicit

Dim fso, sh, here, launcher, port, node, cmd, rc, q
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

here = fso.GetParentFolderName(WScript.ScriptFullName)
launcher = fso.BuildPath(here, "run-hub.cmd")

port = "8787"
If WScript.Arguments.Count >= 1 Then port = WScript.Arguments(0)

node = sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
If WScript.Arguments.Count >= 2 Then node = WScript.Arguments(1)
If Not fso.FileExists(node) Then node = "node"

' cmd /c quoting trap: when the command starts with a quote, cmd strips the
' first and the last quote. Wrap the whole thing in one extra pair:
'   /c ""<launcher>" <port> "<node>""
q = Chr(34)
cmd = "cmd.exe /c " & q & q & launcher & q & " " & port & " " & q & node & q & q
sh.CurrentDirectory = fso.GetParentFolderName(here)
rc = sh.Run(cmd, 0, True)
WScript.Quit rc
