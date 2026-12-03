/**
 * Directory transfer.
 *
 * One tool per direction has to move a tree, and the two transports are not
 * equal:
 *
 * - `tar` preserves permission bits, empty directories, symlinks and names with
 *   spaces or non-ASCII characters. Windows 10+ ships bsdtar and every Linux
 *   distribution ships GNU tar, so both ends can usually run it.
 * - `scp -r` works everywhere scp works, but it flattens modes, skips empty
 *   directories and dereferences or drops links depending on the server. It is
 *   the fallback, used only when tar is missing on either end or the caller asks
 *   for it explicitly.
 *
 * The choice is made per call from the host's operating system and the
 * `dirTransfer` setting, never from the client platform: the same directory copy
 * must behave the same way on every host.
 */
import { spawn } from 'node:child_process'
import { runClient } from './process.js'
import { commonArgs, destinationOf } from './openssh.js'

/** Transfer strategies. */
export const DIR_MODES = ['auto', 'tar', 'scp']

/**
 * Quote a path for the remote shell: POSIX single quotes on Linux/macOS, double
 * quotes on Windows where cmd.exe is the login shell.
 */
function quoteRemote(host, value) {
  if (host.os === 'windows') return `"${String(value).replace(/"/g, '""')}"`
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/** The command used to ask a host whether tar exists. */
export const TAR_PROBE = 'tar --version'

/**
 * Decide how to move a directory.
 *
 * The caller's explicit choice wins over configuration, so a model can pick the
 * transport per call: `tar` refuses to fall back silently, `scp` skips the probe.
 *
 * @param requested - `auto`, `tar` or `scp` from the tool arguments.
 * @param configured - `dirTransfer` from the plugin config.
 * @param tarAvailable - whether the host answered the tar probe.
 * @returns `{ useTar, reason }`; `reason` explains an automatic fallback.
 */
export function chooseDirectoryTransport(requested, configured, tarAvailable) {
  const mode = requested ?? configured ?? 'auto'
  if (mode === 'scp') return { useTar: false, reason: '' }
  if (mode === 'tar') {
    return tarAvailable
      ? { useTar: true, reason: '' }
      : { useTar: false, reason: 'tar was requested but this host has no tar; scp -r was used instead' }
  }
  return tarAvailable
    ? { useTar: true, reason: '' }
    : { useTar: false, reason: 'this host has no tar, so scp -r was used (modes and empty directories may be lost)' }
}

/** Remember which hosts answered the tar probe, so it runs once each. */
export function createTarDetector() {
  const known = new Map()
  return {
    get(hostName) {
      return known.get(hostName)
    },
    set(hostName, value) {
      known.set(hostName, value)
      return value
    },
  }
}

/**
 * Ask one host whether tar runs, once per process.
 *
 * The probe goes through the persistent shell, so a host that already answered
 * never pays for another connection.
 */
export async function detectTar({ host, connection, config, sessions, detector }) {
  const known = detector?.get(host.name)
  if (known !== undefined) return known
  let runner
  try {
    runner = await runRemoteCommand({
      host,
      connection,
      config,
      sessions,
      command: TAR_PROBE,
      timeoutMs: Math.min(config.commandTimeoutMs, 15_000),
    })
  } catch {
    // A host we cannot probe is treated as without tar; the transfer itself will
    // report the real connection problem.
    return detector?.set(host.name, false) ?? false
  }
  const ok = runner.exitCode === 0
  detector?.set(host.name, ok)
  return ok
}

/**
 * Run one command on the host, preferring the persistent shell.
 *
 * Transfers need a working shell for tar, and a warm session makes the second and
 * later calls cheap; the one-shot path stays as a fallback so a host with no
 * usable session still works.
 */
export async function runRemoteCommand({ host, connection, config, sessions, command, timeoutMs, signal }) {
  if (config.sessionMode !== 'off' && sessions !== undefined) {
    try {
      return await sessions.run(host, connection, command, { timeoutMs, signal })
    } catch (error) {
      if (error?.unavailable !== true) throw error
    }
  }
  return runClient(
    config.sshPath,
    [...commonArgs(host, connection.interactive, '-p'), destinationOf(host), command],
    {
      env: connection.env,
      timeoutMs,
      signal,
      maxOutputBytes: config.maxOutputBytes,
      encoding: config.remoteEncoding,
    },
  )
}

/** Count the entries under a remote directory, best effort. */
export async function countRemoteEntries({ config, host, connection, sessions, remotePath, timeoutMs, signal }) {
  const command =
    host.os === 'windows'
      ? `dir /b /s ${quoteRemote(host, remotePath)} | find /c /v ""`
      : `find ${quoteRemote(host, remotePath)} -mindepth 1 | wc -l`
  try {
    const result = await runRemoteCommand({ config, host, connection, sessions, command, timeoutMs, signal })
    const value = Number((result.stdout.match(/\d+/g) ?? []).at(-1) ?? 0)
    return Number.isFinite(value) ? value : 0
  } catch {
    // Reporting the count is cosmetic; a failure here must not fail the copy.
    return 0
  }
}

/**
 * Build the tar argv used locally.
 *
 * `--format=pax` is required, not cosmetic: it declares file names as UTF-8 in
 * the archive. The default ustar/GNU format carries raw bytes, so bsdtar on
 * Windows decodes a GNU-tar archive using the local code page and turns
 * `中文.txt` into mojibake. Both bsdtar and GNU tar support pax.
 */
export function tarCreateArgs(parentDir, entryName) {
  return ['--format=pax', '-cf', '-', '-C', parentDir, entryName]
}

/** Build the remote tar command that streams a directory, UTF-8 names included. */
export function tarStreamCommand(host, parentDir, entryName) {
  return `tar --format=pax -cf - -C ${quoteRemote(host, parentDir)} ${quoteRemote(host, entryName)}`
}

/** Extract a tar stream into the destination directory. */
export function tarExtractCommand(host, remoteDir) {
  return `tar -xf - -C ${quoteRemote(host, remoteDir)}`
}

/**
 * Create the destination directory on the host.
 *
 * `mkdir -p` is POSIX; Windows has no such flag, so the call is made directly
 * and a failure for an existing directory is tolerated by the caller.
 */
export function makeDirectoryCommand(host, remoteDir, { recursive = true } = {}) {
  if (host.os === 'windows') {
    // `if not exist ... mkdir` is the cmd.exe equivalent of `mkdir -p` for the
    // common case, and it does not fail when the directory is already there.
    return `if not exist ${quoteRemote(host, remoteDir)} mkdir ${quoteRemote(host, remoteDir)}`
  }
  return recursive ? `mkdir -p ${quoteRemote(host, remoteDir)}` : `mkdir ${quoteRemote(host, remoteDir)}`
}

/**
 * Pipe a local tar stream into a remote extraction.
 *
 * @returns `{ exitCode, stderr, localExitCode }`; a non-zero `localExitCode`
 * means the local tar failed and the remote side likely received a truncated
 * stream, which is reported rather than retried.
 */
export function pipeTar({ config, host, connection, localArgs, remoteCommand, timeoutMs, signal, onChunk }) {
  return new Promise((resolve, reject) => {
    const local = spawn(config.tarPath ?? 'tar', localArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const remote = spawn(
      config.sshPath,
      [...commonArgs(host, connection.interactive, '-p'), destinationOf(host), remoteCommand],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: connection.env,
      },
    )

    let localError = ''
    let remoteError = ''
    let localOut = ''
    let remoteOut = ''
    let settled = false
    let localExit = null
    let remoteExit = null
    let timer

    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        exitCode: code,
        stderr: [localError, remoteError].filter((t) => t !== '').join('\n').trim(),
        stdout: [localOut, remoteOut].filter((t) => t !== '').join('\n').trim(),
        localExitCode: localExit,
      })
    }

    local.on('error', (error) => {
      localError = `local tar: ${error.message}`
      remote.kill('SIGKILL')
      finish(-1)
    })
    remote.on('error', (error) => {
      remoteError = `ssh: ${error.message}`
      local.kill('SIGKILL')
      finish(-1)
    })

    local.stdout.on('data', (chunk) => {
      remote.stdin.write(chunk)
    })
    local.stdout.on('end', () => {
      try {
        remote.stdin.end()
      } catch {
        /* remote already closed */
      }
    })
    local.stderr.on('data', (chunk) => {
      localError += chunk.toString('utf8')
    })
    remote.stdout.on('data', (chunk) => {
      remoteOut += chunk.toString('utf8')
      onChunk?.('stdout', chunk)
    })
    remote.stderr.on('data', (chunk) => {
      remoteError += chunk.toString('utf8')
      onChunk?.('stderr', chunk)
    })

    // A stalled remote extraction must not hang the tool.
    timer = setTimeout(() => {
      if (settled) return
      local.kill('SIGKILL')
      remote.kill('SIGKILL')
      remoteError += `\ntimed out after ${timeoutMs}ms`
      finish(-1)
    }, timeoutMs)

    if (signal !== undefined) {
      const abort = () => {
        local.kill('SIGKILL')
        remote.kill('SIGKILL')
        finish(-1)
      }
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }

    local.on('close', (code) => {
      localExit = code
    })
    remote.on('close', (code) => {
      remoteExit = code
      finish(code ?? -1)
    })
  })
}

/** `spawn` lives at the top of the module; this keeps `pipeTar` readable. */

export { quoteRemote }
