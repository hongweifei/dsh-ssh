/** Argument parsing for the command line. */


export const VALUE_FLAGS = new Set([
  '--config',
  '--name',
  '--host',
  '--port',
  '--user',
  '--username',
  '--os',
  '--auth',
  '--description',
  '--identity',
  '--password',
  '--password-env',
  '--password-file',
  '--extra',
  '--timeout',
  '--encoding',
  '--path',
  '--token',
  '--token-env',
  '--session-idle-ms',
  '--config-out',
  '--lines',
  '--url',
  '--file',
])

/** Split argv into flags and positionals; `--` ends flag parsing. */

export function parseArgs(argv) {
  const flags = {}
  const extra = []
  const positional = []
  let stopped = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (stopped) {
      positional.push(arg)
      continue
    }
    if (arg === '--') {
      stopped = true
      continue
    }
    if (arg.startsWith('--') && arg.includes('=')) {
      const at = arg.indexOf('=')
      const key = arg.slice(0, at)
      flags[key] = arg.slice(at + 1)
      continue
    }
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`${arg} needs a value`)
      if (arg === '--extra') extra.push(value)
      else flags[arg] = value
      index += 1
      continue
    }
    if (arg === '-h') {
      flags['--help'] = 'true'
      continue
    }
    if (arg.startsWith('--')) {
      flags[arg] = 'true'
      continue
    }
    positional.push(arg)
  }
  return { flags, positional, extra }
}

export const OS_CHOICES = ['auto', 'linux', 'macos', 'windows']

export const AUTH_CHOICES = ['agent', 'key', 'password']

export const STRICT_CHOICES = ['accept-new', 'yes', 'no', 'ask']
