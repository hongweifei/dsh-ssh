/**
 * MCP stdio transport.
 *
 * Reads newline-delimited JSON-RPC from stdin, writes responses to stdout and
 * keeps diagnostics on stderr. All protocol logic lives in `core.js`, so this
 * file only moves bytes.
 */
import { createInterface } from 'node:readline'
import { createProtocolCore } from './core.js'

/**
 * Serve one MCP session over this process's stdio until stdin closes.
 * @param root0 - protocol core, shared services and a logging hook.
 */
export function serveStdio({ core, pkg, onShutdown, log = () => {} }) {
  const session = core.createSession()
  let shuttingDown = false

  const send = (message) => {
    if (shuttingDown) return
    try {
      process.stdout.write(`${JSON.stringify(message)}\n`)
    } catch {
      /* the client went away; the close handler exits */
    }
  }

  const handle = async (parsed) => {
    try {
      for (const response of await core.dispatchBatch(session, parsed)) send(response)
    } catch (error) {
      send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      })
    }
  }

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false })
  input.on('line', (line) => {
    const text = line.trim()
    if (text === '') return
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      send(core.parseError(error instanceof Error ? error.message : String(error)))
      return
    }
    void handle(parsed)
  })
  input.on('close', () => shutdown(0))

  function shutdown(code) {
    if (shuttingDown) return
    shuttingDown = true
    session.close()
    onShutdown?.(code)
    // Let a pending stdout write flush, then leave even if a stray handle is
    // still open (a killed ssh child, an askpass temp file, ...).
    const finish = () => process.exit(code)
    if (process.stdout.writableLength === 0) setImmediate(finish)
    else {
      process.stdout.once('drain', finish)
      setTimeout(finish, 500).unref?.()
    }
  }

  process.on('SIGINT', () => shutdown(130))
  process.on('SIGTERM', () => shutdown(143))

  log(`stdio session ready (${pkg.name} ${pkg.version})`)
  return { session, shutdown }
}

/**
 * Build a core plus a stdio server in one call, for the MCP entry.
 */
export function runStdioServer({ tools, getConfig, pkg, onShutdown, log }) {
  const core = createProtocolCore({ tools, getConfig, pkg })
  return serveStdio({ core, pkg, onShutdown, log })
}
