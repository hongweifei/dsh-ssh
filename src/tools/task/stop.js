/** `ssh_task_stop`: stop a running task. */
import { stopTask } from '../../tasks/task.js'
import { HOST_SCHEMA, asRecord, textBlock } from '../support/definition.js'
import { requireTaskId, resolveTarget } from './support.js'

export function sshTaskStopTool(getConfig, askpass, detector) {
  return {
    name: 'ssh_task_stop',
    description:
      'Stop a running background task. On a POSIX host the whole process group is signalled, so a shell ' +
      'that spawned children does not leave them running; the recorded exit code then reflects the signal. ' +
      'Stopping a task that already finished changes nothing and reports that no task was running.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['host', 'id'],
      properties: {
        host: HOST_SCHEMA,
        id: { type: 'string', description: 'Task to stop.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['host', 'id', 'stopped', 'detail'],
        properties: {
          host: { type: 'string' },
          id: { type: 'string' },
          stopped: { type: 'boolean' },
          detail: { type: 'string' },
        },
      },
      render: (_args, value) =>
        textBlock(value.stopped ? `已停止任务 ${value.id}` : `任务 ${value.id} 没有在运行`),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const input = asRecord(args, 'ssh_task_stop', ['host', 'id'])
      const id = requireTaskId(input, 'ssh_task_stop')
      const { config, host, connection } = await resolveTarget(getConfig, askpass, detector, input, 'ssh_task_stop')
      const timeoutMs = config.commandTimeoutMs
      const result = await stopTask({ config, host, connection, id, timeoutMs })
      const stopped = /stopped/.test(String(result.stdout ?? ''))
      return { host: host.name, id, stopped, detail: String(result.stderr ?? '').trim() }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `ssh_task_stop ${typeof args?.host === 'string' ? args.host : ''}`.trim(),
      kind: 'other',
      rawInput: args,
    }),
  }
}
