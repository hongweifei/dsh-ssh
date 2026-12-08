/** Small pieces every tool definition shares: argument checks and render helpers. */

/**
 * Check the argument object itself.
 *
 * Unknown fields are rejected rather than ignored: a caller that passes a field
 * this tool does not have is working from a wrong idea of what it does, and
 * silently dropping the value hides that. Failing here names the field, which is
 * what makes the mistake fixable.
 *
 * @param args - the raw argument value.
 * @param toolName - name used in the message.
 * @param known - fields the tool accepts.
 */
function asRecord(args, toolName, known) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(`${toolName}: arguments must be an object`)
  }
  if (known === undefined) return args
  const unknown = Object.keys(args).filter((key) => !known.includes(key))
  if (unknown.length > 0) {
    throw new Error(
      `${toolName}: unknown argument${unknown.length === 1 ? '' : 's'} ${unknown.map((key) => `"${key}"`).join(', ')}; ` +
        `this tool accepts ${known.map((key) => `"${key}"`).join(', ')}`,
    )
  }
  return args
}

function requireString(args, field, toolName) {
  const value = args[field]
  if (typeof value !== 'string' || value === '') {
    throw new Error(`${toolName}: "${field}" is required and must be a non-empty string`)
  }
  return value
}

const HOST_SCHEMA = {
  type: 'string',
  description:
    'Alias of a configured host, as listed by ssh_hosts; this is the entry name in the plugin or MCP config, ' +
    'not the hostname.',
}

function textBlock(text) {
  return [{ type: 'text', text }]
}

function textOf(result) {
  const content = result !== null && typeof result === 'object' && Array.isArray(result.content)
    ? result.content
    : []
  return content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function transferOutputSchema(extra) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['host', 'localPath', 'remotePath', 'bytes'],
    properties: {
      host: { type: 'string' },
      localPath: { type: 'string' },
      remotePath: { type: 'string' },
      bytes: { type: 'integer' },
      ...extra,
    },
  }
}

export { asRecord, requireString, HOST_SCHEMA, textBlock, textOf, transferOutputSchema }
