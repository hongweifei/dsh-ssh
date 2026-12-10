/** `ssh_hosts`: the configured host inventory, secrets excluded. */
import { textBlock } from './shared.js'
import { renderFindings } from '../watch.js'
/** Guidance shown when no host is configured; the caller may override it. */
const PROFILE_HINTS = [
  'No SSH hosts are configured for this profile.',
  'Add them under the "dsh-ssh" entry in ~/.dsh/profiles/<profile>/cordis.patch.yml, for example:',
  '  config:',
  '    hosts:',
  '      - name: prod',
  '        host: example.com',
  '        username: deploy',
  '        auth: password',
  '        passwordEnv: DSH_SSH_PROD_PASSWORD',
]

function renderHosts(value, hints = PROFILE_HINTS) {
  const lines = []
  if (value.hosts.length === 0) {
    lines.push(...hints)
  } else {
    lines.push(`${value.hosts.length} SSH host${value.hosts.length === 1 ? '' : 's'} configured:`)
    for (const host of value.hosts) {
      const user = host.username === '' ? '' : `${host.username}@`
      const note = host.description === '' ? '' : `  — ${host.description}`
      const warm = host.session === '' ? '' : ` session=${host.session}`
      lines.push(`- ${host.name} → ${user}${host.destination}:${host.port} [auth=${host.auth} os=${host.os}${host.detectedOs === '' ? '' : ` detected=${host.detectedOs}`}${warm}]${note}`)
    }
  }
  for (const warning of value.warnings) lines.push(`warning: ${warning}`)
  return lines.join('\n')
}
function sshHostsTool(getConfig, detector, sessions, options = {}) {
  const hints = options.emptyHint ?? PROFILE_HINTS
  return {    name: 'ssh_hosts',
    description:
      'List the SSH hosts these tools can reach: alias, destination, port, user, authentication kind, operating ' +
      'system, whether a persistent shell is already warm, and any configuration warnings. ' +
      'Call it first: the os field decides which command syntax ssh_exec needs (POSIX shell on linux and macos, ' +
      'cmd.exe on windows), and the alias is what every other SSH tool takes as its host argument. ' +
      'The config file is re-read on every call, so a host added or edited there shows up without a restart.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['hosts', 'warnings', 'findings'],
        properties: {
          hosts: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'destination', 'port', 'username', 'auth', 'os', 'detectedOs', 'session', 'description'],
              properties: {
                name: { type: 'string' },
                destination: { type: 'string' },
                port: { type: 'integer' },
                username: { type: 'string' },
                auth: { type: 'string', enum: ['agent', 'key', 'password'] },
                os: { type: 'string', enum: ['auto', 'linux', 'macos', 'windows'] },
                detectedOs: { type: 'string', enum: ['', 'linux', 'macos', 'windows'] },
                session: { type: 'string', enum: ['', 'idle', 'running'] },
                description: { type: 'string' },
              },
            },
          },
          warnings: { type: 'array', items: { type: 'string' } },
          findings: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['host', 'taskId', 'command', 'instruction', 'state', 'exitCode'],
              properties: {
                host: { type: 'string' },
                taskId: { type: 'string' },
                command: { type: 'string' },
                instruction: { type: 'string' },
                state: { type: 'string' },
                exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const lines = [renderHosts(value, hints)]
        // Background tasks that finished since the previous call are reported
        // here: this is the tool a caller reaches for before acting, so it is the
        // natural place for news it did not ask for.
        if (value.findings.length > 0) lines.push(renderFindings(value.findings))
        return textBlock(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => true,
    async execute() {
      const { config, warnings } = getConfig()
      return {
        hosts: config.hosts.map((host) => ({
          name: host.name,
          destination: host.hostname,
          port: host.port,
          username: host.username ?? '',
          auth: host.auth,
          os: host.os,
          detectedOs: detector.get(host) ?? '',
          session: sessions?.state(host.name) ?? '',
          description: host.description,
        })),
        warnings: [...warnings],
        // Drained here so a finding is reported once, on whichever call comes
        // first after the task settled.
        findings: options.drainFindings?.() ?? [],
      }
    },
    presentCall: () => ({ card: 'generic', title: 'ssh_hosts', kind: 'other' }),
  }
}

export { sshHostsTool }
