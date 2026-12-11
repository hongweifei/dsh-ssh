/** `ssh_exec`: one command on one configured host, bounded and cancellable. */
import { positiveInt } from '../config/file.js'
import { connectionFor } from '../ssh/connection.js'
import { createLiveDecoder } from '../base/encoding.js'
import { commonArgs, destinationOf, requireHost } from '../ssh/openssh.js'
import { startActivity } from '../panel/live.js'
import { resolveHostOs } from '../ssh/remote.js'
import { runClient } from '../base/process.js'
import { diagnoseConnectionFailure, withConnectionRetry } from '../base/retry.js'
import { diagnoseSudo, elevateCommand, redact, resolveSudoPassword } from '../ssh/sudo.js'
import { DEFAULT_INTERVAL_SEC, MAX_WAIT_SEC, MIN_WAIT_SEC, waitForCondition } from '../ssh/wait.js'
import { HOST_SCHEMA, asRecord, requireString, textBlock, textOf } from './support/definition.js'
import { resolveTarget } from './support/target.js'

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
  }
  if (value.wait.performed) {
    lines.push(`--- wait ---`)
    lines.push(value.wait.ok
      ? `条件在 ${value.wait.seconds} 秒内成立（${value.wait.durationMs}ms）：${value.wait.condition}`
      : `等待 ${value.wait.seconds} 秒后条件仍未成立：${value.wait.condition}`)
    // A condition that the shell rejects never holds either, so its complaint is
    // the difference between "not yet" and "written wrong".
    if (value.wait.stderr !== '') lines.push(`条件判断报错：${value.wait.stderr.replace(/\n$/, '')}`)
  }
  if (value.stdout !== '') {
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
      'Run one shell command on a configured remote host over SSH. Returns exit code, stdout and stderr. ' +
      'The command runs in the login shell of the configured account, so it can change remote state (files, ' +
      'services, packages); nothing is sandboxed on the remote side. ' +
      'Check the os field from ssh_hosts before writing a command: linux and macos use a POSIX shell, ' +
      'windows uses cmd.exe (use %VARIABLE% rather than $VARIABLE, and join steps with "&"). ' +
      'By default consecutive calls reuse one authenticated shell per host, which keeps cd and exported ' +
      'variables between calls and skips re-authentication. Pass "fresh": true when that shared state is ' +
      'unwanted, or when the command is multi-line or reads stdin (more, pause, set /p). ' +
      'Output is decoded as UTF-8 with a GBK fallback, so a Chinese Windows host reads correctly without ' +
      'chcp. Each stream is capped by maxOutputBytes and a truncated stream is labelled as such. ' +
      'A non-zero exit code is this tool succeeding at reporting a failed command, not a tool error: read ' +
      'exitCode before assuming the command worked. OpenSSH itself may print informational lines on stderr. ' +
      'A connection dropped before the command ran is retried automatically; the result then reports ' +
      'attempts > 1. A recognised failure carries a "diagnosis" line explaining the cause and the remedy.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['host', 'command'],
      properties: {
        host: HOST_SCHEMA,
        command: {
          type: 'string',
          description:
            'Command line handed to the remote login shell. Pipes, redirection, quoting and "&&" behave as in a ' +
            'normal shell. In a persistent Windows session it must be one line, because the session frames calls ' +
            'by newline: join steps with "&", or pass "fresh": true to send a multi-line script. ' +
            'A command that ends the shell itself (exit, logout, exec of another program) or that is stopped ' +
            'by a shell built-in ends the persistent session: the result then names that reason and the next ' +
            'call opens a fresh shell, so prefer "fresh": true for such a command.',
        },
        timeoutMs: {
          type: 'integer',
          description:
            'Kill the call after this many milliseconds; defaults to the host or global command timeout. ' +
            'A global default that is too low for a slow build or install is the usual cause of a timeout, ' +
            'so raise it for those. In a persistent session a timeout also discards the shell, so the next ' +
            'call reconnects and loses its cd and exported variables.',
        },
        fresh: {
          type: 'boolean',
          description:
            'Use a one-shot connection for this call instead of the persistent shell. Use it for multi-line ' +
            'scripts, for commands that read stdin (more, pause, set /p), for an isolated working directory, ' +
            'or when the persistent shell may be in an unknown state after an interrupted command. Costs one ' +
            'authentication round trip, so it is not needed for ordinary single commands.',
        },
        sudo: {
          type: 'boolean',
          description:
            'Run the command as root on a linux or macos host. Use it for package installs, service ' +
            'management, writes outside the login user\'s home, or reading a root-only path. The stored ' +
            'password is fed to sudo over stdin, never on the command line, so it does not appear in the ' +
            'command text, the process list or any transcript. This implies a one-shot connection. On a ' +
            'windows host it fails: that account already runs elevated, and raising it further needs an ' +
            'interactive UAC prompt that a headless session cannot answer.',
        },
        waitFor: {
          type: 'string',
          description:
            'After the command finishes, wait on the host until this condition succeeds, and return once it ' +
            'does or the budget runs out. The loop runs on the host, so a wait that takes minutes costs one ' +
            'call instead of a poll per round. Write the condition in the host\'s own shell: "test -f ' +
            '/tmp/ready" on linux and macos, or a PowerShell predicate such as "Test-Path -LiteralPath ' +
            '\'C:\\ready\'" on windows. Use it after starting a service, for a file an installer writes, or ' +
            'for a port to accept connections.',
        },
        waitSec: {
          type: 'integer',
          description:
            'Budget for waitFor, in seconds (1 to ' + MAX_WAIT_SEC + '; default 60). The call returns as ' +
            'soon as the condition holds, so a generous budget costs nothing when the condition is quick. ' +
            'waitIntervalSec sets how often it checks. A wait that never succeeds reports the condition ' +
            'and the elapsed time instead of failing the call.',
        },
        waitIntervalSec: {
          type: 'integer',
          description:
            'Seconds between condition checks while waiting (default ' + DEFAULT_INTERVAL_SEC + ', minimum ' +
            MIN_WAIT_SEC + '). Raise it for a slow check that itself takes seconds, such as a connection probe.',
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
          'wait',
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
          // The field is always present at the top level; a call that waited
          // reports the outcome and a call that did not reports `performed: false`.
          wait: {
            type: 'object',
            additionalProperties: false,
            required: ['performed', 'condition', 'seconds', 'ok', 'timedOut', 'exitCode', 'durationMs'],
            properties: {
              performed: { type: 'boolean' },
              condition: { type: 'string' },
              seconds: { type: 'integer' },
              ok: { type: 'boolean' },
              timedOut: { type: 'boolean' },
              exitCode: { type: 'integer' },
              durationMs: { type: 'integer' },
              // The probe's own streams, so a malformed condition can be told
              // apart from a condition that simply never held.
              stdout: { type: 'string' },
              stderr: { type: 'string' },
            },
          },
        },
      },
      render: (_args, value) => textBlock(renderExec(value)),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = asRecord(args, 'ssh_exec', ['host', 'command', 'timeoutMs', 'fresh', 'sudo', 'waitFor', 'waitSec', 'waitIntervalSec'])
      const { config, configured, connection, host } = await resolveTarget(getConfig, askpass, detector, input, 'ssh_exec')
      const rawCommand = requireString(input, 'command', 'ssh_exec')
      const timeoutMs = positiveInt(input.timeoutMs, configured.commandTimeoutMs)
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
      // A wait runs after the command, on the same host and through the same
      // shell, so it sees what the command left behind. Its own budget is
      // independent of the command timeout.
      const waitFor = typeof input.waitFor === 'string' && input.waitFor !== '' ? input.waitFor : undefined
      const waitSec = waitFor === undefined ? 0 : positiveInt(input.waitSec, 60)
      const waitIntervalSec = waitFor === undefined ? DEFAULT_INTERVAL_SEC : positiveInt(input.waitIntervalSec, DEFAULT_INTERVAL_SEC)
      const wait = waitFor === undefined
        ? { performed: false, condition: '', seconds: 0, ok: false, timedOut: false, exitCode: 0, durationMs: 0 }
        : {
            performed: true,
            condition: waitFor,
            seconds: Math.min(MAX_WAIT_SEC, Math.max(MIN_WAIT_SEC, waitSec)),
            ...(await waitForCondition({
              config,
              host,
              connection,
              sessions,
              condition: waitFor,
              waitSec,
              intervalSec: waitIntervalSec,
              signal: exec?.signal,
            })),
          }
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
        wait,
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
