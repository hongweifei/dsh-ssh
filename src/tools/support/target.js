/**
 * Resolve what a tool call is aimed at.
 *
 * Every SSH tool starts the same way: find the configured host by the alias the
 * caller used, build the connection settings for it, and ask the host what
 * operating system it runs. Doing that in one place keeps the answer identical
 * across tools, which matters because the operating system decides how every
 * command is quoted afterwards.
 */
import { connectionFor } from '../../ssh/connection.js'
import { requireHost } from '../../ssh/openssh.js'
import { resolveHostOs } from '../../ssh/remote.js'
import { requireString } from './definition.js'

/**
 * @param getConfig - reads the live config.
 * @param askpass - the askpass helper used for password authentication.
 * @param detector - the per-host operating system cache.
 * @param args - the raw tool arguments.
 * @param toolName - name used in the error for a missing or unknown host.
 * @returns the normalized config, the configured entry, the connection settings
 * and the resolved host.
 */
export async function resolveTarget(getConfig, askpass, detector, args, toolName) {
  const { config } = getConfig()
  const configured = requireHost(config, requireString(args, 'host', toolName))
  const connection = await connectionFor(configured, askpass)
  const host = await resolveHostOs(config, configured, connection, detector)
  return { config, configured, connection, host }
}
