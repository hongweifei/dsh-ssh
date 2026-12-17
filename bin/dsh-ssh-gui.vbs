' One-click launcher for the dsh-ssh configuration window.
'
' Double-click this file: it starts the window and closes at once, without leaving
' a console behind. When the launch fails — Python missing, tkinter missing — a
' console is left open with the reason, so a silent failure cannot be mistaken for
' a window that simply has not appeared yet.
Option Explicit

Dim fso, shell, here, root, target, code
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

here = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(here)

' The CLI resolves a tkinter-capable Python and launches the window detached.
' Quoting is doubled for the VBScript string literal, so the shell receives a
' single pair of quotes around the path.
target = "node """ & root & "\src\entries\cli.js"" gui --detach"

' 0 hides the console, True waits for the launcher itself to finish. The launcher
' returns as soon as the window process is handed off, not when it closes.
code = shell.Run(target, 0, True)

If code <> 0 Then
  ' Re-run visibly so the diagnostic reaches the user instead of the void.
  shell.Run "cmd /c """ & target & " & echo. & pause""", 1, False
End If
