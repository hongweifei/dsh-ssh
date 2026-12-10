/**
 * Running one command on a host, independent of which tool asked for it.
 *
 * Tools differ in what they do with a result; they do not differ in how a
 * command reaches a host. Keeping the choice between the persistent shell and a
 * one-shot connection here means exec, transfer and background code all get the
 * same behaviour.
 */
import { commonArgs, destinationOf } from './openssh.js'
import { runClient } from '../base/process.js'

/**
 * Run a command, preferring the persistent shell.
 *
 * A warm session makes the second and later calls cheap and keeps the working
 * directory; a host with no usable session still works through a one-shot
 * connection.
 *
 * @param root0 - resolved host, connection, config and the session manager.
 * @returns the same result shape {@link runClient} produces.
 */
export async function runRemoteCommand({ config, host, connection, sessions, command, timeoutMs, signal, onChunk }) {
  if (config.sessionMode !== 'off' && sessions !== undefined) {
    try {
      return await sessions.run(host, connection, command, { timeoutMs, signal, onChunk })
    } catch (error) {
      // A missing shell is the one failure worth falling back from. Anything
      // else is the command's own outcome and belongs to the caller.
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
      onChunk,
    },
  )
}

/**
 * Run a command on a one-shot connection, never through the persistent shell.
 *
 * Used when the command must not share state with anything else on that host:
 * a background process that outlives the call, or a command whose stdin carries
 * a secret.
 */
export function runOneShot({ config, host, connection, command, timeoutMs, signal, onChunk, stdinText }) {
  return runClient(
    config.sshPath,
    [...commonArgs(host, connection.interactive, '-p'), destinationOf(host), command],
    {
      env: connection.env,
      timeoutMs,
      signal,
      maxOutputBytes: config.maxOutputBytes,
      encoding: config.remoteEncoding,
      onChunk,
      stdinText,
    },
  )
}
