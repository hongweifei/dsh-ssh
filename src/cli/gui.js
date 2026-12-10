/**
 * `dsh-ssh gui`: open the tkinter configuration window.
 *
 * The window itself is a Python program; this module only decides which
 * interpreter can show it and whether the caller keeps its console afterwards.
 */
import { spawn, spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROGRAM_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * Launch the configuration window.
 *
 * `--detach` releases the console instead of holding it for the window's lifetime,
 * which is what a double-clicked launcher needs: the shortcut returns at once and
 * no terminal stays open behind the window.
 *
 * @param flags - parsed command line flags.
 * @returns the exit code the CLI reports.
 */
export function openGui(flags) {
  const script = join(PROGRAM_DIR, 'src', 'gui', 'app.py')
  const detach = flags['--detach'] === 'true'
  const passthrough = []
  if (typeof flags['--config'] === 'string') passthrough.push('--config', flags['--config'])
  // Forward extra switches (e.g. --selftest) so the window can be smoke-tested
  // from a script without entering the event loop.
  for (const [key, value] of Object.entries(flags)) {
    if (key === '--config' || key === '--help' || key === '--detach') continue
    passthrough.push(value === 'true' ? key : `${key}=${value}`)
  }
  // Windowed Python first: no console flash when started from Explorer. `py` is
  // the Windows launcher and does not take a windowed flag, so it comes last with
  // plain `python`.
  const candidates =
    process.platform === 'win32'
      ? [
          { command: 'pythonw', args: [script, ...passthrough] },
          { command: 'python', args: [script, ...passthrough] },
          { command: 'py', args: [script, ...passthrough] },
        ]
      : [
          { command: 'python3', args: [script, ...passthrough] },
          { command: 'python', args: [script, ...passthrough] },
        ]
  for (const candidate of candidates) {
    const probe = spawnSync(candidate.command, ['-c', 'import tkinter'], { stdio: 'ignore' })
    if (probe.error !== undefined || probe.status !== 0) continue
    if (detach) {
      // The child outlives this process, so stdio cannot be inherited from a
      // console that is about to disappear.
      const child = spawn(candidate.command, candidate.args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      })
      child.unref()
      // A launch failure surfaces only as a spawn error; the probe above has
      // already established that the interpreter runs, so report and continue.
      if (child.pid === undefined) {
        process.stderr.write(`无法启动 ${candidate.command}。\n`)
        return 1
      }
      return 0
    }
    const launched = spawnSync(candidate.command, candidate.args, { stdio: 'inherit' })
    if (launched.error !== undefined) continue
    return launched.status ?? 0
  }
  process.stderr.write('找不到带 tkinter 的 Python；请安装 Python 3.8+ 后重试，或直接运行 src/gui/app.py。\n')
  return 1
}
