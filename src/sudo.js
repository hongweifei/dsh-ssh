/**
 * Privilege escalation for `ssh_exec`.
 *
 * Only Linux hosts need it. OpenSSH gives the remote command a shell with the
 * login user's privileges, so `sudo` is the only way up; Windows hosts in this
 * project already log in as an elevated administrator, and hopping from a
 * non-elevated to an elevated process there requires an interactive UAC prompt,
 * which cannot be answered from a headless SSH session. Requesting elevation on
 * Windows is therefore an error rather than a silent no-op.
 *
 * The password never enters the command line. It reaches sudo through stdin,
 * which keeps it out of `ps`, shell history and the recorded command text, and
 * every result is passed through {@link redact} so a program that echoes it by
 * accident cannot leak it into the transcript.
 */
import { readFileSync } from 'node:fs'

/** Markers used to tell sudo's own complaints apart from the command's. */
export const SUDO_PROMPT = ''

/**
 * Resolve the password used for sudo.
 *
 * A dedicated `sudoPasswordEnv` / `sudoPasswordFile` wins, because it lets the
 * operator keep the login and sudo secrets separate; otherwise the host's own
 * login password is reused, which is the common single-password setup.
 *
 * @returns `{ password, source }`; `source` names where it came from, for
 * diagnostics that never include the secret itself.
 */
export function resolveSudoPassword(configured) {
  if (typeof configured.sudoPasswordEnv === 'string' && configured.sudoPasswordEnv !== '') {
    const value = process.env[configured.sudoPasswordEnv]
    if (value !== undefined && value !== '') return { password: value, source: `env:${configured.sudoPasswordEnv}` }
    return { password: '', source: `env:${configured.sudoPasswordEnv} (unset)` }
  }
  if (typeof configured.sudoPasswordFile === 'string' && configured.sudoPasswordFile !== '') {
    try {
      const value = readFileSync(configured.sudoPasswordFile, 'utf8').replace(/\r?\n$/, '')
      if (value !== '') return { password: value, source: `file:${configured.sudoPasswordFile}` }
      return { password: '', source: `file:${configured.sudoPasswordFile} (empty)` }
    } catch {
      return { password: '', source: `file:${configured.sudoPasswordFile} (unreadable)` }
    }
  }
  if (typeof configured.password === 'string' && configured.password !== '') {
    return { password: configured.password, source: 'login password' }
  }
  return { password: '', source: 'none configured' }
}

/**
 * Quote a value for POSIX `sh`, so the wrapped command is passed as one argument
 * and the remote shell cannot reinterpret it.
 */
export function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/** Name of the per-call environment variable that carries the secret. */
export const SUDO_SECRET_VAR = 'DSH_SUDO_SECRET'

/**
 * Wrap a command so it runs as root.
 *
 * `sudo -S` reads a password from stdin and `-p ''` suppresses the prompt, so a
 * failed elevation prints a diagnostic instead of waiting for input.
 *
 * The secret travels in `stdin`, never in `command`. Three channels were
 * considered and two rejected:
 *
 * - A heredoc body works but embeds the secret in the command string, so it
 *   lands in the sidebar, the tool transcript and any call log.
 * - A separate line on a persistent session's input races the login shell,
 *   which reads its next command from the same stream.
 *
 * `stdin` is therefore the ssh client's stdin, which OpenSSH forwards to the
 * remote command. That only works on a one-shot connection, so callers must run
 * an elevated command fresh rather than through the persistent shell.
 *
 * @returns `{ command, stdin }`; `stdin` is `null` when sudo needs no password.
 */
export function elevateCommand(command, password) {
  const script = String(command).replace(/\r\n/g, '\n')
  // `sh -c` receives the script as one quoted argument, so `exit` and `cd` inside
  // it affect only that child shell, never the host's login shell.
  const commandLine = `sudo -S -p '' sh -c ${shQuote(script)}`
  if (password === '') {
    // A NOPASSWD rule needs no secret; `/dev/null` ends sudo's read at once.
    return { command: `${commandLine} </dev/null`, stdin: null }
  }
  return { command: commandLine, stdin: `${password}\n` }
}

/**
 * Explain a failed elevated run.
 *
 * The three outcomes below are the ones an operator can act on; anything else is
 * left to the generic diagnosis in `retry.js`.
 */
export function diagnoseSudo(input, result) {
  const text = `${result.stderr}\n${result.stdout}`
  const exit = result.exitCode
  if (exit === 0) return ''
  if (/not in the sudoers file|is not allowed to run sudo|不在 sudoers/i.test(text)) {
    return '该账户不在 sudoers 中：需要在服务端为该用户授权（visudo），或改用有 sudo 权限的账户登录。'
  }
  if (/may not run sudo|sudoers.*NOPASSWD.*not matched/i.test(text)) {
    return '该账户可以 sudo，但不能执行这条命令：检查 sudoers 里的命令白名单（Cmnd_Alias）。'
  }
  if (/incorrect password|Sorry, try again|密码不正确|对不起，请重试/i.test(text)) {
    return `sudo 密码被拒绝（来源：${input.passwordSource}）：核对 sudoPasswordEnv/File 或主机登录密码。`
  }
  if (/no password was provided|未提供密码/i.test(text)) {
    return `sudo 没有收到密码（来源：${input.passwordSource}）：该主机的 sudo 需要密码，` +
      '请配置 password、sudoPasswordEnv 或 sudoPasswordFile。'
  }
  if (/no tty present|no askpass program specified/i.test(text)) {
    return 'sudo 需要终端但当前会话没有可交互的 TTY：确认使用的是本工具的 sudo 参数，而不是在命令里直接写 sudo。'
  }
  if (/a password is required|需要密码/i.test(text)) {
    return 'sudo 需要密码但没有提供：为该主机配置 password、sudoPasswordEnv 或 sudoPasswordFile。'
  }
  if (exit === 1 && text.trim() === '') {
    return 'sudo 失败但没有输出：通常是密码为空或 sudoers 拒绝了该命令。'
  }
  return ''
}

/**
 * Remove the sudo password from captured output.
 *
 * A command that logs its own environment, or a sudo build that echoes part of
 * the input, must not put the secret into the transcript the model reads.
 */
export function redact(text, password) {
  if (typeof text !== 'string' || text === '') return text
  if (typeof password !== 'string' || password.length < 3) return text
  return text.split(password).join('[redacted]')
}
