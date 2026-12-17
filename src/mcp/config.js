/**
 * Configuration for the standalone MCP server.
 *
 * The DSH plugin receives its config from the profile patch layer. Outside DSH
 * there is no Loader, so the MCP server reads one plain JSON file instead. The
 * shape is the same as the plugin row config (hosts + global options), and it is
 * normalized by the same `normalizeConfig`, so both entry points behave
 * identically and there is no YAML parser to install.
 *
 * The default file sits in `config/config.json` under the program folder, which
 * keeps a copy of this folder self-contained: no install step, no registry, no
 * config under the user profile. `--config <path>` and `$DSH_SSH_CONFIG` still
 * win when a shared or out-of-tree file is wanted.
 *
 * The file is re-read when its mtime changes, so editing hosts does not require
 * restarting the MCP server.
 */
import { readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeConfig } from '../config/file.js'

/** The folder this package lives in: config.json is looked up there. */
export const PROGRAM_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Where the server looks when nothing else is configured. */
export function defaultConfigPath() {
  return join(PROGRAM_DIR, 'config', 'config.json')
}

/**
 * Resolve the config path from CLI arguments and the environment.
 * @returns `{ path, explicit }`; `explicit` is true when the user named the
 * file (a missing file is then an error instead of a warning).
 */
export function resolveConfigPath(args, env = process.env) {
  const fromArgv = args.filter((arg) => arg.startsWith('--config=')).at(-1)
  if (fromArgv !== undefined) {
    return { path: resolve(fromArgv.slice('--config='.length)), explicit: true }
  }
  const index = args.indexOf('--config')
  if (index >= 0 && typeof args[index + 1] === 'string') {
    return { path: resolve(args[index + 1]), explicit: true }
  }
  const fromEnv = env.DSH_SSH_CONFIG
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    const value = fromEnv.trim()
    return { path: isAbsolute(value) ? value : resolve(value), explicit: true }
  }
  return { path: defaultConfigPath(), explicit: false }
}

/**
 * Build the live config accessor shared by every tool.
 * @param root0 - options.
 * @param root0.path - the JSON file to read.
 * @param root0.explicit - whether the path was named by the user.
 * @param root0.onLog - receives startup warnings (stderr, never stdout).
 */
export function createConfigSource({ path, explicit, onLog = () => {} }) {
  let cached
  let cachedMtime = -1
  let cachedText

  const empty = () => {
    const { config, warnings } = normalizeConfig({})
    return {
      config,
      warnings: [...warnings, `no config file at ${path}; copy config.example.json to config.json there, or pass --config`],
      path,
    }
  }

  function read() {
    let info
    try {
      info = statSync(path)
    } catch {
      if (explicit) {
        const error = new Error(`config file not found: ${path}`)
        error.code = 'ENOENT'
        throw error
      }
      if (cached === undefined) {
        cached = empty()
        onLog(cached.warnings.at(-1))
      }
      return cached
    }
    if (cached !== undefined && info.mtimeMs === cachedMtime) return cached
    let raw
    try {
      raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
    } catch (error) {
      onLog(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
      return cached ?? empty()
    }
    if (raw === cachedText) {
      cachedMtime = info.mtimeMs
      return cached
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      const message = `invalid JSON in ${path}: ${error instanceof Error ? error.message : String(error)}`
      onLog(message)
      return cached ?? { ...empty(), warnings: [message] }
    }
    const normalized = normalizeConfig(parsed)
    cached = { ...normalized, path }
    cachedMtime = info.mtimeMs
    cachedText = raw
    return cached
  }

  return {
    path,
    /** Read the current config, re-reading the file when it changed. */
    read,
  }
}
