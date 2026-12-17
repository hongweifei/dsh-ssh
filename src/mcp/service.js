/**
 * Background service management: start / stop / status of the HTTP server.
 *
 * The CLI and the GUI both go through this module, so "the service" means the
 * same thing everywhere:
 *
 * - `serve.json` sits next to `config.json` and records the pid, the bound URL,
 *   the start time and the token source. It is written by the detached server
 *   itself once it is listening, and removed on a clean shutdown.
 * - `serve.log` collects stdout/stderr of the detached process, so a failure to
 *   start is diagnosable (`dsh-ssh serve status` shows the tail).
 *
 * The token is never stored in `serve.json`: the record keeps only the *name* of
 * the environment variable, and the CLI reads the value from the environment.
 */
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROGRAM_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
/** Environment variable a GUI-launched service reads its token from. */
export const TOKEN_ENV = 'DSH_SSH_HTTP_TOKEN'

/** Paths beside the config file. */
export function servicePaths(configPath) {
  const dir = dirname(configPath)
  return {
    dir,
    record: join(dir, 'serve.json'),
    log: join(dir, 'serve.log'),
  }
}

/** Read the service record, or undefined when there is none / it is invalid. */
export function readRecord(configPath) {
  const { record } = servicePaths(configPath)
  if (!existsSync(record)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(record, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Whether a pid is alive right now. */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return error?.code === 'EPERM'
  }
}

/** Poll `GET /healthz`, so status reflects the actual server, not just a pid. */
async function probeHealth(url, timeoutMs = 1500) {
  const base = url.replace(/\/mcp$/, '')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${base}/healthz`, { signal: controller.signal })
    if (!response.ok) return { ok: false, reason: `healthz ${response.status}` }
    const value = await response.json()
    return { ok: true, sessions: value?.sessions ?? 0 }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Current service state.
 * @returns `{ running, stale, record, health, logTail }`.
 */
export async function serviceStatus(configPath) {
  const record = readRecord(configPath)
  const { log } = servicePaths(configPath)
  const logTail = tailOf(log, 2000)
  if (record === undefined) return { running: false, stale: false, record: undefined, health: undefined, logTail }
  const alive = isAlive(record.pid)
  if (!alive) return { running: false, stale: true, record, health: undefined, logTail }
  const health = await probeHealth(String(record.url ?? ''))
  return { running: health.ok, stale: !health.ok, record, health, logTail }
}

/** Last `limit` characters of a file, or ''. */
export function tailOf(path, limit = 2000) {
  try {
    const text = readFileSync(path, 'utf8')
    return text.length <= limit ? text : text.slice(text.length - limit)
  } catch {
    return ''
  }
}

/**
 * Start the HTTP server as a detached background process.
 *
 * @param root0 - config path, bind options, token handling and readiness wait.
 */
export function startService({
  configPath,
  host = '127.0.0.1',
  port = 8765,
  path,
  token,
  tokenEnv = TOKEN_ENV,
  sessionIdleMs,
  waitMs = 6000,
}) {
  const paths = servicePaths(configPath)
  const existing = readRecord(configPath)
  if (existing !== undefined && isAlive(existing.pid)) {
    return { started: false, reason: 'already running', record: existing }
  }
  rmSync(paths.record, { force: true })
  mkdirSync(paths.dir, { recursive: true })

  const args = [join(PROGRAM_DIR, 'src', 'entries', 'mcp.js'), '--http', '--host', host, '--port', String(port)]
  if (path !== undefined) args.push('--path', path)
  if (sessionIdleMs !== undefined) args.push('--session-idle-ms', String(sessionIdleMs))
  args.push('--config', configPath, '--record', paths.record)
  // The token goes through the environment, never through argv: argv is visible
  // to every user on the machine (`wmic process`, `ps`).
  if (token !== undefined && token !== '') args.push('--token-env', tokenEnv)

  const env = { ...process.env }
  if (token !== undefined && token !== '') env[tokenEnv] = token
  else delete env[tokenEnv]

  const logFd = openSync(paths.log, 'a')
  writeFileSync(
    paths.log,
    `${readFileSafe(paths.log)}--- start ${new Date().toISOString()} (node ${process.version}) ---\n`,
    'utf8',
  )
  const child = spawn(process.execPath, args, {
    env,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
    cwd: PROGRAM_DIR,
  })
  closeSync(logFd)
  child.unref()

  return { started: true, pid: child.pid, waitMs, paths }
}

function readFileSafe(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

/**
 * Wait until the detached server writes its record and answers `/healthz`.
 * @returns the record, or undefined when it did not come up in time.
 */
export async function waitForService(configPath, waitMs = 6000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < waitMs) {
    const record = readRecord(configPath)
    if (record !== undefined && isAlive(record.pid)) {
      const health = await probeHealth(String(record.url ?? ''))
      if (health.ok) return record
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return readRecord(configPath)
}

/** Stop the running service. @returns whether something was stopped. */
export async function stopService(configPath, { timeoutMs = 5000 } = {}) {
  const record = readRecord(configPath)
  if (record === undefined) return { stopped: false, reason: 'no service record' }
  const pid = record.pid
  if (!isAlive(pid)) {
    rmSync(servicePaths(configPath).record, { force: true })
    return { stopped: false, reason: 'process was not running', pid }
  }
  try {
    // Windows has no SIGTERM for arbitrary processes; Node maps SIGINT to
    // TerminateProcess there, which is the closest thing available.
    process.kill(pid, process.platform === 'win32' ? 'SIGINT' : 'SIGTERM')
  } catch (error) {
    return { stopped: false, reason: error instanceof Error ? error.message : String(error), pid }
  }
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (!isAlive(pid)) {
      rmSync(servicePaths(configPath).record, { force: true })
      return { stopped: true, pid }
    }
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
  return { stopped: false, reason: 'still running after timeout', pid }
}

/** Remove a stale record whose process is gone. */
export function clearStaleRecord(configPath) {
  const record = readRecord(configPath)
  if (record === undefined) return false
  if (isAlive(record.pid)) return false
  rmSync(servicePaths(configPath).record, { force: true })
  return true
}

export { probeHealth, PROGRAM_DIR }
