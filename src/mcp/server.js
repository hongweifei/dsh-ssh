/**
 * A stdio MCP server for the same SSH operations the DSH plugin exposes.
 *
 * Transport: MCP stdio, i.e. newline-delimited JSON-RPC 2.0 on stdin/stdout.
 * stdout carries protocol messages only; diagnostics go to stderr.
 *
 * Supported methods: initialize, ping, tools/list, tools/call, plus the
 * `notifications/initialized`, `notifications/cancelled` and `logging/setLevel`
 * housekeeping calls. Protocol versions 2024-11-05 through 2025-06-18 are
 * accepted (the client's version is echoed when known).
 *
 * The server never exits because a tool failed: failures come back as
 * `isError: true` content so the model can read the reason and retry.
 */
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { createAskpass } from '../connection.js'
import { createOsDetector } from '../detect.js'
import { createSessionManager } from '../session.js'
import { createConfigSource, defaultConfigPath, resolveConfigPath } from './config.js'
import { createMcpTools } from './tools.js'

/** Newest protocol revision this server implements. */
const LATEST_PROTOCOL = '2025-06-18'
/** Every revision whose tool semantics this server understands. */
const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18'])

const PARSE_ERROR = -32700
const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601
const INVALID_PARAMS = -32602
const INTERNAL_ERROR = -32603

/** Server metadata read from package.json, so version bumps stay in one place. */
function readPackage() {
  try {
    return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  } catch {
    return { name: 'dsh-ssh', version: '0.0.0' }
  }
}

/** Instructions surfaced to the model by clients that show them. */
function instructionsFor(config) {
  const hosts = config.hosts.map((host) => host.name).join(', ')
  return [
    'SSH tools for configured remote hosts. Call ssh_hosts first to see aliases, OS and warm sessions.',
    hosts === '' ? 'No hosts are configured yet.' : `Configured hosts: ${hosts}.`,
    'ssh_exec runs shell commands with the configured user privileges on the remote host; nothing is sandboxed there.',
    'A persistent login shell is reused per host by default, so cd and environment changes persist between calls; ' +
      'pass "fresh": true for a one-shot connection, multi-line scripts, or commands that read stdin (more, pause, set /p).',
    'Windows hosts run cmd.exe: use Windows commands and %VARIABLE% syntax. Output is decoded as UTF-8 or GBK automatically.',
  ].join(' ')
}

/**
 * Start the MCP server on this process's stdio.
 * @param args - CLI arguments (without the node/script prefix).
 */
export async function runMcpServer(args = process.argv.slice(2)) {
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(
      [
        'dsh-ssh MCP server (stdio)',
        '',
        'Usage: dsh-ssh-mcp [--config <path>]',
        '',
        'Config resolution: --config, $DSH_SSH_CONFIG, then config.json next to mcp.js (' + defaultConfigPath() + ').',
        'The file is JSON: { "hosts": [...], "commandTimeoutMs": 60000, ... }; see config.example.json.',
        'See README.md for the full shape and client snippets.',
        '',
      ].join('\n'),
    )
    return
  }
  const pkg = readPackage()
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${pkg.version}\n`)
    return
  }

  const resolved = resolveConfigPath(args)
  const log = (message) => {
    process.stderr.write(`[dsh-ssh-mcp] ${message}\n`)
  }
  const source = createConfigSource({ path: resolved.path, explicit: resolved.explicit, onLog: log })
  const getConfig = () => source.read()
  // A named config that cannot be read is a startup error; the default path may
  // be absent and simply yields an empty host list.
  getConfig()

  const askpass = createAskpass(() => getConfig().config.askpassPath)
  const detector = createOsDetector()
  const sessions = createSessionManager({ getConfig })
  const tools = createMcpTools({ getConfig, askpass, detector, sessions, configPath: resolved.path })

  let ready = false
  let shuttingDown = false
  const inFlight = new Map()
  const cancelled = new Set()

  const send = (message) => {
    if (shuttingDown) return
    try {
      process.stdout.write(`${JSON.stringify(message)}\n`)
    } catch {
      /* the client went away; the close handler exits */
    }
  }
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
  const replyError = (id, code, message, data) =>
    send({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } })

  function shutdown(code) {
    if (shuttingDown) return
    shuttingDown = true
    for (const controller of inFlight.values()) controller.abort()
    inFlight.clear()
    sessions.closeAll()
    askpass.cleanup()
    process.exitCode = code
    // Let a pending stdout write flush, then leave even if a stray handle is
    // still open (a killed ssh child, an askpass temp file, ...).
    const finish = () => process.exit(code)
    if (process.stdout.writableLength === 0) setImmediate(finish)
    else {
      process.stdout.once('drain', finish)
      setTimeout(finish, 500).unref?.()
    }
  }

  function negotiateVersion(requested) {
    return SUPPORTED_PROTOCOLS.has(requested) ? requested : LATEST_PROTOCOL
  }

  async function handleCall(id, params) {
    const name = params?.name
    if (typeof name !== 'string' || name === '') {
      replyError(id, INVALID_PARAMS, 'tools/call requires a tool name')
      return
    }
    if (!tools.has(name)) {
      replyError(id, INVALID_PARAMS, `Unknown tool: ${name}`)
      return
    }
    const args = params?.arguments ?? {}
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      replyError(id, INVALID_PARAMS, 'tools/call arguments must be an object')
      return
    }
    const key = String(id)
    const controller = new AbortController()
    inFlight.set(key, controller)
    try {
      const outcome = await tools.callSafely(name, args, controller.signal)
      if (cancelled.has(key)) {
        cancelled.delete(key)
        return
      }
      send({ jsonrpc: '2.0', id, result: { content: outcome.content, ...(outcome.isError ? { isError: true } : {}) } })
    } catch (error) {
      if (cancelled.has(key)) {
        cancelled.delete(key)
        return
      }
      replyError(id, INTERNAL_ERROR, error instanceof Error ? error.message : String(error))
    } finally {
      inFlight.delete(key)
    }
  }

  async function handleMessage(message) {
    if (Array.isArray(message)) {
      // JSON-RPC batching was removed in 2025-06-18 but older clients may use it.
      const results = []
      for (const entry of message) {
        const result = await handleOne(entry)
        if (result !== undefined) results.push(result)
      }
      if (results.length > 0) send(results)
      return
    }
    const single = await handleOne(message)
    if (single !== undefined) send(single)
  }

  /**
   * Handle one JSON-RPC message and return the response envelope, or undefined
   * for notifications.
   */
  async function handleOne(message) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return { jsonrpc: '2.0', id: null, error: { code: INVALID_REQUEST, message: 'Invalid Request' } }
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id')
    const id = hasId ? message.id : undefined
    const method = message.method
    const params = message.params
    if (message.jsonrpc !== '2.0' || typeof method !== 'string') {
      return hasId
        ? { jsonrpc: '2.0', id, error: { code: INVALID_REQUEST, message: 'Invalid Request' } }
        : undefined
    }

    // Notifications never get a response.
    if (!hasId) {
      if (method === 'notifications/cancelled') {
        const requestId = params?.requestId
        if (requestId !== undefined) {
          const key = String(requestId)
          cancelled.add(key)
          inFlight.get(key)?.abort()
        }
      }
      // `notifications/initialized` only acknowledges the handshake; `ready`
      // is set by the initialize request itself.
      return undefined
    }

    switch (method) {
      case 'initialize': {
        const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : LATEST_PROTOCOL
        const version = negotiateVersion(requested)
        ready = true
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: version,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: pkg.name ?? 'dsh-ssh', version: pkg.version ?? '0.0.0' },
            instructions: instructionsFor(getConfig().config),
          },
        }
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }
      case 'tools/list': {
        if (!ready) return { jsonrpc: '2.0', id, error: { code: INVALID_REQUEST, message: 'Server not initialized' } }
        return { jsonrpc: '2.0', id, result: { tools: tools.list() } }
      }
      case 'tools/call': {
        if (!ready) return { jsonrpc: '2.0', id, error: { code: INVALID_REQUEST, message: 'Server not initialized' } }
        await handleCall(id, params)
        return undefined
      }
      case 'logging/setLevel':
        return { jsonrpc: '2.0', id, result: {} }
      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: [] } }
      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: [] } }
      default:
        return { jsonrpc: '2.0', id, error: { code: METHOD_NOT_FOUND, message: `Method not found: ${method}` } }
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
      replyError(null, PARSE_ERROR, `Parse error: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    void handleMessage(parsed).catch((error) => {
      replyError(null, INTERNAL_ERROR, error instanceof Error ? error.message : String(error))
    })
  })
  input.on('close', () => shutdown(0))
  process.on('SIGINT', () => shutdown(130))
  process.on('SIGTERM', () => shutdown(143))

  if (process.env.DSH_SSH_DEBUG === '1') {
    log(`ready: ${initial.config.hosts.length} host(s), config ${resolved.path}`)
  }
}

export { LATEST_PROTOCOL, SUPPORTED_PROTOCOLS }
