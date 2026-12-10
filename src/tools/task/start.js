/** `ssh_task_start`: launch a command that keeps running after the call returns. */
import { startActivity } from '../../panel/live.js'
import { positiveInt } from '../../config/file.js'
import { startTask } from '../../tasks/task.js'
import {
  HOST_SCHEMA,
  asRecord,
  requireString,
  textBlock,
} from '../support/definition.js'
import { requireTaskId, resolveTarget, armNotification } from './support.js'

export function sshTaskStartTool(getConfig, askpass, live, detector, options = {}) {
  return {
    name: 'ssh_task_start',
    description:
      'Start a command on a host as a background task and return as soon as the launch is accepted. ' +
      'The command keeps running after this call ends, and after the SSH connection closes, so it suits a ' +
      'build, a training run, a long copy or a server that must not be tied to the agent session. ' +
      'There is no timeout for the task: it runs until the command exits or ssh_task_stop stops it, which is ' +
      'the point of starting it in the background. The call itself returns in about a second. ' +
      'State is kept on the host, so a later call can inspect the task even after DSH restarts. ' +
      'The task records its own exit code when it finishes; read it with ssh_task_status. ' +
      'Output goes to a log file that ssh_task_log reads. Use ssh_exec for anything that finishes quickly, ' +
      'because a task costs a second connection and a status call to collect its result. ' +
      'Pass "notify" to have the task report back to this conversation when it ends.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['host', 'id', 'command'],
      properties: {
        host: HOST_SCHEMA,
        id: {
          type: 'string',
          description:
            'Name for this task, unique per host: letters, digits, dot, dash and underscore, at most 64 ' +
            'characters. It is how every other task tool refers to the task, so choose one you can derive ' +
            'again later, such as "build-2026-12-08".',
        },
        command: {
          type: 'string',
          description:
            'Command to run, written for the host\'s shell (POSIX on linux and macos, cmd.exe on windows). ' +
            'It runs detached from the connection, with stdin from /dev/null, so it cannot prompt for input.',
        },
        notify: {
          type: 'string',
          description:
            'Instruction for what to do when the task ends, for example "汇报训练准确率". The plugin polls the ' +
            'task and, once it finishes, delivers a message into this conversation describing the outcome and ' +
            'naming the log to read, which starts a new turn. Notification needs DSH to stay running: the task ' +
            'itself survives a restart, but a task that ends while DSH is down reports nothing. Omit it for a ' +
            'task you intend to poll with ssh_task_status.',
        },
        notifyIntervalSec: {
          type: 'integer',
          description:
            'Seconds between task checks while waiting to notify (default 5, minimum 2). Raise it for a long ' +
            'task where a few seconds of delay does not matter.',
        },        watch: {
          type: 'boolean',
          description:
            'Keep checking this task in the background and report what happened on a later call. Use it when ' +
            'the client cannot be woken: a standalone MCP server has no way to start a conversation, so the ' +
            'result arrives appended to whichever tool call comes next, prefixed with "后台任务已完成". ' +
            'This differs from "notify", which needs a Host that can deliver a message into the session.',
        },
        watchIntervalSec: {
          type: 'integer',
          description:
            'Seconds between background checks while watching (default 30, minimum 5, maximum 3600). ' +
            'A shorter interval finds the end sooner at the cost of more commands on the host.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['host', 'id', 'started', 'command', 'detail', 'notify', 'watch'],
        properties: {
          host: { type: 'string' },
          id: { type: 'string' },
          started: { type: 'boolean' },
          command: { type: 'string' },
          detail: { type: 'string' },
          // Both fields are always objects; `requested` says whether the caller
          // asked for the behaviour, so a call without `notify` is still a plain
          // value rather than a second shape.
          notify: {
            type: 'object',
            additionalProperties: false,
            required: ['requested', 'instruction', 'armed', 'reason'],
            properties: {
              requested: { type: 'boolean' },
              instruction: { type: 'string' },
              armed: { type: 'boolean' },
              reason: { type: 'string' },
            },
          },
          watch: {
            type: 'object',
            additionalProperties: false,
            required: ['requested', 'watching', 'reason'],
            properties: {
              requested: { type: 'boolean' },
              watching: { type: 'boolean' },
              reason: { type: 'string' },
            },
          },
        },
      },
      render: (_args, value) => {
        if (!value.started) {
          return textBlock(`任务 ${value.id} 未能启动${value.detail === '' ? '' : `：${value.detail}`}`)
        }
        const lines = [
          `已在 ${value.host} 上启动后台任务 ${value.id}`,
          `命令：${value.command}`,
          '用 ssh_task_status 查看进度，ssh_task_log 读取输出',
        ]
        if (value.notify.requested) {
          lines.push(
            value.notify.armed
              ? `任务结束后会通知本会话：${value.notify.instruction}`
              : `已请求结束后通知，但未能建立回调：${value.notify.reason}`,
          )
        }
        if (value.watch.requested) {
          lines.push(
            value.watch.watching
              ? '已在服务端开始周期性检查，任务结束后的结果会附在之后某次调用上'
              : `已请求周期性检查，但未能开始：${value.watch.reason}`,
          )
        }
        return textBlock(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = asRecord(args, 'ssh_task_start', ['host', 'id', 'command', 'notify', 'notifyIntervalSec', 'watch', 'watchIntervalSec'])
      const id = requireTaskId(input, 'ssh_task_start')
      const command = requireString(input, 'command', 'ssh_task_start')
      const { config, host, connection } = await resolveTarget(getConfig, askpass, detector, input, 'ssh_task_start')
      // The launch itself is bounded by the host's command timeout. A caller-set
      // budget here can only be misread as "how long the task may run", which this
      // parameter cannot control: the task outlives the call by design.
      const timeoutMs = config.commandTimeoutMs
      const activity = startActivity(live, { host: host.name, tool: 'ssh_task_start', detail: `${id}: ${command}` })
      const result = await startTask({ config, host, connection, id, command, timeoutMs })
      const started = result.exitCode === 0
      if (started) activity.end(result)
      else activity.fail(new Error((result.stderr || result.stdout).trim() || 'launch failed'))

      const instruction = typeof input.notify === 'string' ? input.notify.trim() : ''
      const notify = instruction === ''
        ? { requested: false, instruction: '', armed: false, reason: '' }
        : {
            requested: true,
            ...armNotification({
              instruction,
              sessionId: exec?.agent?.id,
              // Resolved now rather than at registration: a tool registered before
              // the service activates would otherwise never see it.
              schedule: options.resolveSchedule?.(),
              intervalSec: positiveInt(input.notifyIntervalSec, 5),
              config,
              host,
              connection,
              id,
              command,
              started,
              isSessionRunning: options.isSessionRunning,
              reportFinding: options.reportFinding,
              track: options.track,
            }),
          }
      // Periodic checking is the half an out-of-process server can do alone.
      const watch = input.watch !== true
        ? { requested: false, watching: false, reason: '' }
        : {
            requested: true,
            ...(started && options.watch !== undefined
              ? options.watch.watch({
                  host: host.name,
                  taskId: id,
                  connection,
                  command,
                  instruction,
                  intervalSec: positiveInt(input.watchIntervalSec, 30),
                })
              : { watching: false, reason: started ? 'this entry point has no periodic checker' : 'the task did not start' }),
          }
      return {
        host: host.name,
        id,
        started,
        command,
        detail: started ? '' : (result.stderr || result.stdout).trim(),
        notify,
        watch,
      }
    },
    presentCall: (args) => ({
      card: 'terminal',
      title: `ssh_task_start ${typeof args?.host === 'string' ? args.host : ''}`.trim(),
      description: typeof args?.command === 'string' ? args.command : undefined,
    }),
  }
}
