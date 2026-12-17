@echo off
rem Portable launcher for Windows: no PATH setup, no install.
rem MCP clients can use this file as "command":
rem   { "command": "D:\\Tools\\dsh-ssh\\bin\\dsh-ssh-mcp.cmd", "args": [] }
rem The config lives at config\config.json under the program folder.
rem Extra args such as --config <path> are passed through.
setlocal
node "%~dp0..\src\entries\mcp.js" %*
