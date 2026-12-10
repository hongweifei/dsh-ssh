/** `ssh_download`: remote file or directory to the local machine. */
import { mkdirSync, readdirSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { positiveInt, resolveLocal } from '../config/file.js'
import { connectionFor } from '../ssh/connection.js'
import { commonArgs, destinationOf, remotePathArgument, requireHost } from '../ssh/openssh.js'
import { startActivity } from '../panel/live.js'
import { resolveHostOs } from '../ssh/remote.js'
import { runClient } from '../base/process.js'
import { withConnectionRetry } from '../base/retry.js'
import { runRemoteCommand } from '../ssh/remote-run.js'
import {
  chooseDirectoryTransport,
  detectTar,
  quoteRemote,
  tarStreamCommand,
} from '../ssh/transfer.js'
import { HOST_SCHEMA, asRecord, requireString, textBlock, transferOutputSchema } from './support/definition.js'

/** One command that reports whether a remote path is a directory. */
function kindProbeCommand(host, remotePath) {
  return host.os === 'windows'
    ? `if exist ${quoteRemote(host, remotePath)}\\ (echo DIR) else (echo FILE)`
    : `if [ -d ${quoteRemote(host, remotePath)} ]; then echo DIR; else echo FILE; fi`
}

function sshDownloadTool(getConfig, askpass, live, detector, sessions, tarDetector) {
  return {
    name: 'ssh_download',
    description:
      'Copy a file or directory from a configured remote host to the local machine. ' +
      'A directory is streamed back as a tar archive and extracted locally, which preserves permission bits, ' +
      'empty directories, symlinks and names with spaces or non-ASCII characters; the local destination is ' +
      'created when missing, and the tree lands as <localPath>/<directory name>/. ' +
      'When the host has no tar, scp -r is used instead: the files still arrive but empty directories and ' +
      'modes may be lost, and the result says which transport ran and what that cost. ' +
      'A single file goes over scp and its local parent directories are created automatically. ' +
      'Read the result rather than assuming the path: it reports what was written, including the entry count ' +
      'for a directory and a note when the transport was downgraded.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['host', 'remotePath', 'localPath'],
      properties: {
        host: HOST_SCHEMA,
        remotePath: {
          type: 'string',
          description:
            'Source on the remote host; spaces and quotes are safe because the path is passed through as given. ' +
            'Use absolute paths: a relative one resolves against the login directory of the configured account. ' +
            'Whether it names a file or a directory is detected on the host, so the same call works for both.',
        },
        localPath: {
          type: 'string',
          description:
            'Local destination, as an absolute path or one with a leading "~". For a file this is the file to ' +
            'write and its parent directories are created. For a directory this is the local directory that ' +
            'receives the tree: it is created when missing, and the copied folder appears inside it, so localPath ' +
            '"D:/work" with remote folder "logs" lands as "D:/work/logs".',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'tar', 'scp'],
          description:
            'Transport for a directory. auto (the default) uses tar when the host has it and scp -r otherwise; ' +
            'tar preserves modes, empty directories and symlinks but needs tar on the host; scp forces scp -r ' +
            'even when tar exists, for a host where tar is installed but behaves unexpectedly. ' +
            'Ignored for a single file, which always goes over scp.',
        },
        timeoutMs: {
          type: 'integer',
          description:
            'Give up after this many milliseconds; defaults to the host or global command timeout. ' +
            'Raise it for a large tree or a slow link, since the default is sized for one command, not a transfer.',
        },
      },
    },
    output: {
      schema: transferOutputSchema({
        kind: { type: 'string', enum: ['file', 'directory'] },
        method: { type: 'string', enum: ['scp', 'tar', 'scp-r'] },
        entries: { type: 'integer' },
        note: { type: 'string' },
      }),
      render: (_args, value) => {
        const what = value.kind === 'directory' ? `${value.entries} entries` : `${value.bytes} bytes`
        const how = value.method === 'tar' ? 'tar' : value.method === 'scp-r' ? 'scp -r' : 'scp'
        return textBlock(
          `copied ${value.host}:${value.remotePath} → ${value.localPath} (${what}, via ${how})` +
            (value.note === '' ? '' : `\nnote: ${value.note}`),
        )
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { config } = getConfig()
      const input = asRecord(args, 'ssh_download', ['host', 'remotePath', 'localPath', 'mode', 'timeoutMs'])
      const configured = requireHost(config, requireString(input, 'host', 'ssh_download'))
      const remotePath = requireString(input, 'remotePath', 'ssh_download')
      const localPath = resolveLocal(requireString(input, 'localPath', 'ssh_download'))
      const requestedMode = input.mode === undefined ? undefined : requireString(input, 'mode', 'ssh_download')
      const timeoutMs = positiveInt(input.timeoutMs, configured.commandTimeoutMs)
      if (requestedMode !== undefined && !['auto', 'tar', 'scp'].includes(requestedMode)) {
        throw new Error(`ssh_download: "mode" must be auto, tar or scp; got "${requestedMode}"`)
      }
      const connection = await connectionFor(configured, askpass)
      const host = await resolveHostOs(config, configured, connection, detector)

      const isDirectory = await probeIsDirectory({
        config, host, connection, sessions, remotePath, timeoutMs, signal: exec?.signal,
      })
      if (isDirectory) {
        return downloadDirectory({
          config, host, connection, remotePath, localPath, timeoutMs, exec, live, sessions, tarDetector, requestedMode,
        })
      }

      const activity = startActivity(live, {
        host: host.name,
        tool: 'ssh_download',
        detail: `${remotePath} -> ${localPath}`,
      })
      mkdirSync(dirname(localPath), { recursive: true })
      const argv = [
        ...commonArgs(host, connection.interactive, '-P'),
        `${destinationOf(host)}:${remotePathArgument(config, remotePath)}`,
        localPath,
      ]
      let scpResult
      const attemptOutcome = await withConnectionRetry(
        async () => {
          scpResult = await runClient(config.scpPath, argv, {
            env: connection.env,
            timeoutMs,
            signal: exec?.signal,
            maxOutputBytes: config.maxOutputBytes,
            encoding: config.remoteEncoding,
            onChunk: (stream, chunk) => activity.chunk(stream, chunk.toString('utf8')),
          })
          return {
            ok: scpResult.exitCode === 0,
            detail: `${scpResult.stderr}\n${scpResult.stdout}`,
            exitCode: scpResult.exitCode,
          }
        },
        { retries: config.connectionRetries, signal: exec?.signal },
      )
      const result = scpResult
      if (result.exitCode !== 0) {
        activity.fail(new Error(`scp exit ${result.exitCode}`))
        const attempts = attemptOutcome.attempts > 1 ? `, ${attemptOutcome.attempts} attempts` : ''
        throw new Error(`ssh_download failed (scp exit ${result.exitCode}${attempts}): ${(result.stderr || result.stdout).trim()}`)
      }
      activity.end(result)
      let bytes = 0
      try {
        bytes = statSync(localPath).size
      } catch {
        bytes = 0
      }
      return {
        host: host.name,
        kind: 'file',
        method: 'scp',
        localPath,
        remotePath,
        bytes,
        entries: 0,
        note: '',
      }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `ssh_download ${typeof args?.host === 'string' ? args.host : ''}`.trim(),
      kind: 'other',
      rawInput: args,
    }),
  }

  /**
   * Download one directory: tar streamed back and extracted locally when the host
   * has tar, otherwise `scp -r`.
   */
  async function downloadDirectory({
    config, host, connection, remotePath, localPath, timeoutMs, exec, live, sessions, tarDetector, requestedMode,
  }) {
    const activity = startActivity(live, {
      host: host.name,
      tool: 'ssh_download',
      detail: `${remotePath}/ -> ${localPath}`,
    })
    const tarAvailable = requestedMode === 'scp'
      ? false
      : await detectTar({ host, connection, config, sessions, detector: tarDetector })
    const choice = chooseDirectoryTransport(requestedMode, config.dirTransfer, tarAvailable)

    const report = (result) => {
      if (result.exitCode !== 0) {
        activity.fail(new Error(result.stderr || 'transfer failed'))
        throw new Error(`ssh_download failed (${choice.useTar ? 'tar' : 'scp -r'}): ${(result.stderr || result.stdout).trim()}`)
      }
      activity.end(result)
    }

    mkdirSync(localPath, { recursive: true })

    if (choice.useTar) {
      const prepared = await pipeRemoteTar({
        config,
        host,
        connection,
        remotePath,
        localDir: localPath,
        timeoutMs,
        signal: exec?.signal,
        onChunk: (stream, chunk) => activity.chunk(stream, chunk.toString('utf8')),
      })
      report(prepared)
      return {
        host: host.name,
        kind: 'directory',
        method: 'tar',
        localPath,
        remotePath,
        bytes: 0,
        entries: countLocalEntries(localPath),
        note: '',
      }
    }

    // Same layout as the tar path: the directory itself lands under `localPath`,
    // so `localPath/<name>/…` is the result whichever transport ran.
    const argv = [
      ...commonArgs(host, connection.interactive, '-P'),
      '-r',
      `${destinationOf(host)}:${remotePathArgument(config, remotePath)}`,
      `${localPath}/`,
    ]
    const result = await runClient(config.scpPath, argv, {
      env: connection.env,
      timeoutMs,
      signal: exec?.signal,
      maxOutputBytes: config.maxOutputBytes,
      encoding: config.remoteEncoding,
      onChunk: (stream, chunk) => activity.chunk(stream, chunk.toString('utf8')),
    })
    report(result)
    return {
      host: host.name,
      kind: 'directory',
      method: 'scp-r',
      localPath,
      remotePath,
      bytes: 0,
      entries: 0,
      note: choice.reason,
    }
  }
}

/** Ask whether the remote path is a directory. */
async function probeIsDirectory({ config, host, connection, sessions, remotePath, timeoutMs, signal }) {
  try {
    const result = await runRemoteCommand({
      config, host, connection, sessions,
      command: kindProbeCommand(host, remotePath),
      timeoutMs, signal,
    })
    return /DIR/.test(result.stdout)
  } catch {
    // A file download still works if the probe fails; scp reports the real error.
    return false
  }
}

/**
 * Stream a remote tar into a local extraction.
 *
 * The unpacked directory keeps the archive's layout: the stream is created with
 * `-C <parent> <name>` on the host, so extracting it locally recreates `<name>`
 * under `localDir`.
 */
function pipeRemoteTar({ config, host, connection, remotePath, localDir, timeoutMs, signal, onChunk }) {
  return new Promise((resolve, reject) => {
    const cleaned = remotePath.replace(/[\\/]+$/, '')
    const remoteCommand = tarStreamCommand(host, dirnameOf(host, cleaned), baseNameOf(host, cleaned))
    const remote = spawn(
      config.sshPath,
      [...commonArgs(host, connection.interactive, '-p'), destinationOf(host), remoteCommand],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32', env: connection.env },
    )
    const local = spawn(config.tarPath ?? 'tar', ['-xf', '-', '-C', localDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let remoteErr = ''
    let localErr = ''
    let settled = false
    let timer

    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        exitCode: code,
        stderr: [remoteErr, localErr].filter((text) => text !== '').join('\n').trim(),
        stdout: '',
      })
    }

    remote.stdout.on('data', (chunk) => {
      local.stdin.write(chunk)
      onChunk?.('stdout', chunk)
    })
    remote.stdout.on('end', () => {
      try {
        local.stdin.end()
      } catch {
        /* already closed */
      }
    })
    remote.stderr.on('data', (chunk) => {
      remoteErr += chunk.toString('utf8')
      onChunk?.('stderr', chunk)
    })
    local.stderr.on('data', (chunk) => {
      localErr += chunk.toString('utf8')
    })

    timer = setTimeout(() => {
      remote.kill('SIGKILL')
      local.kill('SIGKILL')
      remoteErr += `\ntimed out after ${timeoutMs}ms`
      finish(-1)
    }, timeoutMs)

    if (signal !== undefined) {
      const abort = () => {
        remote.kill('SIGKILL')
        local.kill('SIGKILL')
        finish(-1)
      }
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }

    remote.on('error', (error) => {
      remoteErr += `ssh: ${error.message}`
      finish(-1)
    })
    local.on('error', (error) => {
      localErr += `local tar: ${error.message}`
      finish(-1)
    })
    // The local extraction decides the outcome: a truncated archive makes it
    // exit non-zero, and that is the failure worth reporting.
    local.on('close', (code) => finish(code ?? -1))
  })
}

/** Count what actually landed locally, so the report matches the disk. */
function countLocalEntries(rootDir) {
  let total = 0
  const walk = (dir) => {
    let items
    try {
      items = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      total += 1
      if (item.isDirectory()) walk(join(dir, item.name))
    }
  }
  walk(rootDir)
  return total
}

/** Parent directory of a remote path, for both separators. */
function dirnameOf(host, remotePath) {
  const cleaned = remotePath.replace(/[\\/]+$/, '')
  const at = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  if (at < 0) return host.os === 'windows' ? `${cleaned.slice(0, 2)}\\` : '/'
  if (at === 0) return '/'
  if (host.os === 'windows' && at === 2 && cleaned[1] === ':') return cleaned.slice(0, 3)
  return cleaned.slice(0, at)
}

/** Last segment of a remote path. */
function baseNameOf(host, remotePath) {
  const cleaned = remotePath.replace(/[\\/]+$/, '')
  const at = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  return at < 0 ? cleaned : cleaned.slice(at + 1)
}

export { sshDownloadTool }
