/** `ssh_exec`: one command on one configured host, bounded and cancellable. */
import { positiveInt } from '../config.js'
import { connectionFor } from '../connection.js'
import { createLiveDecoder } from '../encoding.js'
import { commonArgs, destinationOf, requireHost } from '../openssh.js'
import { startActivity } from '../live.js'
import { resolveHostOs } from '../remote.js'
import { runClient } from '../process.js'
import { diagnoseConnectionFailure, withConnectionRetry } from '../retry.js'
import { diagnoseSudo, elevateCommand, redact, resolveSudoPassword } from '../sudo.js'
import { HOST_SCHEMA, asRecord, requireString, textBlock, textOf } from './shared.js'

/** Human-readable note for a stream heading: `truncated, gbk`, `gbk`, or ''. */
function streamLabel(truncated, encoding) {
  const parts = []
  if (truncated === true) parts.push('truncated')
  if (encoding === 'gbk') parts.push('gbk')
  return parts.join(', ')
}

function renderExec(value) {
  const retryNote = value.attempts > 1 ? ` (retried ${value.attempts - 1}x)` : ''
  const lines = [
    `ssh ${value.host} exit=${value.exitCode} via=${value.via}${value.signal === '' ? '' : ` signal=${value.signal}`}` +
      `${value.timedOut ? ' TIMED OUT' : ''} in ${value.durationMs}ms${retryNote}` +
      `${value.sessionReset ? ' (session reset)' : ''}` +
      `${value.elevated ? ' [root]' : ''}`,
  ]
  // Falling back to a one-shot connection is visible: otherwise a host that
  // silently lost its persistent shell looks like it is working as usual.
  if (value.sessionError !== '') {
    lines.push(`--- note ---`)
    lines.push(`常驻会话不可用，已退回一次性连接：${value.sessionError}`)
  }
  if (value.diagnosis !== '') {
    lines.push(`--- diagnosis ---`)
    lines.push(value.diagnosis)
  }  if (value.stdout !== '') {
    const label = streamLabel(value.truncatedStdout, value.stdoutEncoding)
    lines.push(`--- stdout${label === '' ? '' : ` (${label})`} ---`)
    lines.push(value.stdout.replace(/\n$/, ''))
  }
  if (value.stderr !== '') {
    const label = streamLabel(value.truncatedStderr, value.stderrEncoding)
    lines.push(`--- stderr${label === '' ? '' : ` (${label})`} ---`)
    lines.push(value.stderr.replace(/\n$/, ''))
  }
  if (value.stdout === '' && value.stderr === '') lines.push('(no output)')
  return lines.join('\n')
}

function sshExecTool(getConfig, askpass, live, detector, sessions) {
  return {
    name: 'ssh_exec',
    description:
      'Run one shell command on a configured remote host over SSH and return its exit code, stdout and stderr. ' +
      "The command runs in that host's login shell with the configured user's privileges, so it can change remote state " +
      '(files, services, packages); nothing is sandboxed remotely. Each stream is capped by the configured maxOutputBytes. ' +
      'By default each host keeps one authenticated shell alive, so consecutive calls skip re-authentication and keep ' +
      'the working directory and environment (via=session); pass "fresh": true for an isolated one-shot connection. ' +
      'Output bytes are decoded as UTF-8, falling back to GBK, so a Chinese Windows cmd.exe host reads correctly ' +
      'without running chcp. Success is exitCode 0: OpenSSH may still print informational warnings on stderr. ' +
      'Check the host\'s "os" in ssh_hosts first: a linux or macos host runs a POSIX shell, ' +
      'a windows host runs cmd.exe (use Windows commands and %VARIABLE% syntax there). ' +
      'Use ssh_hosts to list the allowed aliases.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['host', 'command'],
      properties: {
        host: HOST_SCHEMA,
        command: {
          type: 'string',
          description:
            'Command line handed to the remote login shell; pipes, redirection, quoting and && work as in a shell. ' +
            'In a Windows session it must be one line (join steps with "&"); multi-line commands need "fresh": true.',
        },
        timeoutMs: {
          type: 'integer',
          description:
            'Kill the call after this many milliseconds (defaults to the host or configured command timeout). ' +
            'In a persistent session a timeout also resets the shell: the next call reconnects and loses cd/env state.',
        },
        fresh: {
          type: 'boolean',
          description:
            'Open a one-shot ssh connection for this call instead of using the persistent shell. ' +
            'Use it for multi-line scripts or for commands that read stdin (more, pause, set /p).',
        },
        sudo: {
          type: 'boolean',
          description:
            'Run the command as root through sudo. Linux and macOS only: the stored password (or sudoPasswordEnv/' +
            'sudoPasswordFile) is fed to sudo over stdin, so it never appears in the command text. ' +
            'Requesting it on a Windows host is an error, because raising privileges there needs an interactive ' +
            'UAC prompt. Use it for package installs, service management, or writes outside the login user\'s files.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: [
          'host',
          'via',
          'exitCode',
          'signal',
          'stdout',
          'stderr',
          'stdoutEncoding',
          'stderrEncoding',
          'truncatedStdout',
          'truncatedStderr',
          'durationMs',
          'timedOut',
          'sessionReset',
          'attempts',
          'sessionError',
          'diagnosis',
          'elevated',
        ],
        properties: {
          host: { type: 'string' },
          via: { type: 'string', enum: ['session', 'one-shot'] },
          exitCode: { type: 'integer' },
          signal: { type: 'string' },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
          stdoutEncoding: { type: 'string', enum: ['utf-8', 'gbk'] },
          stderrEncoding: { type: 'string', enum: ['utf-8', 'gbk'] },
          truncatedStdout: { type: 'boolean' },
          truncatedStderr: { type: 'boolean' },
          durationMs: { type: 'integer' },
          timedOut: { type: 'boolean' },
          sessionReset: { type: 'boolean' },
          attempts: { type: 'integer' },
          sessionError: { type: 'string' },
          diagnosis: { type: 'string' },
          elevated: { type: 'boolean' },
        },
      },
      render: (_args, value) => textBlock(renderExec(value)),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { config } = getConfig()
      const input = asRecord(args, 'ssh_exec')
      const configured = requireHost(config, requireString(input, 'host', 'ssh_exec'))
      const rawCommand = requireString(input, 'command', 'ssh_exec')
      const timeoutMs = positiveInt(input.timeoutMs, configured.commandTimeoutMs)
      const connection = await connectionFor(configured, askpass)
      const host = await resolveHostOs(config, configured, connection, detector)
      // Elevation is a Linux/macOS concept here: Windows hosts already log in as
      // an elevated administrator, and UAC cannot be answered without a desktop.
      const wantsSudo = input.sudo === true
      if (wantsSudo && host.os === 'windows') {
        throw new Error(
          'ssh_exec: "sudo" is not available on a Windows host. The configured account already runs with the ' +
            'privileges of its login, and raising them further needs an interactive UAC prompt.',
        )
      }
      const sudoPassword = wantsSudo ? resolveSudoPassword(configured) : { password: '', source: '' }
      const elevation = wantsSudo ? elevateCommand(rawCommand, sudoPassword.password) : undefined
      const command = elevation === undefined ? rawCommand : elevation.command
      const activity = startActivity(live, {
        host: host.name,
        tool: 'ssh_exec',
        detail: wantsSudo ? `[sudo] ${rawCommand}` : rawCommand,
      })
      // Live chunks are decoded incrementally with the same rules as the final
      // result, so the sidebar never shows a permanent replacement-character burst.
      const decoders = {
        stdout: createLiveDecoder(config.remoteEncoding),
        stderr: createLiveDecoder(config.remoteEncoding),
      }
      const onChunk = (stream, chunk) => {
        const text = decoders[stream].push(chunk)
        if (text !== '') activity.chunk(stream, text)
      }
      const flushLive = () => {
        for (const stream of ['stdout', 'stderr']) {
          const text = decoders[stream].flush()
          if (text !== '') activity.chunk(stream, text)
        }
      }
      // An elevated command carries its sudo secret on ssh's stdin, which only a
      // one-shot connection provides: a persistent shell reads its next command
      // from that same stream, so the two would consume each other's input.
      const options = { timeoutMs, signal: exec?.signal, onChunk }
      let result
      let via = 'session'
      let sessionError
      if (wantsSudo) {
        via = 'one-shot'
      } else if (input.fresh !== true && config.sessionMode !== 'off') {
        try {
          result = await sessions.run(host, connection, command, options)
        } catch (error) {
          if (error?.unavailable !== true) {
            activity.fail(error)
            throw error
          }
          // The shell could not be opened: fall back to a one-shot connection
          // rather than failing, but keep the reason so the result can say why.
          sessionError = error instanceof Error ? error.message : String(error)
          via = 'one-shot'
        }
      } else {
        via = 'one-shot'
      }
      if (result === undefined) {
        // A connection dropped during key/banner exchange is random per attempt
        // and safe to retry: nothing has run on the remote host yet.
        const argv = [...commonArgs(host, connection.interactive, '-p'), destinationOf(host), command]
        let lastAttempt
        const outcome = await withConnectionRetry(
          async () => {
            lastAttempt = await runClient(config.sshPath, argv, {
              env: connection.env,
              timeoutMs,
              signal: exec?.signal,
              maxOutputBytes: config.maxOutputBytes,
              encoding: config.remoteEncoding,
              onChunk,
              // The sudo secret for an elevated run; a retry re-sends it.
              stdinText: elevation?.stdin ?? null,
            })
            return {
              ok: lastAttempt.exitCode === 0,
              detail: `${lastAttempt.stderr}\n${lastAttempt.stdout}`,
              exitCode: lastAttempt.exitCode,
            }
          },
          { retries: config.connectionRetries, signal: exec?.signal },
        )
        result = { ...lastAttempt, attempts: outcome.attempts }
        if (outcome.attempts > 1) {
          activity.chunk('stderr', `[dsh-ssh] 连接被对端中断，已重试 ${outcome.attempts - 1} 次`)
        }
      }
      flushLive()
      activity.end(result)
      // Strip the sudo secret from anything the command printed, then explain a
      // failed elevation with the reason an operator can act on.
      const safe = {
        ...result,
        stdout: redact(result.stdout, sudoPassword.password),
        stderr: redact(result.stderr, sudoPassword.password),
      }
      const diagnosis = safe.exitCode === 0
        ? ''
        : (wantsSudo ? diagnoseSudo({ passwordSource: sudoPassword.source }, safe) : '') ||
          diagnoseConnectionFailure(`${safe.stderr}\n${safe.stdout}`)
      return {
        host: host.name,
        via,
        sessionReset: safe.sessionReset === true,
        attempts: safe.attempts ?? 1,
        sessionError: sessionError ?? '',
        diagnosis,
        elevated: wantsSudo,
        ...safe,
      }
    },
    presentCall: (args) => ({
      card: 'terminal',
      title: `ssh_exec ${typeof args?.host === 'string' ? args.host : ''}`.trim(),
      description: typeof args?.command === 'string' ? args.command : undefined,
    }),
    presentResult: (args, result) => ({
      card: 'terminal',
      title: `ssh_exec ${typeof args?.host === 'string' ? args.host : ''}`.trim(),
      output: textOf(result),
    }),
  }
}

export { sshExecTool }
