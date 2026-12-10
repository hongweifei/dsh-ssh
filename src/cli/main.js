/**
 * `dsh-ssh` command line: manage the portable config from a terminal.
 *
 * Commands
 *   path                          print the config file the CLI uses
 *   list                          list configured hosts (secrets masked)
 *   show <name>                   print one host entry, password masked
 *   add [options]                 add a host (interactive when options are omitted)
 *   edit <name> [options]         change fields of a host
 *   remove <name>                 delete a host
 *   test <name>                   open an SSH session and run one probe command
 *   exec <name> [--] <command>    run one command through the persistent shell
 *   mcp [--config <path>]         run the MCP stdio server
 *   gui [--detach]                open the tkinter configuration window
 *
 * Every command accepts `--config <path>` (or `$DSH_SSH_CONFIG`) like the server.
 * Prompts only appear when a needed field was not given on the command line, so
 * the CLI stays usable from scripts.
 */
import { spawn, spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAskpass, connectionFor } from '../ssh/connection.js'
import { createOsDetector } from '../ssh/detect.js'
import { createSessionManager } from '../ssh/session.js'
import { resolveHostOs } from '../ssh/remote.js'
import { requireHost } from '../ssh/openssh.js'
import { diagnoseConnectionFailure } from '../base/retry.js'
import { defaultConfigPath, resolveConfigPath } from '../mcp/config.js'
import {
  describeHost,
  findHostIndex,
  readRaw,
  removeHost,
  replaceHost,
  upsertHost,
  validate,
  writeRaw,
} from '../mcp/store.js'
import { askConfirm, askHidden, askLine } from './prompt.js'

const PROGRAM_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Flags that take a value. */
const VALUE_FLAGS = new Set([
  '--config',
  '--name',
  '--host',
  '--port',
  '--user',
  '--username',
  '--os',
  '--auth',
  '--description',
  '--identity',
  '--password',
  '--password-env',
  '--password-file',
  '--extra',
  '--timeout',
  '--encoding',
  '--path',
  '--token',
  '--token-env',
  '--session-idle-ms',
  '--config-out',
  '--lines',
  '--url',
  '--file',
])

/** Split argv into flags and positionals; `--` ends flag parsing. */
function parseArgs(argv) {
  const flags = {}
  const extra = []
  const positional = []
  let stopped = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (stopped) {
      positional.push(arg)
      continue
    }
    if (arg === '--') {
      stopped = true
      continue
    }
    if (arg.startsWith('--') && arg.includes('=')) {
      const at = arg.indexOf('=')
      const key = arg.slice(0, at)
      flags[key] = arg.slice(at + 1)
      continue
    }
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`${arg} needs a value`)
      if (arg === '--extra') extra.push(value)
      else flags[arg] = value
      index += 1
      continue
    }
    if (arg === '-h') {
      flags['--help'] = 'true'
      continue
    }
    if (arg.startsWith('--')) {
      flags[arg] = 'true'
      continue
    }
    positional.push(arg)
  }
  return { flags, positional, extra }
}

const OS_CHOICES = ['auto', 'linux', 'macos', 'windows']
const AUTH_CHOICES = ['agent', 'key', 'password']
const STRICT_CHOICES = ['accept-new', 'yes', 'no', 'ask']

const HELP = `dsh-ssh — manage SSH hosts for the dsh-ssh tools

Usage: dsh-ssh <command> [options]

  path                        Print the config file in use
  list                        List configured hosts
  show <name>                 Show one host
  add [options]               Add a host (asks for anything missing)
  edit <name> [options]       Change a host
  remove <name>               Delete a host
  test <name>                 Connect and run a probe command
  exec <name> -- <command>    Run one command in the persistent shell
  gui                         Open the tkinter configuration window
  gui --detach                Open it and return at once, for a double-clicked launcher
  mcp                         Run the MCP stdio server here (foreground)
  serve <start|stop|status|logs>
                              Manage the background MCP HTTP service
  client <show|add|remove>    Register this endpoint in a client config file

Host options
  --name <alias>  --host <addr>  --port <n>  --user <name>
  --os auto|linux|macos|windows  --auth agent|key|password
  --identity <path>              private key for --auth key
  --password-env <VAR>           read the password from an environment variable
  --password-file <path>         read the password from a file
  --password <text>              inline password (stored in plain text)
  --description <text>  --extra <Key=Value>  --timeout <ms>

Service options (serve start)
  --host <addr>       bind address, default 127.0.0.1
  --port <n>          port, default 8765 (0 = pick a free one)
  --path </mcp>       endpoint path
  --token <secret>    require "Authorization: Bearer <secret>"
  --token-env <VAR>   read the token from an environment variable instead
  --session-idle-ms <n>

Global options
  --config <path>   config.json to use (default: next to mcp.js)
  --encoding auto|utf8|gbk
`

/** Read the config path from global flags. */
function configPathOf(flags) {
  const args = []
  if (typeof flags['--config'] === 'string') args.push('--config', flags['--config'])
  return resolveConfigPath(args)
}

/** Print one host as an aligned two-column block. */
function printHost(name, entry) {
  const { destination, secret } = describeHost(entry)
  const lines = [
    [`alias`, name],
    [`address`, destination],
    [`os`, entry.os ?? 'auto`'],
    [`auth`, entry.auth ?? 'agent'],
    [`secret`, secret],
  ]
  if (entry.description !== undefined) lines.push(['note', entry.description])
  const width = Math.max(...lines.map(([label]) => label.length))
  for (const [label, value] of lines) process.stdout.write(`  ${label.padEnd(width)}  ${value}\n`)
}

/**
 * Collect one host from flags, prompts and the existing entry.
 *
 * Precedence per field: explicit flag → existing value → prompt. A prompt only
 * happens for a field that is still empty and only when a human is present;
 * otherwise `askLine(..., { required: true })` fails with a message naming the
 * flag to use, so a script never silently writes an empty host.
 */
async function collectHost(flags, existing = {}) {
  const pick = (key) => (typeof flags[key] === 'string' ? flags[key] : undefined)

  const name = pick('--name') ?? existing.name ?? (await askLine('别名: ', { required: true, label: '--name' }))
  const host =
    pick('--host') ??
    existing.host ??
    (await askLine(`地址 [${name}]: `, { default: name }))
  const username =
    pick('--user') ??
    pick('--username') ??
    existing.username ??
    (await askLine('登录用户: ', { required: true, label: '--user' }))

  const portText =
    pick('--port') ??
    (existing.port === undefined ? undefined : String(existing.port)) ??
    (await askLine('端口 [22]: ', { default: '22' }))
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`端口不合法: ${portText}`)

  const osDefault = existing.os ?? 'auto'
  const os =
    pick('--os') ??
    existing.os ??
    (await askLine(`系统类型 auto|linux|macos|windows [${osDefault}]: `, { default: osDefault }))
  if (!OS_CHOICES.includes(os)) throw new Error(`os 只能是 ${OS_CHOICES.join(' / ')}`)

  const authDefault = existing.auth ?? 'agent'
  const auth =
    pick('--auth') ??
    existing.auth ??
    (await askLine(`认证 agent|key|password [${authDefault}]: `, { default: authDefault }))
  if (!AUTH_CHOICES.includes(auth)) throw new Error(`auth 只能是 ${AUTH_CHOICES.join(' / ')}`)

  const entry = { name, host, port, username, os, auth }
  // An explicit empty value (`--description=`) clears the field; omitting the
  // flag keeps whatever the entry already had.
  if (Object.prototype.hasOwnProperty.call(flags, '--description')) {
    const description = flags['--description']
    if (description === '') delete entry.description
    else entry.description = description
  } else if (existing.description !== undefined && existing.description !== '') {
    entry.description = existing.description
  }
  const inheritedExtra = Array.isArray(existing.extraOptions) ? existing.extraOptions : []
  const chosenExtra = Array.isArray(flags.extraList) ? flags.extraList : []
  const mergedExtra = [...inheritedExtra, ...chosenExtra]
  if (mergedExtra.length > 0) entry.extraOptions = [...new Set(mergedExtra)]

  if (auth === 'key') {
    entry.identityFile =
      pick('--identity') ??
      existing.identityFile ??
      (await askLine('私钥路径 [~/.ssh/id_ed25519]: ', { default: '~/.ssh/id_ed25519' }))
    // A key can carry its own passphrase; reuse the same two sources.
    if (pick('--password-env') !== undefined) entry.passwordEnv = pick('--password-env')
    else if (pick('--password-file') !== undefined) entry.passwordFile = pick('--password-file')
    else if (existing.passwordEnv !== undefined) entry.passwordEnv = existing.passwordEnv
    else if (existing.passwordFile !== undefined) entry.passwordFile = existing.passwordFile
  }

  if (auth === 'password') {
    const fromEnv = pick('--password-env')
    const fromFile = pick('--password-file')
    const inline = pick('--password')
    if (fromEnv !== undefined) entry.passwordEnv = fromEnv
    else if (fromFile !== undefined) entry.passwordFile = fromFile
    else if (inline !== undefined) entry.password = inline
    else if (existing.passwordEnv !== undefined) entry.passwordEnv = existing.passwordEnv
    else if (existing.passwordFile !== undefined) entry.passwordFile = existing.passwordFile
    else if (existing.password !== undefined) entry.password = existing.password
    else {
      const source = await askLine('口令来源 1=环境变量 2=密码文件 3=直接输入 [1]: ', { default: '1' })
      if (source === '2') {
        entry.passwordFile = await askLine('密码文件路径: ', { required: true, label: '--password-file' })
      } else if (source === '3') {
        entry.password = await askHidden('密码（不回显）: ', { required: true })
      } else {
        entry.passwordEnv = await askLine('环境变量名 [DSH_SSH_PASSWORD]: ', { default: 'DSH_SSH_PASSWORD' })
      }
    }
  }

  const timeout =
    pick('--timeout') ?? (existing.commandTimeoutMs === undefined ? undefined : String(existing.commandTimeoutMs))
  if (timeout !== undefined) {
    const value = Number(timeout)
    if (!Number.isInteger(value) || value <= 0) throw new Error(`--timeout 需要正整数毫秒: ${timeout}`)
    entry.commandTimeoutMs = value
  }
  return entry
}

/** Apply global flags that change file-level settings. */
function applyGlobals(raw, flags) {
  const encoding = typeof flags['--encoding'] === 'string' ? flags['--encoding'] : undefined
  if (encoding !== undefined) {
    if (!['auto', 'utf8', 'gbk'].includes(encoding)) throw new Error('--encoding 只能是 auto / utf8 / gbk')
    raw.remoteEncoding = encoding
  }
}

/** Connect once and report whether the host answers. */
async function probeHost(config, entry, command) {
  const askpass = createAskpass(() => config.askpassPath)
  const detector = createOsDetector()
  try {
    const connection = await connectionFor(entry, askpass)
    const host = await resolveHostOs(config, entry, connection, detector)
    const sessions = createSessionManager({ getConfig: () => ({ config }) })
    try {
      const result = await sessions.run(host, connection, command, { timeoutMs: entry.commandTimeoutMs })
      return { host, result }
    } finally {
      sessions.closeAll()
    }
  } finally {
    askpass.cleanup()
  }
}

/** Entry point. */
export async function runCli(argv = process.argv.slice(2)) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP)
    return 0
  }
  const command = argv[0]
  const { flags, positional, extra } = parseArgs(argv.slice(1))

  if (command === 'gui') {
    const script = join(PROGRAM_DIR, 'src', 'gui', 'app.py')
    // `--detach` releases the console instead of holding it for the window's
    // lifetime, which is what a double-clicked launcher needs: the shortcut
    // returns at once and no terminal stays open behind the window.
    const detach = flags['--detach'] === 'true'
    const passthrough = []
    if (typeof flags['--config'] === 'string') passthrough.push('--config', flags['--config'])
    // Forward extra switches (e.g. --selftest) so the window can be smoke-tested
    // from a script without entering the event loop.
    for (const [key, value] of Object.entries(flags)) {
      if (key === '--config' || key === '--help' || key === '--detach') continue
      passthrough.push(value === 'true' ? key : `${key}=${value}`)
    }
    // Windowed Python first: no console flash when started from Explorer. `py`
    // is the Windows launcher and does not take a windowed flag, so it comes
    // last with plain `python`.
    const candidates =
      process.platform === 'win32'
        ? [
            { command: 'pythonw', args: [script, ...passthrough] },
            { command: 'python', args: [script, ...passthrough] },
            { command: 'py', args: [script, ...passthrough] },
          ]
        : [
            { command: 'python3', args: [script, ...passthrough] },
            { command: 'python', args: [script, ...passthrough] },
          ]
    for (const candidate of candidates) {
      const probe = spawnSync(candidate.command, ['-c', 'import tkinter'], { stdio: 'ignore' })
      if (probe.error !== undefined || probe.status !== 0) continue
      if (detach) {
        // The child outlives this process, so stdio cannot be inherited from a
        // console that is about to disappear.
        const child = spawn(candidate.command, candidate.args, {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        })
        child.unref()
        // A launch failure surfaces only as a spawn error; the probe above has
        // already established that the interpreter runs, so report and continue.
        if (child.pid === undefined) {
          process.stderr.write(`无法启动 ${candidate.command}。\n`)
          return 1
        }
        return 0
      }
      const launched = spawnSync(candidate.command, candidate.args, { stdio: 'inherit' })
      if (launched.error !== undefined) continue
      return launched.status ?? 0
    }
    process.stderr.write('找不到带 tkinter 的 Python；请安装 Python 3.8+ 后重试，或直接运行 src/gui/app.py。\n')
    return 1
  }
  if (command === 'mcp') {
    const { runMcpServer } = await import('../mcp/server.js')
    await runMcpServer(argv.slice(1))
    return 0
  }

  const resolved = configPathOf(flags)
  if (command === 'path') {
    process.stdout.write(`${resolved.path}\n`)
    return 0
  }
  if (command === 'serve') return runServe(positional[0] ?? 'status', flags, resolved)
  if (command === 'client') return runClientRegistration(positional, flags)

  // Everything below edits or reads the config file, so load it once.
  let raw
  let existed
  try {
    ;({ raw, existed } = readRaw(resolved.path))
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    return 1
  }
  const save = () => {
    const { config, warnings } = validate(raw)
    writeRaw(resolved.path, raw)
    process.stdout.write(`已写入 ${resolved.path}\n`)
    for (const warning of warnings) process.stderr.write(`warning: ${warning}\n`)
    return config
  }

  switch (command) {
    case 'list': {
      const { config, warnings } = validate(raw)
      if (config.hosts.length === 0) process.stdout.write(`没有配置主机（${resolved.path}）\n`)
      else {
        process.stdout.write(`${config.hosts.length} 台主机（${resolved.path}）\n`)
        for (const host of config.hosts) {
          const { destination, secret } = describeHost(host)
          const note = host.description === '' ? '' : `  — ${host.description}`
          process.stdout.write(`  ${host.name}  ${destination}  [${host.os}/${host.auth}/${secret}]${note}\n`)
        }
      }
      for (const warning of warnings) process.stderr.write(`warning: ${warning}\n`)
      if (existed === false) process.stderr.write(`提示：${resolved.path} 还不存在，add 会自动创建\n`)
      return 0
    }
    case 'show': {
      const name = positional[0]
      if (name === undefined) throw new Error('show 需要主机别名')
      const index = findHostIndex(raw, name)
      if (index < 0) throw new Error(`没有这台主机: ${name}`)
      process.stdout.write(`${JSON.stringify({ ...raw.hosts[index], password: raw.hosts[index].password === undefined ? undefined : '***' }, null, 2)}\n`)
      return 0
    }
    case 'add': {
      const name = typeof flags['--name'] === 'string' ? flags['--name'] : undefined
      if (name !== undefined && findHostIndex(raw, name) >= 0) throw new Error(`已存在同名主机: ${name}`)
      const entry = await collectHost({ ...flags, extraList: extra })
      upsertHost(raw, entry)
      applyGlobals(raw, flags)
      save()
      process.stdout.write(`已添加 ${entry.name}\n`)
      return 0
    }
    case 'edit': {
      const name = positional[0]
      if (name === undefined) throw new Error('edit 需要主机别名')
      const index = findHostIndex(raw, name)
      if (index < 0) throw new Error(`没有这台主机: ${name}`)
      const entry = await collectHost({ ...flags, extraList: extra }, raw.hosts[index])
      // Replacing (not merging) is what lets an edit drop a field, and renaming
      // must move the entry rather than leave a copy behind.
      if (entry.name !== name) removeHost(raw, name)
      if (!replaceHost(raw, entry.name, entry)) upsertHost(raw, entry)
      applyGlobals(raw, flags)
      save()
      process.stdout.write(`已更新 ${entry.name}\n`)
      return 0
    }
    case 'remove': {
      const name = positional[0]
      if (name === undefined) throw new Error('remove 需要主机别名')
      if (findHostIndex(raw, name) < 0) throw new Error(`没有这台主机: ${name}`)
      // Ask before touching the file: cancelling must leave it unchanged.
      if (flags['--yes'] !== 'true' && process.stdin.isTTY === true) {
        const confirmed = await askConfirm(`确定删除 ${name}？`, false)
        if (!confirmed) {
          process.stdout.write('已取消\n')
          return 1
        }
      }
      removeHost(raw, name)
      save()
      process.stdout.write(`已删除 ${name}\n`)
      return 0
    }
    case 'test': {
      const name = positional[0]
      if (name === undefined) throw new Error('test 需要主机别名')
      const { config } = validate(raw)
      const host = requireHost(config, name)
      const probe = host.os === 'windows' ? 'ver' : 'uname -a'
      const started = Date.now()
      try {
        const { result } = await probeHost(config, host, probe)
        const text = `${result.stdout}${result.stderr}`.trim()
        process.stdout.write(`连接成功（${Date.now() - started}ms，exit=${result.exitCode}）\n`)
        if (text !== '') process.stdout.write(`${text}\n`)
        return result.exitCode === 0 ? 0 : 1
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        process.stderr.write(`连接失败：${message}\n`)
        // Turn a recognised failure into an actionable line, so the terminal
        // shows the remedy next to ssh's own wording.
        const hint = diagnoseConnectionFailure(message)
        if (hint !== '') process.stderr.write(`提示：${hint}\n`)
        return 1
      }
    }
    case 'exec': {
      const name = positional[0]
      const commandLine = positional.slice(1).join(' ')
      if (name === undefined || commandLine === '') throw new Error('exec 用法: dsh-ssh exec <host> -- <command>')
      const { config } = validate(raw)
      const host = requireHost(config, name)
      try {
        const { result } = await probeHost(config, host, commandLine)
        if (result.stdout !== '') process.stdout.write(result.stdout)
        if (result.stderr !== '') process.stderr.write(result.stderr)
        return result.exitCode
      } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
        return 1
      }
    }
    default:
      process.stderr.write(`未知命令: ${command}\n\n${HELP}`)
      return 2
  }
}

/**
 * `serve` — manage the background MCP HTTP service.
 *
 * The token is never written to disk: `--token` is moved into the environment
 * variable the server reads, and only that variable's name is recorded.
 */
async function runServe(action, flags, resolved) {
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
const CLIENT_TARGETS = {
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
async function runClientRegistration(positional, flags) {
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
