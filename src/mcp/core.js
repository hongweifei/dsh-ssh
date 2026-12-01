/**
 * Transport-independent JSON-RPC core.
 *
 * The same protocol state machine serves every transport: stdio (`server.js`)
 * and Streamable HTTP (`http.js`). A transport only has to feed it parsed JSON
 * and write back whatever `dispatch` returns, so the two never drift apart.
 *
 * One `ProtocolSession` is one MCP session: it owns the initialize handshake,
 * the in-flight tool calls and their cancellation. HTTP keeps one per
 * `Mcp-Session-Id`; stdio keeps exactly one.
 */
import { readFileSync } from 'node:fs'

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
export function readPackage() {
  try {
    return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  } catch {
    return { name: 'dsh-ssh', version: '0.0.0' }
  }
}

/** Instructions surfaced to the model by clients that show them. */
export function instructionsFor(config) {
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

/** One MCP session: handshake state, in-flight calls and cancellation. */
class ProtocolSession {
  constructor({ tools, getConfig, pkg }) {
    this.tools = tools
    this.getConfig = getConfig
    this.pkg = pkg
    this.ready = false
    this.closed = false
    this.seq = 0
    this.inFlight = new Map()
    this.cancelled = new Set()
    /** Protocol version the client asked for, echoed back. */
    this.protocolVersion = LATEST_PROTOCOL
    /** When the session was last used (HTTP expiry). */
    this.touchedAt = Date.now()
  }

  /** Abort everything still running and mark the session unusable. */
  close() {
    this.closed = true
    for (const controller of this.inFlight.values()) controller.abort()
    this.inFlight.clear()
  }

  /** Handle one already-parsed message; returns a response, or undefined. */
  async dispatch(message) {
    this.touchedAt = Date.now()
    const response = await this.handleOne(message)
    return response
  }

  async handleOne(message) {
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
          this.cancelled.add(key)
          this.inFlight.get(key)?.abort()
        }
      }
      // `notifications/initialized` only acknowledges the handshake; `ready` is
      // set by the initialize request itself.
      return undefined
    }

    switch (method) {
      case 'initialize': {
        const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : LATEST_PROTOCOL
        this.protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : LATEST_PROTOCOL
        this.ready = true
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: this.protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: this.pkg.name ?? 'dsh-ssh', version: this.pkg.version ?? '0.0.0' },
            instructions: instructionsFor(this.getConfig().config),
          },
        }
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }
      case 'tools/list': {
        if (!this.ready) return { jsonrpc: '2.0', id, error: { code: INVALID_REQUEST, message: 'Server not initialized' } }
        return { jsonrpc: '2.0', id, result: { tools: this.tools.list() } }
      }
      case 'tools/call': {
        if (!this.ready) return { jsonrpc: '2.0', id, error: { code: INVALID_REQUEST, message: 'Server not initialized' } }
        return this.callTool(id, params)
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

  async callTool(id, params) {
    const name = params?.name
    if (typeof name !== 'string' || name === '') {
      return { jsonrpc: '2.0', id, error: { code: INVALID_PARAMS, message: 'tools/call requires a tool name' } }
    }
    if (!this.tools.has(name)) {
      return { jsonrpc: '2.0', id, error: { code: INVALID_PARAMS, message: `Unknown tool: ${name}` } }
    }
    const args = params?.arguments ?? {}
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return { jsonrpc: '2.0', id, error: { code: INVALID_PARAMS, message: 'tools/call arguments must be an object' } }
    }
    const key = String(id)
    const controller = new AbortController()
    this.inFlight.set(key, controller)
    try {
      const outcome = await this.tools.callSafely(name, args, controller.signal)
      if (this.cancelled.has(key)) {
        this.cancelled.delete(key)
        return undefined
      }
      return {
        jsonrpc: '2.0',
        id,
        result: { content: outcome.content, ...(outcome.isError ? { isError: true } : {}) },
      }
    } catch (error) {
      if (this.cancelled.has(key)) {
        this.cancelled.delete(key)
        return undefined
      }
      return { jsonrpc: '2.0', id, error: { code: INTERNAL_ERROR, message: error instanceof Error ? error.message : String(error) } }
    } finally {
      this.inFlight.delete(key)
    }
  }
}

/**
 * Build the protocol core shared by all transports.
 * @param root0 - tools, live config accessor and package metadata.
 */
export function createProtocolCore({ tools, getConfig, pkg = readPackage() }) {
  return {
    pkg,
    /** Open one independent MCP session. */
    createSession() {
      return new ProtocolSession({ tools, getConfig, pkg })
    },
    /**
     * Dispatch one message or a batch.
     * @returns an array of responses (empty when nothing needs a reply).
     */
    async dispatchBatch(session, message) {
      if (Array.isArray(message)) {
        // JSON-RPC batching was removed in 2025-06-18, but older clients use it.
        const results = []
        for (const entry of message) {
          const response = await session.dispatch(entry)
          if (response !== undefined) results.push(response)
        }
        return results
      }
      const single = await session.dispatch(message)
      return single === undefined ? [] : [single]
    },
    /** Build the error envelope for unparsable input. */
    parseError(detail) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: PARSE_ERROR, message: `Parse error${detail === undefined ? '' : `: ${detail}`}` },
      }
    },
  }
}

export { LATEST_PROTOCOL, SUPPORTED_PROTOCOLS, ProtocolSession }
