#!/usr/bin/env node
/**
 * Entry point of the standalone MCP server.
 *
 * MCP clients start this file as a child process and talk JSON-RPC over stdio.
 * By default the server reads `config.json` from the same folder as this file,
 * so the whole directory can be moved or copied as one self-contained bundle:
 *
 *   { "command": "node", "args": ["D:/Tools/dsh-ssh/mcp.js"] }
 *
 * `--config <path>` (or `$DSH_SSH_CONFIG`) points at a shared config instead.
 * `dsh-ssh-mcp` on PATH is the same entry point after `npm install -g` or
 * `npm link`.
 */
import { runMcpServer } from './src/mcp/server.js'

runMcpServer(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`[dsh-ssh-mcp] ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
