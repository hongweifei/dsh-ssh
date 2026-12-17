/**
 * A stdio MCP server for the same SSH operations the DSH plugin exposes.
 *
 * This module only wires the pieces together: config, credentials, sessions and
 * the protocol transports live in their own files. `runMcpServer` keeps the
 * historical stdio behaviour and adds `--http` for the Streamable HTTP transport.
 *
 *   node src/entries/mcp.js                                  # stdio
 *   node src/entries/mcp.js --http --port 8765               # http://127.0.0.1:8765/mcp
 *   node src/entries/cli.js serve --port 8765 --token s3cret # same, managed from the CLI
 */
import { readFileSync, unlinkSync } from 'node:fs'
import { createAskpass } from '../ssh/connection.js'
import { createOsDetector } from '../ssh/detect.js'
import { createSessionManager } from '../ssh/session.js'
import { createConfigSource, defaultConfigPath, resolveConfigPath } from './config.js'
import { readPackage } from './core.js'
import { serveHttp } from './http.js'
import { runStdioServer } from './stdio.js'
import { createMcpTools } from './tools.js'

const DEFAULT_HTTP_PORT = 8765

/** Parse the flags this entry point understands. */
export function parseServeArgs(args) {
  const options = {
    http: false,
    host: '127.0.0.1',
    port: undefined,
    path: undefined,
    token: undefined,
    tokenEnv: undefined,
    sessionIdleMs: undefined,
    config: undefined,
    record: undefined,
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    const value = () => {
      const next = args[index + 1]
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value`)
      index += 1
      return next
    }
    const inline = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : undefined
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    switch (flag) {
      case '--http':
        options.http = true
        break
      case '--host':
        options.host = inline ?? value()
        break
      case '--port': {
        const text = inline ?? value()
        const port = Number(text)
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port must be 0-65535, got ${text}`)
        options.port = port
        break
      }
      case '--path':
        options.path = inline ?? value()
        if (!options.path.startsWith('/')) throw new Error('--path must start with "/"')
        break
      case '--token':
        options.token = inline ?? value()
        break
      case '--token-env':
        options.tokenEnv = inline ?? value()
        break
      case '--record':
        options.record = inline ?? value()
        break
      case '--session-idle-ms': {
        const text = inline ?? value()
        const ms = Number(text)
        if (!Number.isInteger(ms) || ms < 1000) throw new Error(`--session-idle-ms must be >= 1000, got ${text}`)
        options.sessionIdleMs = ms
        break
      }
      case '--config':
        options.config = inline ?? value()
        break
      default:
        // Unknown flags are ignored on purpose: clients sometimes append their
        // own switches, and stdio protocol traffic must never be disturbed.
        break
    }
  }
  return options
}

/**
 * Build the shared services (config, credentials, sessions, tools) once.
 * @param root0 - resolved config path and the transport log sink.
 */
export function createServices({ configPath, explicit, log }) {
  const source = createConfigSource({ path: configPath, explicit, onLog: log })
  const getConfig = () => source.read()
  // A named config that cannot be read is a startup error; the default path may
  // be absent and simply yields an empty host list.
  getConfig()
  const askpass = createAskpass(() => getConfig().config.askpassPath)
  const detector = createOsDetector()
  const sessions = createSessionManager({ getConfig })
  const tools = createMcpTools({ getConfig, askpass, detector, sessions, configPath })
  return {
    getConfig,
    tools,
    sessions,
    askpass,
    /** Release everything the transport created. */
    dispose() {
      sessions.closeAll()
      askpass.cleanup()
    },
  }
}

/**
 * Start the MCP server on stdio or HTTP.
 * @param args - CLI arguments (without the node/script prefix).
 */
export async function runMcpServer(args = process.argv.slice(2)) {
  const pkg = readPackage()
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(
      [
        'dsh-ssh MCP server',
        '',
        'Usage: dsh-ssh-mcp [--http] [--host 127.0.0.1] [--port 8765] [--path /mcp] [--token <secret>] [--config <path>]',
        '',
        'Without --http it speaks JSON-RPC on stdio, which is what MCP clients expect by default.',
        'With --http it serves the Streamable HTTP transport (POST/GET/DELETE on the path).',
        '',
        'Config resolution: --config, $DSH_SSH_CONFIG, then config/config.json in the program folder (' + defaultConfigPath() + ').',
        'The file is JSON: { "hosts": [...], "commandTimeoutMs": 60000, ... }; see config/config.example.json.',
        '',
      ].join('\n'),
    )
    return
  }
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${pkg.version}\n`)
    return
  }

  const options = parseServeArgs(args)
  const log = (message) => process.stderr.write(`[dsh-ssh-mcp] ${message}\n`)
  const resolved = resolveConfigPath(
    options.config === undefined ? [] : ['--config', options.config],
  )
  const services = createServices({ configPath: resolved.path, explicit: resolved.explicit, log })

  if (!options.http) {
    runStdioServer({
      tools: services.tools,
      getConfig: services.getConfig,
      pkg,
      log: (message) => {
        if (process.env.DSH_SSH_DEBUG === '1') log(message)
      },
      onShutdown: () => services.dispose(),
    })
    return
  }

  const http = serveHttp({
    tools: services.tools,
    getConfig: services.getConfig,
    pkg,
    host: options.host,
    port: options.port ?? DEFAULT_HTTP_PORT,
    path: options.path,
    token: options.token ?? (options.tokenEnv === undefined ? undefined : process.env[options.tokenEnv]),
    tokenEnv: options.tokenEnv,
    sessionIdleMs: options.sessionIdleMs,
    log,
  })
  if (options.record !== undefined) http.setRecordPath(options.record)
  let url
  try {
    ({ url } = await http.listen())
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`[dsh-ssh-mcp] cannot listen: ${message}\n`)
    services.dispose()
    process.exit(1)
  }
  process.stdout.write(`MCP HTTP listening on ${url}\n`)
  const shutdown = (code) => {
    // Remove the record first, so `status` never sees a dead pid as running.
    if (options.record !== undefined) {
      try {
        const current = JSON.parse(readFileSync(options.record, 'utf8'))
        if (current?.pid === process.pid) unlinkSync(options.record)
      } catch {
        /* no record to remove */
      }
    }
    void http.close().then(() => {
      services.dispose()
      process.exit(code)
    })
  }
  process.on('SIGINT', () => shutdown(130))
  process.on('SIGTERM', () => shutdown(143))
}

export { DEFAULT_HTTP_PORT }
