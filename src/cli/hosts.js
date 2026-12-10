/**
 * Host editing shared by the config commands: how a config path is chosen, how a
 * host entry is collected from flags or prompts, and how a connection is probed.
 */
import { join } from 'node:path'
import { createAskpass, connectionFor } from '../ssh/connection.js'
import { createOsDetector } from '../ssh/detect.js'
import { createSessionManager } from '../ssh/session.js'
import { resolveHostOs } from '../ssh/remote.js'
import { resolveConfigPath } from '../mcp/config.js'
import { askHidden, askLine } from './prompt.js'

export function configPathOf(flags) {
  const args = []
  if (typeof flags['--config'] === 'string') args.push('--config', flags['--config'])
  return resolveConfigPath(args)
}

/** Print one host as an aligned two-column block. */

export function printHost(name, entry) {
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
export async function collectHost(flags, existing = {}) {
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

export function applyGlobals(raw, flags) {
  const encoding = typeof flags['--encoding'] === 'string' ? flags['--encoding'] : undefined
  if (encoding !== undefined) {
    if (!['auto', 'utf8', 'gbk'].includes(encoding)) throw new Error('--encoding 只能是 auto / utf8 / gbk')
    raw.remoteEncoding = encoding
  }
}

/** Connect once and report whether the host answers. */

export async function probeHost(config, entry, command) {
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
