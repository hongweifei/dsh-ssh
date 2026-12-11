/** `ssh_task_log`: the tail of one task's output. */
import { positiveInt } from '../../config/file.js'
import { readTaskLog } from '../../tasks/task.js'
import { HOST_SCHEMA, asRecord, textBlock } from '../support/definition.js'
import { requireTaskId, resolveTarget } from './support.js'

export function sshTaskLogTool(getConfig, askpass, detector) {
  return {
    name: 'ssh_task_log',
    description:
      'Read the tail of a background task\'s output. Both stdout and stderr go to the same log, so an error ' +
      'appears in order with the output that preceded it. The slice is taken on the host, so asking for the ' +
      'last few lines of a large log costs little. Read the log before concluding why a task failed: the ' +
      'exit code says that it failed, the log usually says why.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['host', 'id'],
      properties: {
        host: HOST_SCHEMA,
        id: { type: 'string', description: 'Task whose log to read.' },
        lines: {
          type: 'integer',
          description: 'How many trailing lines to return (default 100, maximum 2000).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['host', 'id', 'lines', 'text', 'detail'],
        properties: {
          host: { type: 'string' },
          id: { type: 'string' },
          lines: { type: 'integer' },
          text: { type: 'string' },
          detail: { type: 'string' },
        },
      },
      render: (_args, value) =>
        textBlock(
          value.text === ''
            ? `${value.host}:${value.id} 的日志为空`
            : `${value.host}:${value.id} 最后 ${value.lines} 行\n${value.text}`,
        ),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const input = asRecord(args, 'ssh_task_log', ['host', 'id', 'lines'])
      const id = requireTaskId(input, 'ssh_task_log')
      const { config, host, connection } = await resolveTarget(getConfig, askpass, detector, input, 'ssh_task_log')
      const timeoutMs = config.commandTimeoutMs
      const lines = positiveInt(input.lines, 100)
      const result = await readTaskLog({ config, host, connection, id, lines, timeoutMs })
      return {
        host: host.name,
        id,
        lines,
        text: String(result.stdout ?? '').replace(/\n$/, ''),
        detail: String(result.stderr ?? '').trim(),
      }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `ssh_task_log ${typeof args?.host === 'string' ? args.host : ''}`.trim(),
      kind: 'other',
      rawInput: args,
    }),
  }
}
