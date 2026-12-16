' Runs tools\auto-update.js --once with no console window (used by the scheduled task).
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = here
shell.Run "node.exe """ & here & "\auto-update.js"" --once", 0, True
