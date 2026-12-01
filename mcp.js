#!/usr/bin/env node
/**
 * Entry point of the standalone MCP server.
 *
 * MCP clients start this file as a child process and talk JSON-RPC over stdio:
 *
 *   { "command": "node", "args": ["D:/path/to/dsh-ssh/mcp.js", "--config", "C:/Users/me/.dsh-ssh/config.json"] }
 *
 * `dsh-ssh-mcp` on PATH is the same entry point after `npm install -g` or
 * `npm link`.
 */
import { runMcpServer } from './src/mcp/server.js'

runMcpServer(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`[dsh-ssh-mcp] ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
