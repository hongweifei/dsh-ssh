/** `ssh_upload`: local file to a configured host over scp. */
import { statSync } from 'node:fs'
import { positiveInt, resolveLocal } from '../config.js'
import { connectionFor } from '../connection.js'
import { commonArgs, destinationOf, remotePathArgument, requireHost } from '../openssh.js'
import { startActivity } from '../live.js'
import { chmodCommand, resolveHostOs } from '../remote.js'
import { runClient } from '../process.js'
import { withConnectionRetry } from '../retry.js'
import { HOST_SCHEMA, asRecord, requireString, textBlock, transferOutputSchema } from './shared.js'

function sshUploadTool(getConfig, askpass, live, detector) {
  return {
    name: 'ssh_upload',
    description:
      'Copy one local file to a configured remote host with scp. The remote parent directory must already exist. ' +
      'Returns the number of bytes sent.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['host', 'localPath', 'remotePath'],
      properties: {
        host: HOST_SCHEMA,
        localPath: { type: 'string', description: 'Local source file; a leading "~" expands to the home directory.' },
        remotePath: {
          type: 'string',
          description: 'Destination path on the remote host. Spaces and quotes are safe: the path is passed through as given.',
        },
        mode: {
          type: 'string',
          description: 'Optional octal permission bits (for example "644") applied with chmod after the copy.',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Give up after this many milliseconds (defaults to the host or configured command timeout); raise it for large files.',
        },
      },
    },
    output: {
      schema: transferOutputSchema({ mode: { type: 'string' }, modeApplied: { type: 'boolean' } }),
      render: (_args, value) =>
        textBlock(
          `copied ${value.localPath} → ${value.host}:${value.remotePath} (${value.bytes} bytes)` +
            (value.modeApplied === true
              ? `; mode ${value.mode}`
              : value.mode === ''
                ? '; mode unchanged'
                : `; mode ${value.mode} not applied (this host has no permission bits)`),
        ),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { config } = getConfig()
      const input = asRecord(args, 'ssh_upload')
      const configured = requireHost(config, requireString(input, 'host', 'ssh_upload'))
      const localPath = resolveLocal(requireString(input, 'localPath', 'ssh_upload'))
      const remotePath = requireString(input, 'remotePath', 'ssh_upload')
      const mode = input.mode === undefined ? '' : requireString(input, 'mode', 'ssh_upload')
      const timeoutMs = positiveInt(input.timeoutMs, configured.commandTimeoutMs)
      if (mode !== '' && !/^[0-7]{3,4}$/.test(mode)) {
        throw new Error(`ssh_upload: "mode" must be octal permission bits such as "644"; got "${mode}"`)
      }
      let size
      try {
        const info = statSync(localPath)
        if (!info.isFile()) throw new Error('not a regular file')
        size = info.size
      } catch (error) {
        throw new Error(
          `ssh_upload: cannot read local file ${localPath}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      const connection = await connectionFor(configured, askpass)
      const host = await resolveHostOs(config, configured, connection, detector)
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
      const chmod = chmodCommand(host, mode, remotePath)
      if (chmod.supported) {
        const applied = await runClient(
          config.sshPath,
          [...commonArgs(host, connection.interactive, '-p'), destinationOf(host), chmod.command],
          {
            env: connection.env,
            timeoutMs,
            signal: exec?.signal,
            maxOutputBytes: config.maxOutputBytes,
            encoding: config.remoteEncoding,
          },
        )
        if (applied.exitCode !== 0) {
          throw new Error(`ssh_upload: copied the file but chmod ${mode} failed: ${(applied.stderr || applied.stdout).trim()}`)
        }
      }
      return {
        host: host.name,
        localPath,
        remotePath,
        bytes: size,
        mode,
        modeApplied: chmod.supported && mode !== '',
      }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `ssh_upload ${typeof args?.host === 'string' ? args.host : ''}`.trim(),
      kind: 'other',
      rawInput: args,
    }),
  }
}

export { transferOutputSchema, sshUploadTool }
