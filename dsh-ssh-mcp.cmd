@echo off
rem Portable launcher for Windows: no PATH setup, no install.
rem MCP clients (Claude Desktop, Cursor, ...) can use this file as "command":
rem   { "command": "D:\\Tools\\dsh-ssh\\dsh-ssh-mcp.cmd", "args": [] }
rem Config lives next to this file: config.json (falls back to config.example.json
rem guidance when absent). Extra args such as --config <path> are passed through.
setlocal
node "%~dp0mcp.js" %*
