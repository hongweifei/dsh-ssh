/** `ssh_upload`: local file or directory to a configured host. */
import { statSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { positiveInt, resolveLocal } from '../config/file.js'
import { connectionFor } from '../ssh/connection.js'
import { commonArgs, destinationOf, remotePathArgument, requireHost } from '../ssh/openssh.js'
import { startActivity } from '../panel/live.js'
import { chmodCommand, resolveHostOs } from '../ssh/remote.js'
import { runClient } from '../base/process.js'
import { withConnectionRetry } from '../base/retry.js'
import { runRemoteCommand } from '../ssh/remote-run.js'
import {
  chooseDirectoryTransport,
  countRemoteEntries,
  detectTar,
  makeDirectoryCommand,
  pipeTar,
  quoteRemote,
  tarCreateArgs,
  tarExtractCommand,
} from '../ssh/transfer.js'
import { HOST_SCHEMA, asRecord, requireString, textBlock, transferOutputSchema } from './support/definition.js'
import { resolveTarget } from './support/target.js'

function sshUploadTool(getConfig, askpass, live, detector, sessions, tarDetector) {
  return {
    name: 'ssh_upload',
    description:
      'Copy a local file or directory to a configured remote host. ' +
      'A single file goes over scp and needs its remote parent directory to exist already. ' +
      'A directory is streamed as a tar archive and extracted on the host, which preserves permission bits, ' +
      'empty directories, symlinks and names with spaces or non-ASCII characters; the destination is created ' +
      'when missing, and the tree lands as <remotePath>/<directory name>/. ' +
      'When the host has no tar, scp -r is used instead: it still copies the files but loses empty ' +
      'directories and modes, and the result says which transport ran and what that cost. ' +
      'Prefer this over writing files through ssh_exec: it keeps binary content intact and does not put the ' +
      'file body into the command line.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['host', 'localPath', 'remotePath'],
      properties: {
        host: HOST_SCHEMA,
        localPath: {
          type: 'string',
          description:
            'Local source file or directory, as an absolute path or one with a leading "~". ' +
            'The kind is detected from the filesystem, so the same call works for both.',
        },
        remotePath: {
          type: 'string',
          description:
            'Destination on the remote host; spaces and quotes are safe because the path is passed through ' +
            'as given. For a file this includes the file name, and its parent directory must already exist. ' +
            'For a directory this is the directory that receives the tree: it is created when missing, and the ' +
            'copied folder appears inside it, so remotePath "/srv/app" with local folder "dist" ends up as ' +
            '"/srv/app/dist".',
        },
        chmod: {
          type: 'string',
          description:
            'Octal permission bits such as "644" or "755" applied to the copied file. Files only: a directory ' +
            'tree keeps the modes carried in the archive. On a windows host the mode is skipped and the result ' +
            'says so, because there are no POSIX permission bits to set.',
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
        mode: { type: 'string' },
        modeApplied: { type: 'boolean' },
      }),
      render: (_args, value) => {
        const what = value.kind === 'directory' ? `${value.entries} entries` : `${value.bytes} bytes`
        const how = value.method === 'tar' ? 'tar' : value.method === 'scp-r' ? 'scp -r' : 'scp'
        const mode =
          value.kind === 'directory'
            ? '; modes kept from the archive'
            : value.modeApplied === true
              ? `; mode ${value.mode}`
              : value.mode === ''
                ? ''
                : `; mode ${value.mode} not applied (this host has no permission bits)`
        return textBlock(
          `copied ${value.localPath} → ${value.host}:${value.remotePath} (${what}, via ${how})${mode}` +
            (value.note === '' ? '' : `\nnote: ${value.note}`),
        )
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = asRecord(args, 'ssh_upload', ['host', 'localPath', 'remotePath', 'chmod', 'mode', 'timeoutMs'])
      const localPath = resolveLocal(requireString(input, 'localPath', 'ssh_upload'))
      const remotePath = requireString(input, 'remotePath', 'ssh_upload')
      const chmod = input.chmod === undefined ? '' : requireString(input, 'chmod', 'ssh_upload')
      const requestedMode = input.mode === undefined ? undefined : requireString(input, 'mode', 'ssh_upload')
      if (chmod !== '' && !/^[0-7]{3,4}$/.test(chmod)) {
        throw new Error(`ssh_upload: "chmod" must be octal permission bits such as "644"; got "${chmod}"`)
      }
      if (requestedMode !== undefined && !['auto', 'tar', 'scp'].includes(requestedMode)) {
        throw new Error(`ssh_upload: "mode" must be auto, tar or scp; got "${requestedMode}"`)
      }

      let size
      let isDirectory
      try {
        const info = statSync(localPath)
        isDirectory = info.isDirectory()
        size = isDirectory ? 0 : info.size
      } catch (error) {
        throw new Error(
          `ssh_upload: cannot read local path ${localPath}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }

      // The local path is checked before any connection is opened, so a typo fails
      // without touching the network.
      const { config, configured, connection, host } = await resolveTarget(getConfig, askpass, detector, input, 'ssh_upload')
      const timeoutMs = positiveInt(input.timeoutMs, configured.commandTimeoutMs)

      if (isDirectory) {
        return uploadDirectory({
          config, host, connection, localPath, remotePath, timeoutMs, exec,
          live, sessions, tarDetector, requestedMode,
        })
      }

      const activity = startActivity(live, {
        host: host.name,
        tool: 'ssh_upload',
        detail: `${localPath} -> ${remotePath}`,
      })
      const argv = [
        ...commonArgs(host, connection.interactive, '-P'),
        localPath,
        `${destinationOf(host)}:${remotePathArgument(config, remotePath)}`,
      ]
      // scp can be dropped during banner/key exchange too, and a failed
      // transfer has not written anything, so the same retry policy applies.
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
        throw new Error(`ssh_upload failed (scp exit ${result.exitCode}${attempts}): ${(result.stderr || result.stdout).trim()}`)
      }
      activity.end(result)
      const applied = chmodCommand(host, chmod, remotePath)
      if (applied.supported) {
        const outcome = await runClient(
          config.sshPath,
          [...commonArgs(host, connection.interactive, '-p'), destinationOf(host), applied.command],
          {
            env: connection.env,
            timeoutMs,
            signal: exec?.signal,
            maxOutputBytes: config.maxOutputBytes,
            encoding: config.remoteEncoding,
          },
        )
        if (outcome.exitCode !== 0) {
          throw new Error(`ssh_upload: copied the file but chmod ${chmod} failed: ${(outcome.stderr || outcome.stdout).trim()}`)
        }
      }
      return {
        host: host.name,
        kind: 'file',
        method: 'scp',
        localPath,
        remotePath,
        bytes: size,
        entries: 0,
        note: '',
        mode: chmod,
        modeApplied: applied.supported && chmod !== '',
      }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `ssh_upload ${typeof args?.host === 'string' ? args.host : ''}`.trim(),
      kind: 'other',
      rawInput: args,
    }),
  }

  /**
   * Upload one directory: tar through the persistent shell when the host has it,
   * otherwise `scp -r`.
   */
  async function uploadDirectory({
    config, host, connection, localPath, remotePath, timeoutMs, exec, live, sessions, tarDetector, requestedMode,
  }) {
    const activity = startActivity(live, {
      host: host.name,
      tool: 'ssh_upload',
      detail: `${localPath}/ -> ${remotePath}`,
    })
    // An explicit `tar` request is honoured or refused; only `auto` probes.
    const tarAvailable = requestedMode === 'scp'
      ? false
      : await detectTar({ host, connection, config, sessions, detector: tarDetector })
    const choice = chooseDirectoryTransport(requestedMode, config.dirTransfer, tarAvailable)

    const report = (result) => {
      if (result.exitCode !== 0) {
        activity.fail(new Error(result.stderr || 'transfer failed'))
        throw new Error(`ssh_upload failed (${choice.useTar ? 'tar' : 'scp -r'}): ${(result.stderr || result.stdout).trim()}`)
      }
      activity.end(result)
    }

    if (choice.useTar) {
      // The archive holds the directory itself, and it is extracted into the
      // destination so the tree lands as `<remotePath>/<name>`.
      const parent = dirname(localPath)
      const entry = basename(localPath)
      const prepared = await pipeTar({
        config,
        host,
        connection,
        localArgs: tarCreateArgs(parent, entry),
        remoteCommand: `${makeDirectoryCommand(host, remotePath)} && ${tarExtractCommand(host, remotePath)}`,
        timeoutMs,
        signal: exec?.signal,
        onChunk: (stream, chunk) => activity.chunk(stream, chunk.toString('utf8')),
      })
      report(prepared)
      const entries = await countRemoteEntries({
        config, host, connection, sessions, remotePath, timeoutMs, signal: exec?.signal,
      })
      return {
        host: host.name,
        kind: 'directory',
        method: 'tar',
        localPath,
        remotePath,
        bytes: 0,
        entries,
        note: '',
        mode: '',
        modeApplied: false,
      }
    }

    // Fallback: scp -r. The destination is created first so scp does not decide
    // the layout itself, and the directory itself is copied (not its contents)
    // so the result matches the tar path: `<remotePath>/<name>`.
    const prepared = await runRemoteCommand({
      config, host, connection, sessions, command: makeDirectoryCommand(host, remotePath), timeoutMs, signal: exec?.signal,
    })
    if (prepared.exitCode !== 0) {
      activity.fail(new Error(prepared.stderr || prepared.stdout))
      throw new Error(`ssh_upload: cannot create ${remotePath}: ${(prepared.stderr || prepared.stdout).trim()}`)
    }
    const argv = [
      ...commonArgs(host, connection.interactive, '-P'),
      '-r',
      localPath,
      `${destinationOf(host)}:${remotePathArgument(config, remotePath)}/`,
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
      entries: await countRemoteEntries({
        config, host, connection, sessions, remotePath, timeoutMs, signal: exec?.signal,
      }),
      note: choice.reason,
      mode: '',
      modeApplied: false,
    }
  }
}

export { transferOutputSchema, sshUploadTool }
