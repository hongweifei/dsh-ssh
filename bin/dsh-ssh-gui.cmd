@echo off
rem One-click launcher for the dsh-ssh configuration window.
rem
rem Double-clicking this file opens the window and returns to the prompt at once:
rem --detach hands the window off to its own process, so no console stays open
rem behind it. Use dsh-ssh.cmd in this folder instead when you want the console to
rem wait, for example to read a startup error in place.
setlocal
node "%~dp0..\src\entries\cli.js" gui --detach %*
