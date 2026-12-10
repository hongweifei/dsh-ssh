/** `ssh_task_status`: one task's state, or every task on the host. */
import { listTasks, readTask } from '../../tasks/task.js'
import { HOST_SCHEMA, asRecord, textBlock } from '../support/definition.js'
import {
  TASK_STATE_SCHEMA,
  describeState,
  requireTaskId,
  resolveTarget,
} from './support.js'

export function sshTaskStatusTool(getConfig, askpass, detector) {
  return {
    name: 'ssh_task_status',
    description:
      'Report the state of a background task: running, exited with a code, vanished, or missing. ' +
      'Omit "id" to list every task recorded on the host and the state of each. ' +
      'One call is one round trip regardless of how long the task has been running, so poll it at a ' +
      'sensible interval rather than in a tight loop. A task that exited reports the code its own process ' +
      'returned; a task that vanished lost its process without recording a code, which usually means the ' +
      'host rebooted, and must not be read as success.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['host'],
      properties: {
        host: HOST_SCHEMA,
        id: {
          type: 'string',
          description: 'Task to inspect. Omit to list every task on the host with its current state.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['host', 'tasks'],
        properties: {
          host: { type: 'string' },
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'state', 'exitCode', 'pid'],
              properties: TASK_STATE_SCHEMA,
            },
          },
        },
      },
      render: (_args, value) =>
        textBlock(
          value.tasks.length === 0
            ? `${value.host} 上没有任务记录`
            : value.tasks.map((task) => describeState(task)).join('\n'),
        ),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const input = asRecord(args, 'ssh_task_status', ['host', 'id'])
      const { config, host, connection } = await resolveTarget(getConfig, askpass, detector, input, 'ssh_task_status')
      const timeoutMs = config.commandTimeoutMs
      if (input.id === undefined) {
        const ids = await listTasks({ config, host, connection, timeoutMs })
        const tasks = []
        for (const id of ids) {
          const report = await readTask({ config, host, connection, id, timeoutMs })
          tasks.push({ id, state: report.state, exitCode: report.exitCode, pid: report.pid })
        }
        return { host: host.name, tasks }
      }
      const id = requireTaskId(input, 'ssh_task_status')
      const report = await readTask({ config, host, connection, id, timeoutMs })
      return {
        host: host.name,
        tasks: [{ id, state: report.state, exitCode: report.exitCode, pid: report.pid }],
      }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `ssh_task_status ${typeof args?.host === 'string' ? args.host : ''}`.trim(),
      kind: 'other',
      rawInput: args,
    }),
  }
}

/** `ssh_task_log`: the tail of a task's output. */
