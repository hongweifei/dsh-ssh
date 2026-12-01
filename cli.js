#!/usr/bin/env node
/**
 * Command line entry point: host management plus the MCP server.
 *
 *   dsh-ssh list
 *   dsh-ssh add --name prod --host example.com --user deploy --auth key
 *   dsh-ssh test prod
 *   dsh-ssh gui      # tkinter window
 *   dsh-ssh mcp      # stdio MCP server for MCP clients
 */
import { runCli } from './src/cli/main.js'

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = typeof code === 'number' ? code : 0
  })
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
