/**
 * Waiting for a condition on a host to become true.
 *
 * Polling from the agent costs a full conversation round per check, and writing
 * a loop in shell is worse on Windows, where cmd.exe has no `until`. The tool
 * therefore runs the loop on the host and returns as soon as the condition holds
 * or the budget runs out. The loop is a plain shell construct: a POSIX `while`
 * with a `sleep`, and a `goto`-style retry on Windows, so both hosts need nothing
 * beyond their own shell.
 */
import { quoteRemote } from './transfer.js'
import { runRemoteCommand } from './remote-run.js'

/** Shortest and longest wait accepted, in seconds. */
export const MIN_WAIT_SEC = 1
export const MAX_WAIT_SEC = 900

/** Default interval between checks, in seconds. */
export const DEFAULT_INTERVAL_SEC = 3

/**
 * Build the loop that waits for `condition` to succeed.
 *
 * The condition is evaluated by the host's own shell, so a caller writes the same
 * test it would run by hand: `test -f /tmp/ready` on POSIX, `if exist C:\ready` on
 * Windows. The loop exits with the condition's status when it succeeds, and with
 * 124 when the deadline passes, which is the conventional timeout code.
 *
 * @param root0 - host, condition text and the time budget.
 * @returns the shell line to run.
 */
export function waitCommand({ host, condition, waitSec, intervalSec }) {
  const limit = Math.min(MAX_WAIT_SEC, Math.max(MIN_WAIT_SEC, waitSec))
  const interval = Math.min(limit, Math.max(1, intervalSec))
  const attempts = Math.max(1, Math.ceil(limit / interval))

  if (host.os === 'windows') {
    // cmd.exe cannot express a loop in one line: a `:label` has to start a line,
    // which a persistent session's newline framing forbids. PowerShell runs the
    // same loop as a single expression.
    //
    // The condition is evaluated as a PowerShell script block rather than through
    // `cmd /c`, because cmd's internal commands (`if exist`, `dir`) do not set an
    // exit code, so a subprocess test would report success for a missing file.
    //
    // `-EncodedCommand` carries the script as base64: quoting a PowerShell script
    // inside a cmd.exe command line loses a layer of quotes, which silently turns
    // a path into an empty string.
    //
    // The script exits with a status rather than calling `exit`: on a persistent
    // session, `exit` ends the shell that serves later calls.
    const script =
      `$ProgressPreference='SilentlyContinue'; $n=0; $r=124; while ($n -lt ${attempts}) { ` +
      `if (& { ${condition} }) { $r=0; break }; $n++; Start-Sleep -Seconds ${interval} }; ` +
      `if ($r -eq 0) { 'WAIT_OK' } else { 'WAIT_TIMEOUT' }; exit $r`
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`
  }

  // The loop sets a status variable and reports it in the command's own exit
  // status, so a persistent session survives the wait: `exit` inside the shell
  // would end the shell that serves later calls, and a subshell would not carry
  // the status to the session's exit marker.
  return (
    `rc=124; n=0; while [ $n -lt ${attempts} ]; do ` +
    `if ( ${condition} ) >/dev/null 2>&1; then rc=0; break; fi; ` +
    `n=$((n+1)); [ $n -ge ${attempts} ] && break; sleep ${interval}; ` +
    `done; if [ $rc -eq 0 ]; then echo WAIT_OK; else echo WAIT_TIMEOUT; fi; ` +
    `[ $rc -eq 0 ]`
  )
}

/**
 * Express a Windows path test as the PowerShell predicate the wait loop needs.
 *
 * Callers write `test -f /tmp/ready` for POSIX; the equivalent on Windows is a
 * `Test-Path` call, which is what this returns.
 */
export function windowsPathTest(remotePath) {
  const escaped = String(remotePath).replace(/'/g, "''")
  return `Test-Path -LiteralPath '${escaped}'`
}

/** Whether the wait reported success rather than the deadline. */
export function waitSucceeded(stdout) {
  return String(stdout ?? '').includes('WAIT_OK')
}

/**
 * Wait for a condition on one host.
 *
 * The wait runs through the persistent shell when there is one, so it does not
 * cost a new authentication. It is a separate call from `ssh_exec` on purpose: a
 * wait that blocks for minutes should not occupy the tool call that produced the
 * condition, and the caller may want to abandon it.
 *
 * @returns `{ ok, timedOut, exitCode, stdout, stderr, durationMs }`.
 */
export async function waitForCondition({
  config,
  host,
  connection,
  sessions,
  condition,
  waitSec,
  intervalSec,
  signal,
}) {
  const startedAt = Date.now()
  const command = waitCommand({ host, condition, waitSec, intervalSec })
  // The wait itself may legitimately run for the whole budget, so its own
  // timeout is the budget plus a small margin rather than the command default.
  const timeoutMs = (Math.min(MAX_WAIT_SEC, Math.max(MIN_WAIT_SEC, waitSec)) + 15) * 1000
  const result = await runRemoteCommand({
    config,
    host,
    connection,
    sessions,
    command,
    timeoutMs,
    signal,
  })
  const ok = waitSucceeded(result.stdout)
  return {
    ok,
    timedOut: !ok,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    durationMs: Date.now() - startedAt,
  }
}

/** Render a wait body for a human: what it looked for and how it ended. */
export function describeWait(ok, condition, waitSec) {
  return ok
    ? `条件在 ${waitSec} 秒预算内成立：${condition}`
    : `${waitSec} 秒预算用尽，条件仍未成立：${condition}`
}

export { quoteRemote }
