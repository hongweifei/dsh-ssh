/**
 * MCP Streamable HTTP transport.
 *
 * One endpoint (`/mcp` by default) carries the whole protocol:
 *
 * - `POST /mcp` with a JSON-RPC body returns the response as `application/json`.
 *   A body containing `initialize` creates a session and returns its id in
 *   `Mcp-Session-Id`; later requests must send that header back.
 * - `GET /mcp` opens a Server-Sent-Events stream for server-initiated messages.
 *   This server never pushes unsolicited messages, so the stream only carries
 *   keep-alive comments; it exists because clients may open it and must not
 *   receive a 405.
 * - `DELETE /mcp` terminates the session.
 *
 * Extras that make the thing usable by hand:
 * - `GET /` returns a small JSON description, `GET /healthz` a liveness probe.
 * - `--token` requires `Authorization: Bearer <token>` on every `/mcp` request.
 * - Sessions expire after `--session-idle-ms` without traffic.
 */
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { createProtocolCore } from './core.js'

const DEFAULT_PATH = '/mcp'
const DEFAULT_IDLE_MS = 30 * 60_000
const MAX_BODY_BYTES = 4 * 1024 * 1024
const KEEP_ALIVE_MS = 25_000
/** CORS is permissive: MCP clients run in browsers and on localhost alike. */
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, mcp-session-id, mcp-protocol-version, accept',
  'access-control-expose-headers': 'mcp-session-id',
  'access-control-max-age': '86400',
}

/** Read a request body with a byte cap. */
function readBody(request, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    request.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > limit) {
        const error = new Error(`request body exceeds ${limit} bytes`)
        error.code = 'ETOOLARGE'
        request.destroy()
        reject(error)
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

function sendJson(response, status, value, extra = {}) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...CORS_HEADERS,
    ...extra,
  })
  response.end(body)
}

/** Constant-time-ish comparison for the bearer token. */
function sameSecret(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false
  if (actual.length !== expected.length) return false
  let diff = 0
  for (let index = 0; index < actual.length; index += 1) diff |= actual.charCodeAt(index) ^ expected.charCodeAt(index)
  return diff === 0
}

/**
 * Start an HTTP MCP server.
 * @param root0 - tools, live config accessor, bind options and lifecycle hooks.
 * @returns `{ server, url, close }` once listening (see `onListening` for async).
 */
export function serveHttp({
  tools,
  getConfig,
  pkg,
  host = '127.0.0.1',
  port = 0,
  path = DEFAULT_PATH,
  token,
  tokenEnv,
  sessionIdleMs = DEFAULT_IDLE_MS,
  log = () => {},
  onListening,
}) {
  const core = createProtocolCore({ tools, getConfig, pkg })
  /** sessionId -> { session, stream } */
  const sessions = new Map()
  const startedAt = Date.now()
  const stats = { requests: 0, toolCalls: 0, sessions: 0, errors: 0 }
  /** Record file written on listen, so `dsh-ssh serve status` can find us. */
  let recordPath
  let record = undefined

  function newSessionId() {
    return randomBytes(24).toString('base64url')
  }

  function requireAuth(request, response) {
    if (token === undefined) return true
    const header = request.headers.authorization ?? ''
    const match = /^Bearer\s+(.+)$/i.exec(header)
    if (match !== null && sameSecret(match[1], token)) return true
    stats.errors += 1
    sendJson(response, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } }, {
      'www-authenticate': 'Bearer realm="dsh-ssh"',
    })
    return false
  }

  function sessionFor(request, response, { create = false } = {}) {
    const header = request.headers['mcp-session-id']
    const id = Array.isArray(header) ? header[0] : header
    if (id === undefined || id === '') {
      if (!create) {
        stats.errors += 1
        sendJson(response, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: 'Missing Mcp-Session-Id; send initialize first' },
        })
        return undefined
      }
      const sessionId = newSessionId()
      const session = core.createSession()
      sessions.set(sessionId, { session, stream: undefined })
      stats.sessions += 1
      return sessionId
    }
    const entry = sessions.get(id)
    if (entry === undefined) {
      stats.errors += 1
      sendJson(response, 404, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unknown or expired session' },
      })
      return undefined
    }
    entry.session.touchedAt = Date.now()
    return id
  }

  async function handlePost(request, response) {
    let text
    try {
      text = await readBody(request)
    } catch (error) {
      stats.errors += 1
      sendJson(response, 413, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: error instanceof Error ? error.message : String(error) },
      })
      return
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      stats.errors += 1
      sendJson(response, 200, core.parseError(error instanceof Error ? error.message : String(error)))
      return
    }

    const messages = Array.isArray(parsed) ? parsed : [parsed]
    const isInitialize = messages.some(
      (message) => message !== null && typeof message === 'object' && message.method === 'initialize',
    )
    const sessionId = sessionFor(request, response, { create: isInitialize })
    if (sessionId === undefined) return
    const { session } = sessions.get(sessionId)

    if (messages.some((message) => message?.method === 'tools/call')) stats.toolCalls += 1
    const responses = []
    for (const message of messages) {
      const reply = await session.dispatch(message)
      if (reply !== undefined) responses.push(reply)
    }

    // A notification-only request has nothing to return: 202 says "accepted".
    if (responses.length === 0) {
      response.writeHead(202, { ...CORS_HEADERS, 'mcp-session-id': sessionId })
      response.end()
      return
    }
    const payload = Array.isArray(parsed) ? responses : responses[0]
    sendJson(response, 200, payload, { 'mcp-session-id': sessionId })
  }

  function handleGet(request, response, sessionId) {
    const entry = sessions.get(sessionId)
    if (entry === undefined) return
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...CORS_HEADERS,
    })
    response.write('retry: 3000\n\n')
    const timer = setInterval(() => {
      try {
        response.write(': ping\n\n')
      } catch {
        /* the socket went away; close handles it below */
      }
    }, KEEP_ALIVE_MS)
    entry.stream = response
    const cleanup = () => {
      clearInterval(timer)
      if (entry.stream === response) entry.stream = undefined
    }
    request.on('close', cleanup)
    response.on('close', cleanup)
    response.on('error', cleanup)
  }

  const server = createServer((request, response) => {
    stats.requests += 1
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
    const route = url.pathname.replace(/\/+$/, '') || '/'

    if (request.method === 'OPTIONS') {
      response.writeHead(204, CORS_HEADERS)
      response.end()
      return
    }
    // Every MCP request must accept both content types, per the spec; tolerate
    // clients that send a single one anyway.
    if (route === '/' && request.method === 'GET') {
      sendJson(response, 200, {
        name: `${pkg.name ?? 'dsh-ssh'} MCP server`,
        version: pkg.version ?? '0.0.0',
        endpoint: path,
        transport: 'streamable-http',
        sessions: sessions.size,
        uptimeMs: Date.now() - startedAt,
        auth: token === undefined ? 'none' : 'bearer',
        toolCalls: stats.toolCalls,
        requests: stats.requests,
      })
      return
    }
    if (route === '/healthz') {
      sendJson(response, 200, { ok: true, sessions: sessions.size })
      return
    }
    if (route !== path) {
      sendJson(response, 404, { jsonrpc: '2.0', id: null, error: { code: -32601, message: `No route ${route}` } })
      return
    }
    if (!requireAuth(request, response)) return

    if (request.method === 'POST') {
      void handlePost(request, response).catch((error) => {
        stats.errors += 1
        log(`request failed: ${error instanceof Error ? error.message : String(error)}`)
        if (!response.headersSent) {
          sendJson(response, 500, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
          })
        } else {
          response.end()
        }
      })
      return
    }
    if (request.method === 'GET') {
      const sessionId = sessionFor(request, response)
      if (sessionId === undefined) return
      handleGet(request, response, sessionId)
      return
    }
    if (request.method === 'DELETE') {
      const header = request.headers['mcp-session-id']
      const id = Array.isArray(header) ? header[0] : header
      const entry = id === undefined ? undefined : sessions.get(id)
      if (entry === undefined) {
        sendJson(response, 404, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unknown session' } })
        return
      }
      entry.session.close()
      entry.stream?.end()
      sessions.delete(id)
      sendJson(response, 200, { ok: true })
      return
    }
    sendJson(response, 405, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Method not allowed' } })
  })

  server.keepAliveTimeout = 65_000
  server.headersTimeout = 70_000

  /** Drop sessions with no traffic for `sessionIdleMs`. */
  const sweeper = setInterval(() => {
    const now = Date.now()
    for (const [id, entry] of sessions) {
      if (now - entry.session.touchedAt <= sessionIdleMs) continue
      entry.session.close()
      entry.stream?.end()
      sessions.delete(id)
      log(`session ${id.slice(0, 8)}… expired`)
    }
  }, Math.min(60_000, Math.max(5_000, Math.floor(sessionIdleMs / 4))))
  sweeper.unref?.()

  let closing = false
  const close = () => {
    if (closing) return
    closing = true
    clearInterval(sweeper)
    for (const [, entry] of sessions) {
      entry.session.close()
      entry.stream?.end()
    }
    sessions.clear()
    return new Promise((resolve) => server.close(() => resolve()))
  }

  server.on('error', (error) => {
    log(`http server error: ${error.message}`)
  })

  return {
    server,
    stats,
    sessions,
    close,
    /** Where to write the running-server record (optional). */
    setRecordPath(target) {
      recordPath = target
    },
    /** Live counters for `GET /` and the GUI status view. */
    snapshot() {
      return {
        ...stats,
        activeSessions: sessions.size,
        uptimeMs: Date.now() - startedAt,
        url: record?.url,
      }
    },
    listen() {
      return new Promise((resolve, reject) => {
        // `error` before listening means "could not bind"; report it to the
        // caller so `serve start` fails loudly instead of hanging or claiming
        // success.
        const onError = (error) => {
          server.removeListener('listening', onListeningOnce)
          reject(error)
        }
        const onListeningOnce = () => {
          server.removeListener('error', onError)
          server.removeListener('listening', onListeningOnce)
          const address = server.address()
          const actualPort = typeof address === 'object' && address !== null ? address.port : port
          const url = `http://${host.includes(':') ? `[${host}]` : host}:${actualPort}${path}`
          record = {
            pid: process.pid,
            url,
            host,
            port: actualPort,
            path,
            tokenEnv,
            startedAt: new Date().toISOString(),
            node: process.version,
          }
          if (recordPath !== undefined) {
            try {
              writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
            } catch (error) {
              log(`cannot write ${recordPath}: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
          log(`listening on ${url}`)
          onListening?.({ url, port: actualPort })
          resolve({ url, port: actualPort })
        }
        server.once('error', onError)
        server.once('listening', onListeningOnce)
        server.listen(port, host)
      })
    },
  }
}

export { DEFAULT_PATH, DEFAULT_IDLE_MS }
