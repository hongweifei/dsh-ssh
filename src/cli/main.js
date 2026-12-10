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

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { requireHost } from '../ssh/openssh.js'
import { diagnoseConnectionFailure } from '../base/retry.js'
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
import { askConfirm } from './prompt.js'
import { parseArgs } from './args.js'
import { HELP } from './help.js'
import {
  collectHost,
  applyGlobals,
  configPathOf,
  probeHost,
} from './hosts.js'
import { runServe, runClientRegistration } from './serve.js'
import { openGui } from './gui.js'

const PROGRAM_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Flags that take a value. */
export async function runCli(argv = process.argv.slice(2)) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP)
    return 0
  }
  const command = argv[0]
  const { flags, positional, extra } = parseArgs(argv.slice(1))

  if (command === 'gui') return openGui(flags)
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
