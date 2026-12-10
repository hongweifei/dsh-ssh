/**
 * `serve` and `client`: the background MCP HTTP service and registration of its
 * endpoint in a client's own configuration file.
 */
import { join } from 'node:path'
import { defaultConfigPath } from '../mcp/config.js'

/**
 * `serve` — manage the background MCP HTTP service.
 *
 * The token is never written to disk: `--token` is moved into the environment
 * variable the server reads, and only that variable's name is recorded.
 */
export async function runServe(action, flags, resolved) {
  const service = await import('../mcp/service.js')
  const token = typeof flags['--token'] === 'string' ? flags['--token'] : undefined
  const tokenEnv = typeof flags['--token-env'] === 'string' ? flags['--token-env'] : service.TOKEN_ENV
  const host = typeof flags['--host'] === 'string' ? flags['--host'] : '127.0.0.1'
  const portText = typeof flags['--port'] === 'string' ? flags['--port'] : '8765'
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port 需要 0-65535：${portText}`)

  if (action === 'start') {
    // An env-provided token takes precedence, so `--token-env` alone works.
    const effective = token ?? (typeof flags['--token-env'] === 'string' ? process.env[tokenEnv] : undefined)
    if (token !== undefined && token === '') throw new Error('--token 不能为空')
    const result = service.startService({
      configPath: resolved.path,
      host,
      port,
      path: typeof flags['--path'] === 'string' ? flags['--path'] : undefined,
      token: effective,
      tokenEnv,
      sessionIdleMs: typeof flags['--session-idle-ms'] === 'string' ? Number(flags['--session-idle-ms']) : undefined,
    })
    if (result.started === false) {
      process.stdout.write(`服务已在运行（pid ${result.record.pid}，${result.record.url}）\n`)
      return 0
    }
    const record = await service.waitForService(resolved.path, result.waitMs)
    if (record === undefined) {
      process.stderr.write(`服务启动失败，日志：${service.servicePaths(resolved.path).log}\n`)
      process.stderr.write(service.tailOf(service.servicePaths(resolved.path).log, 1500))
      return 1
    }
    process.stdout.write(`服务已启动 pid=${record.pid}\n  endpoint ${record.url}\n`)
    process.stdout.write(`  ${record.tokenEnv === undefined ? '无需认证' : `需要 Authorization: Bearer <${record.tokenEnv}>`}\n`)
    process.stdout.write(`  记录 ${service.servicePaths(resolved.path).record}\n`)
    return 0
  }

  if (action === 'stop') {
    const result = await service.stopService(resolved.path)
    if (result.stopped) {
      process.stdout.write(`已停止 pid=${result.pid}\n`)
      return 0
    }
    process.stderr.write(`未停止：${result.reason}\n`)
    return result.reason === 'no service record' ? 0 : 1
  }

  if (action === 'logs') {
    const lineCount = Number(typeof flags['--lines'] === 'string' ? flags['--lines'] : 40)
    const text = service.tailOf(service.servicePaths(resolved.path).log, 20_000)
    const lines = text.split(/\r?\n/).filter((line) => line !== '')
    process.stdout.write(`${lines.slice(-lineCount).join('\n')}\n`)
    return 0
  }

  if (action === 'status') {
    const status = await service.serviceStatus(resolved.path)
    if (status.running) {
      process.stdout.write(`运行中 pid=${status.record.pid} ${status.record.url}\n`)
      process.stdout.write(`  会话 ${status.health?.sessions ?? 0} 个，启动于 ${status.record.startedAt}\n`)
      process.stdout.write(`  认证 ${status.record.tokenEnv === undefined ? '无' : `Bearer <${status.record.tokenEnv}>`}\n`)
      return 0
    }
    if (status.stale) {
      const cleaned = service.clearStaleRecord(resolved.path)
      process.stdout.write(`上次的进程已退出（pid ${status.record.pid}）${cleaned ? '，已清理记录' : ''}\n`)
      const tail = status.logTail.trim().split(/\r?\n/).slice(-8).join('\n')
      if (tail !== '') process.stdout.write(`日志末尾：\n${tail}\n`)
      return 1
    }
    process.stdout.write('未运行\n')
    return 1
  }
  process.stderr.write(`未知 serve 子命令：${action}（start / stop / status / logs）\n`)
  return 2
}

/** Client config files this command knows how to edit. */

export const CLIENT_TARGETS = {
  cursor: (home) => join(home, '.cursor', 'mcp.json'),
  'claude-desktop': (home) =>
    process.platform === 'win32'
      ? join(process.env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
      : process.platform === 'darwin'
        ? join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
        : join(home, '.config', 'Claude', 'claude_desktop_config.json'),
  'claude-code': (home) => join(home, '.claude.json'),
}

/**
 * `client show|add|remove` — print or register this server in a client's config.
 *
 * It only edits the `mcpServers` object, leaving every other key untouched, and
 * keeps a `.bak` beside the file it changes.
 */
export async function runClientRegistration(positional, flags) {
  const { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync } = await import('node:fs')
  const { homedir } = await import('node:os')
  const { join } = await import('node:path')
  const action = positional[0] ?? 'show'
  const target = positional[1] ?? 'cursor'
  const name = typeof flags['--name'] === 'string' ? flags['--name'] : 'dsh-ssh'

  const resolvedPath = (() => {
    if (target === 'file') {
      if (typeof flags['--file'] !== 'string') throw new Error('client 目标为 file 时需要 --file <path>')
      return flags['--file']
    }
    const known = CLIENT_TARGETS[target]
    if (known === undefined) {
      throw new Error(`未知客户端：${target}（可选 ${Object.keys(CLIENT_TARGETS).join(' / ')} / file）`)
    }
    return known(homedir())
  })()

  const entry = {
    type: 'streamable-http',
    url: typeof flags['--url'] === 'string' ? flags['--url'] : 'http://127.0.0.1:8765/mcp',
  }
  if (typeof flags['--token-env'] === 'string') {
    entry.headers = { Authorization: `Bearer \${${flags['--token-env']}}` }
  }

  if (action === 'show') {
    process.stdout.write(`${target}: ${resolvedPath}\n${JSON.stringify({ mcpServers: { [name]: entry } }, null, 2)}\n`)
    return 0
  }

  const snippet = JSON.stringify({ mcpServers: { [name]: entry } }, null, 2)
  if (action === 'add' || action === 'remove') {
    let data = {}
    if (existsSync(resolvedPath)) {
      try {
        const text = readFileSync(resolvedPath, 'utf8')
        data = text.trim() === '' ? {} : JSON.parse(text)
      } catch (error) {
        throw new Error(`${resolvedPath} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
      }
      if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error(`${resolvedPath} 的顶层必须是 JSON 对象`)
      }
      copyFileSync(resolvedPath, `${resolvedPath}.bak`)
    }
    if (data.mcpServers === undefined) data.mcpServers = {}
    if (action === 'add') data.mcpServers[name] = entry
    else if (data.mcpServers[name] === undefined) {
      process.stdout.write(`${resolvedPath} 里没有 ${name}，无需改动\n`)
      return 0
    } else delete data.mcpServers[name]
    mkdirSync(join(resolvedPath, '..'), { recursive: true })
    writeFileSync(resolvedPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    process.stdout.write(`${action === 'add' ? '已写入' : '已移除'} ${name} → ${resolvedPath}\n`)
    if (action === 'add') process.stdout.write(`${snippet}\n`)
    return 0
  }
  process.stderr.write(`未知 client 子命令：${action}（show / add / remove）\n`)
  return 2
}

export { defaultConfigPath }
