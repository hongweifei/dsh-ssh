@echo off
rem Portable launcher: no PATH setup, no install.
rem   dsh-ssh list
rem   dsh-ssh add --name prod --host example.com --user deploy
rem   dsh-ssh gui
rem   dsh-ssh mcp
rem Config lives next to this file: config.json. Extra args are passed through.
setlocal
node "%~dp0cli.js" %*
