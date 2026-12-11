/** `ssh_task_remove`: delete a task's state and log. */
import { removeTask } from '../../tasks/task.js'
import { HOST_SCHEMA, asRecord, textBlock } from '../support/definition.js'
import { requireTaskId, resolveTarget } from './support.js'

export function sshTaskRemoveTool(getConfig, askpass, detector) {
  return {
    name: 'ssh_task_remove',
    description:
      'Delete a task\'s state directory: its log, recorded exit code and pid file. Use it to clean up after ' +
      'collecting a result. This does not stop a running task, so stop it first unless the intent is to ' +
      'abandon it while it keeps running.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['host', 'id'],
      properties: {
        host: HOST_SCHEMA,
        id: { type: 'string', description: 'Task whose state to delete.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['host', 'id', 'detail'],
        properties: {
          host: { type: 'string' },
          id: { type: 'string' },
          detail: { type: 'string' },
        },
      },
      render: (_args, value) => textBlock(`已删除任务 ${value.id} 的记录`),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const input = asRecord(args, 'ssh_task_remove', ['host', 'id'])
      const id = requireTaskId(input, 'ssh_task_remove')
      const { config, host, connection } = await resolveTarget(getConfig, askpass, detector, input, 'ssh_task_remove')
      const timeoutMs = config.commandTimeoutMs
      const result = await removeTask({ config, host, connection, id, timeoutMs })
      return { host: host.name, id, detail: String(result.stderr ?? '').trim() }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `ssh_task_remove ${typeof args?.host === 'string' ? args.host : ''}`.trim(),
      kind: 'other',
      rawInput: args,
    }),
  }
}
