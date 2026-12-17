@echo off
rem Portable launcher: no PATH setup, no install.
rem   bin\dsh-ssh.cmd list
rem   bin\dsh-ssh.cmd add --name prod --host example.com --user deploy
rem   bin\dsh-ssh.cmd gui
rem   bin\dsh-ssh.cmd mcp
rem The config lives at config\config.json under the program folder.
rem Extra args are passed through.
setlocal
node "%~dp0..\src\entries\cli.js" %*
