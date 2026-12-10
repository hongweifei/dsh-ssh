/**
 * Background tasks: a command that outlives the call that started it.
 *
 * State lives on the host, not in this process. One task is a directory under the
 * configured task root holding a log, an exit-code file and a pid file, so DSH
 * can restart, the plugin can reload, or a session can be closed without losing
 * the task. Reading a task is one short command; nothing durable is kept here.
 *
 * Two properties are deliberate:
 *
 * - The process is detached from the SSH connection that started it, so closing
 *   that connection does not signal it. POSIX uses `setsid` with stdin from
 *   `/dev/null`; Windows uses `start /b` under cmd.exe.
 * - The exit code is recorded by the wrapper, not inferred, so a task that
 *   finishes between two status checks still reports its real code.
 */
import { quoteRemote } from '../ssh/transfer.js'
import { runOneShot } from '../ssh/remote-run.js'

/** Marker prefix for the single status line; unique enough not to collide. */
const MARK = '__DSH_TASK__'

/** Default task root, relative so it resolves against the login directory. */
const DEFAULT_ROOT = '.dsh-tasks'

/**
 * Root directory for task state, resolved per host.
 *
 * A relative value resolves against the login directory, which keeps the default
 * portable across accounts on the same host.
 */
export function taskRootOf(config) {
  return typeof config.taskRoot === 'string' && config.taskRoot !== '' ? config.taskRoot : DEFAULT_ROOT
}

/** Quote a path for the host's shell. */
function quote(host, value) {
  return quoteRemote(host, value)
}

/** Join a root and a name with the host's separator, keeping an absolute root. */
function joinPath(host, root, name) {
  const separator = host.os === 'windows' ? '\\' : '/'
  return `${root.replace(/[\\/]+$/, '')}${separator}${name}`
}

/**
 * A task id must be usable as a directory name and safe as a shell word.
 *
 * The caller supplies it so the same id means the same task across calls; the
 * accepted shape is narrow enough that no quoting question arises.
 */
export function isValidTaskId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)
}

/** Directory holding one task's files. */
export function taskDir(config, host, id) {
  return joinPath(host, taskRootOf(config), id)
}

/**
 * Command that starts a task and returns as soon as the launch is accepted.
 *
 * The wrapper records the exit code when the command finishes, so a later status
 * call reads the real outcome instead of guessing from a missing process.
 *
 * POSIX notes: `setsid` detaches from the SSH session so closing the connection
 * does not signal the task, `< /dev/null` stops it blocking on a terminal that no
 * longer exists, and `nohup` keeps it alive past a hangup of the parent.
 *
 * Windows notes: `start /b` launches without a new console window, and the
 * generated `.cmd` wrapper writes `%ERRORLEVEL%` itself because `start` does not
 * propagate a code to this shell.
 */
export function startCommand(config, host, id, command) {
  const dir = taskDir(config, host, id)
  const log = joinPath(host, dir, 'log.txt')
  const exitFile = joinPath(host, dir, 'exit.txt')
  const pidFile = joinPath(host, dir, 'pid.txt')

  if (host.os === 'windows') {
    const winScript = joinPath(host, dir, 'run.cmd')
    const body = ['@echo off', command, `> ${quote(host, exitFile)} echo %ERRORLEVEL%`].join('\r\n')
    // The wrapper is written from a base64 stream: a heredoc would break on
    // parentheses and quotes a user command may contain.
    const encoded = Buffer.from(body, 'utf8').toString('base64')
    return (
      `if not exist ${quote(host, dir)} mkdir ${quote(host, dir)} && ` +
      `powershell -NoProfile -Command "[IO.File]::WriteAllText('${winScript.replace(/\\/g, '\\\\')}', ` +
      `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))" && ` +
      `start "" /b cmd /c "${winScript} > ${log} 2>&1"`
    )
  }

  // The body goes into a script rather than a `sh -c` argument, so the recorded
  // pid belongs to the process that runs the command.
  //
  // The user's command is wrapped in a subshell whose status is recorded after
  // it returns. Without that wrapper a command containing `exit 7` would end the
  // script on the spot and the exit code would never be written.
  //
  // The preparation and the launch are separate statements on purpose: `&` binds
  // the entire `&&` chain, so `mkdir && ... && nohup ... & echo $!` would run the
  // pid write inside the same background job and read an unrelated pid.
  const script = joinPath(host, dir, 'run.sh')
  const body = `( ${command} )\necho $? > ${exitFile}\n`
  const encoded = Buffer.from(body, 'utf8').toString('base64')

  return (
    `mkdir -p ${quote(host, dir)} && ` +
    `printf %s ${quote(host, encoded)} | base64 -d > ${quote(host, script)} && ` +
    `chmod +x ${quote(host, script)} && ` +
    `( nohup setsid sh ${quote(host, script)} > ${log} 2>&1 < /dev/null & echo $! > ${quote(host, pidFile)} ) && ` +
    `echo started`
  )
}

/**
 * Command that reports one task's state in a single line.
 *
 * The three outcomes below are distinguished without any process bookkeeping:
 * a recorded exit code means finished, a live pid means running, and neither
 * means the state directory is there but the process vanished — which happens
 * when the host reboots, and which must not be reported as success.
 */
export function statusCommand(config, host, id) {
  const dir = taskDir(config, host, id)
  const exitFile = joinPath(host, dir, 'exit.txt')
  const pidFile = joinPath(host, dir, 'pid.txt')

  if (host.os === 'windows') {
    // A recorded exit file is authoritative; otherwise the wrapper process is
    // still alive only if its own cmd.exe window exists, which `tasklist` cannot
    // attribute reliably, so Windows reports "running" until the exit file lands.
    return (
      `if not exist ${quote(host, dir)} (echo ${MARK} missing) else (` +
      `if exist ${quote(host, exitFile)} (` +
      `set /p CODE=<${quote(host, exitFile)} & call echo ${MARK} exited %%CODE%%) else (echo ${MARK} running))`
    )
  }

  return (
    `if [ ! -d ${quote(host, dir)} ]; then echo '${MARK} missing'; ` +
    `elif [ -f ${quote(host, exitFile)} ]; then echo "${MARK} exited $(cat ${quote(host, exitFile)})"; ` +
    `else pid=$(cat ${quote(host, pidFile)} 2>/dev/null); ` +
    `if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo "${MARK} running $pid"; ` +
    `else echo '${MARK} vanished'; fi; fi`
  )
}

/**
 * Command that prints a task's log tail.
 *
 * The slice is taken on the host, so a status call never transfers more than the
 * requested number of lines.
 */
export function tailCommand(config, host, id, lines) {
  const dir = taskDir(config, host, id)
  const log = joinPath(host, dir, 'log.txt')
  const count = Math.max(1, Math.min(2000, Math.floor(lines)))
  if (host.os === 'windows') {
    return (
      `if exist ${quote(host, log)} (powershell -NoProfile -Command ` +
      `"Get-Content -Tail ${count} -LiteralPath '${log.replace(/\\/g, '\\\\')}'")`
    )
  }
  return `[ -f ${quote(host, log)} ] && tail -n ${count} ${quote(host, log)}`
}

/**
 * Command that stops a running task.
 *
 * A stop is a request: on POSIX the whole process group is signalled so a shell
 * that spawned children does not leave them running. The recorded exit code is
 * then the signal's outcome, which is why the reader trusts only that file.
 */
export function stopCommand(config, host, id) {
  const dir = taskDir(config, host, id)
  const exitFile = joinPath(host, dir, 'exit.txt')
  const pidFile = joinPath(host, dir, 'pid.txt')

  if (host.os === 'windows') {
    // Kill the wrapper by image and leave the exit file to record the outcome.
    return (
      `if exist ${quote(host, dir)} (` +
      `taskkill /f /fi "IMAGENAME eq cmd.exe" /fi "WINDOWTITLE eq ${id}*" >nul 2>&1 & ` +
      `echo 1 > ${quote(host, exitFile)} & echo stopped) else (echo no-task)`
    )
  }

  return (
    `pid=$(cat ${quote(host, pidFile)} 2>/dev/null); ` +
    `if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then ` +
    `kill -TERM -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null; ` +
    `echo 143 > ${quote(host, exitFile)}; echo stopped; ` +
    `else echo no-running-task; fi`
  )
}

/** Command that removes one task's state directory. */
export function removeCommand(config, host, id) {
  const dir = quote(host, taskDir(config, host, id))
  return host.os === 'windows' ? `if exist ${dir} rmdir /s /q ${dir} & echo removed` : `rm -rf ${dir} && echo removed`
}

/** Command that lists the task directories present on the host. */
export function listCommand(config, host) {
  const root = quote(host, taskRootOf(config))
  if (host.os === 'windows') {
    return `if exist ${root} (dir /b /ad ${root}) else (echo no-tasks)`
  }
  return `[ -d ${root} ] && ls -1 ${root} || echo no-tasks`
}

/**
 * Parse the marker line a status command prints.
 *
 * @returns `{ state, exitCode, pid }` with state one of
 * `missing`, `running`, `exited` or `vanished`.
 */
export function parseStatus(stdout) {
  const line = String(stdout ?? '')
    .split(/\r?\n/)
    .find((text) => text.includes(MARK))
  if (line === undefined) return { state: 'missing', exitCode: null, pid: null }
  const rest = line.slice(line.indexOf(MARK) + MARK.length).trim()
  const [word, value] = rest.split(/\s+/)
  if (word === 'exited') {
    const code = Number(value)
    return { state: 'exited', exitCode: Number.isFinite(code) ? code : null, pid: null }
  }
  if (word === 'running') {
    const pid = Number(value)
    return { state: 'running', exitCode: null, pid: Number.isFinite(pid) ? pid : null }
  }
  if (word === 'vanished') return { state: 'vanished', exitCode: null, pid: null }
  return { state: 'missing', exitCode: null, pid: null }
}

/**
 * Start one background task, waiting only for the launch to be accepted.
 *
 * A one-shot connection is used on purpose: the task must not hold the
 * persistent shell open, and it must not inherit that shell's state.
 */
export async function startTask({ config, host, connection, id, command, timeoutMs, signal }) {
  return runOneShot({
    config,
    host,
    connection,
    command: startCommand(config, host, id, command),
    timeoutMs,
    signal,
  })
}

/**
 * Read one task's state; one round trip, no memory of previous reads.
 *
 * This runs over a one-shot connection on purpose. A persistent shell serializes
 * every command it is given, so a status check that shared the user's shell would
 * queue behind whatever long command is already running there — the background
 * task would look like it blocks the conversation. A fresh connection is a few
 * hundred milliseconds and never waits.
 */
export async function readTask({ config, host, connection, id, timeoutMs, signal }) {
  const result = await runOneShot({
    config,
    host,
    connection,
    command: statusCommand(config, host, id),
    timeoutMs,
    signal,
  })
  return { ...parseStatus(result.stdout), raw: result }
}

/** Read a task's log tail over its own connection, for the same reason. */
export async function readTaskLog({ config, host, connection, id, lines, timeoutMs, signal }) {
  return runOneShot({
    config,
    host,
    connection,
    command: tailCommand(config, host, id, lines),
    timeoutMs,
    signal,
  })
}

/** Remove one task's state directory. */
export async function removeTask({ config, host, connection, id, timeoutMs, signal }) {
  return runOneShot({
    config,
    host,
    connection,
    command: removeCommand(config, host, id),
    timeoutMs,
    signal,
  })
}

/** List the task ids present on the host. */
export async function listTasks({ config, host, connection, timeoutMs, signal }) {
  const result = await runOneShot({
    config,
    host,
    connection,
    command: listCommand(config, host),
    timeoutMs,
    signal,
  })
  const text = String(result.stdout ?? '').trim()
  if (text === '' || text === 'no-tasks') return []
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => isValidTaskId(line))
}

/** Stop one running task over its own connection. */
export async function stopTask({ config, host, connection, id, timeoutMs, signal }) {
  return runOneShot({
    config,
    host,
    connection,
    command: stopCommand(config, host, id),
    timeoutMs,
    signal,
  })
}
