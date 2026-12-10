/**
 * Reading and writing the portable `config.json`.
 *
 * The CLI and the GUI both edit the same file, so the write path is centralized
 * here: keys the plugin does not know about are preserved, hosts keep their
 * field order, and the file is replaced atomically so a crash never leaves a
 * half-written config behind.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { normalizeConfig } from '../config/file.js'

/** Canonical field order for one host entry. Unknown fields follow. */
const HOST_FIELDS = [
  'name',
  'host',
  'port',
  'username',
  'description',
  'os',
  'auth',
  'identityFile',
  'password',
  'passwordEnv',
  'passwordFile',
  'knownHostsFile',
  'strictHostKeyChecking',
  'extraOptions',
  'connectTimeoutSec',
  'commandTimeoutMs',
]

/** Canonical field order for the top level. Unknown fields follow. */
const TOP_FIELDS = [
  'hosts',
  'commandTimeoutMs',
  'connectTimeoutSec',
  'maxOutputBytes',
  'remoteEncoding',
  'sessionMode',
  'sessionIdleMs',
  'scpMode',
  'sshPath',
  'scpPath',
  'strictHostKeyChecking',
  'askpassPath',
]

/** Reorder an object: known fields first, then anything else in place order. */
function orderFields(object, fields) {
  const ordered = {}
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(object, field)) ordered[field] = object[field]
  }
  for (const [key, value] of Object.entries(object)) {
    if (!Object.prototype.hasOwnProperty.call(ordered, key)) ordered[key] = value
  }
  return ordered
}

/** Drop empty strings and undefined so the file stays readable. */
function compact(entry) {
  const cleaned = {}
  for (const [key, value] of Object.entries(entry)) {
    if (value === undefined || value === null) continue
    if (typeof value === 'string' && value === '') continue
    if (Array.isArray(value) && value.length === 0) continue
    cleaned[key] = value
  }
  return cleaned
}

/**
 * Read the config file as plain JSON, without normalizing it.
 * @returns `{ raw, existed }`; a missing or empty file yields `{}`.
 */
export function readRaw(path) {
  if (!existsSync(path)) return { raw: {}, existed: false }
  const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
  if (text.trim() === '') return { raw: {}, existed: true }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    const failure = new Error(`invalid JSON in ${path}: ${error instanceof Error ? error.message : String(error)}`)
    failure.code = 'EBADJSON'
    throw failure
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const failure = new Error(`${path} must contain a JSON object, not ${Array.isArray(parsed) ? 'an array' : typeof parsed}`)
    failure.code = 'EBADJSON'
    throw failure
  }
  return { raw: parsed, existed: true }
}

/**
 * Write the config file atomically, with stable key order and 2-space indent.
 *
 * The temp name is unique per write and cleaned up in `finally`: a fixed name
 * left behind by an interrupted write would make every later save fail on
 * Windows with "access denied", because the stale file is what gets renamed.
 * `renameSync` is retried briefly for the case where another program (editor,
 * antivirus, indexer) holds the target open for a moment.
 */
export function writeRaw(path, raw) {
  const hosts = Array.isArray(raw.hosts) ? raw.hosts.map((entry) => orderFields(compact(entry), HOST_FIELDS)) : raw.hosts
  const ordered = orderFields({ ...raw, ...(hosts === undefined ? {} : { hosts }) }, TOP_FIELDS)
  const text = `${JSON.stringify(ordered, null, 2)}\n`
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temporary, text, 'utf8')
    let lastError
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        renameSync(temporary, path)
        return
      } catch (error) {
        // EPERM/EACCES/EBUSY: the target is momentarily open elsewhere.
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error
        lastError = error
        sleepSync(50 * (attempt + 1))
      }
    }
    throw lastError
  } finally {
    try {
      rmSync(temporary, { force: true })
    } catch {
      /* nothing useful to do about a leftover temp file */
    }
  }
}

/** Short blocking pause, used only around a file rename. */
function sleepSync(ms) {
  const shared = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(shared), 0, 0, ms)
}

/** Normalize a raw file for validation and warnings. */
export function validate(raw) {
  return normalizeConfig(raw)
}

/** Find one host entry in the raw file by alias. */
export function findHostIndex(raw, name) {
  if (!Array.isArray(raw.hosts)) return -1
  return raw.hosts.findIndex((entry) => entry !== null && typeof entry === 'object' && entry.name === name)
}

/**
 * Store a path the way the user wrote it.
 *
 * Git Bash and MSYS shells rewrite `--identity ~/key` into a Windows path before
 * Node sees it, which mixes separators (`C:\Users\me/.ssh/key`). Only that shape
 * is normalized; a plain `~` is left alone, because the plugin expands it later
 * and resolving it now would bake one machine's home directory into the file.
 */
function tidyPath(value) {
  if (typeof value !== 'string') return value
  if (/^[A-Za-z]:[\\/]/.test(value) && value.includes('/') && !value.includes('//')) {
    return value.replace(/\//g, '\\')
  }
  return value
}

/** Fields that hold a filesystem path. */
const PATH_FIELDS = new Set(['identityFile', 'passwordFile', 'knownHostsFile'])

/** Apply {@link tidyPath} to the path fields of one entry. */
function tidyEntry(entry) {
  const result = { ...entry }
  for (const field of PATH_FIELDS) {
    if (result[field] !== undefined) result[field] = tidyPath(result[field])
  }
  return result
}

/**
 * Insert or replace one host entry, preserving the position of an existing one.
 * @returns the name that was written.
 */
export function upsertHost(raw, entry) {
  if (!Array.isArray(raw.hosts)) raw.hosts = []
  const cleaned = compact(tidyEntry(entry))
  const index = findHostIndex(raw, cleaned.name)
  if (index >= 0) raw.hosts[index] = { ...raw.hosts[index], ...cleaned }
  else raw.hosts.push(cleaned)
  return cleaned.name
}

/** Remove one host entry by alias. @returns whether it existed. */
export function removeHost(raw, name) {
  if (!Array.isArray(raw.hosts)) return false
  const index = findHostIndex(raw, name)
  if (index < 0) return false
  raw.hosts.splice(index, 1)
  return true
}

/**
 * Replace one host entry in place, dropping fields the caller removed.
 *
 * `upsertHost` merges, which is right for `add`. An edit has to be able to
 * clear a field (switching from a password to a key must drop the password), so
 * the stored object is replaced instead of merged.
 */
export function replaceHost(raw, name, entry) {
  if (!Array.isArray(raw.hosts)) return false
  const index = findHostIndex(raw, name)
  if (index < 0) return false
  raw.hosts[index] = compact(tidyEntry(entry))
  return true
}

/** Render one host entry for a human: password and secrets are masked. */
export function describeHost(entry) {
  const secret = entry.password !== undefined
    ? 'password (inline)'
    : entry.passwordEnv !== undefined
      ? `env ${entry.passwordEnv}`
      : entry.passwordFile !== undefined
        ? `file ${entry.passwordFile}`
        : entry.identityFile !== undefined
          ? `key ${entry.identityFile}`
          : 'agent / ssh_config'
  // Works on a raw file entry (`host`) and on a normalized one (`hostname`).
  const address = entry.hostname ?? entry.host ?? entry.name
  const user = entry.username === undefined || entry.username === '' ? '' : `${entry.username}@`
  const port = entry.port ?? 22
  return { destination: `${user}${address}:${port}`, secret }
}

export { HOST_FIELDS, TOP_FIELDS }
