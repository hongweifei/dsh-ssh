/**
 * Background task tools: start, inspect, read, stop and remove a command that
 * outlives the call which started it.
 *
 * These are separate tools rather than options on `ssh_exec` because a task has
 * its own lifecycle: it is started once and inspected many times, potentially by
 * a later session. State lives on the host (see `task.js`), so DSH may restart
 * between any two calls.
 */
import { connectionFor } from '../connection.js'
import { startActivity } from '../live.js'
import { positiveInt } from '../config.js'
import { requireHost } from '../openssh.js'
import { resolveHostOs } from '../remote.js'
import { deliverToSession, notifyPrompt, watchTask } from '../notify.js'
import {
  isValidTaskId,
  listTasks,
  readTask,
  readTaskLog,
  removeTask,
  startTask,
  stopTask,
} from '../task.js'
import { HOST_SCHEMA, asRecord, requireString, textBlock, transferOutputSchema } from './shared.js'

/** Fields describing one task's state, shared by the tools that report it. */
const TASK_STATE_SCHEMA = {
  id: { type: 'string' },
  state: { type: 'string', enum: ['running', 'exited', 'vanished', 'missing'] },
  exitCode: { type: ['integer', 'null'] },
  pid: { type: ['integer', 'null'] },
}

/** Render one task state for a human. */
function describeState(value) {
  switch (value.state) {
    case 'running':
      return `任务 ${value.id} 正在运行${value.pid === null ? '' : `（pid ${value.pid}）`}`
    case 'exited':
      return `任务 ${value.id} 已结束，exit=${value.exitCode}`
    case 'vanished':
      return `任务 ${value.id} 的进程已消失，且没有记录退出码：主机可能重启过，结果未知`
    default:
      return `没有任务 ${value.id} 的记录`
  }
}

/** Reject an id that could not be used as a directory name. */
function requireTaskId(args, toolName) {
  const id = requireString(args, 'id', toolName)
  if (!isValidTaskId(id)) {
    throw new Error(
      `${toolName}: "id" must start with a letter or digit and contain only letters, digits, dot, dash or ` +
        `underscore (at most 64 characters); got "${id}"`,
    )
  }
  return id
}

/** Resolve host, connection and operating system in one step. */
async function resolveTarget(getConfig, askpass, detector, args, toolName) {
  const { config } = getConfig()
  const configured = requireHost(config, requireString(args, 'host', toolName))
  const connection = await connectionFor(configured, askpass)
  const host = await resolveHostOs(config, configured, connection, detector)
  return { config, host, connection }
}

/** `ssh_task_start`: launch a command that keeps running after the call returns. */
export function sshTaskStartTool(getConfig, askpass, live, detector, sessions, options = {}) {
  return {
    name: 'ssh_task_start',
    description:
      'Start a command on a host as a background task and return as soon as the launch is accepted. ' +
      'The command keeps running after this call ends, and after the SSH connection closes, so it suits a ' +
      'build, a training run, a long copy or a server that must not be tied to the agent session. ' +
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
        },
        watch: {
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
        timeoutMs: {
          type: 'integer',
          description:
            'Budget for the launch itself, not for the task. Defaults to the host command timeout; a slow ' +
            'launch usually means the connection is unhealthy rather than the task being busy.',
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
          notify: {
            type: ['object', 'null'],
            additionalProperties: false,
            required: ['instruction', 'armed', 'reason'],
            properties: {
              instruction: { type: 'string' },
              armed: { type: 'boolean' },
              reason: { type: 'string' },
            },
          },
          watch: {
            type: ['object', 'null'],
            additionalProperties: false,
            required: ['watching', 'reason'],
            properties: {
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
        if (value.notify !== null) {
          lines.push(
            value.notify.armed
              ? `任务结束后会通知本会话：${value.notify.instruction}`
              : `已请求结束后通知，但未能建立回调：${value.notify.reason}`,
          )
        }
        if (value.watch !== null) {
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
      const input = asRecord(args, 'ssh_task_start')
      const id = requireTaskId(input, 'ssh_task_start')
      const command = requireString(input, 'command', 'ssh_task_start')
      const { config, host, connection } = await resolveTarget(getConfig, askpass, detector, input, 'ssh_task_start')
      const timeoutMs = positiveInt(input.timeoutMs, config.commandTimeoutMs)
      const activity = startActivity(live, { host: host.name, tool: 'ssh_task_start', detail: `${id}: ${command}` })
      const result = await startTask({ config, host, connection, id, command, timeoutMs })
      const started = result.exitCode === 0
      if (started) activity.end(result)
      else activity.fail(new Error((result.stderr || result.stdout).trim() || 'launch failed'))

      const instruction = typeof input.notify === 'string' ? input.notify.trim() : ''
      const notify = instruction === ''
        ? null
        : armNotification({
            instruction,
            sessionId: exec?.agent?.id,
            // Resolved now rather than at registration: a tool registered before
            // the service activates would otherwise never see it.
            schedule: options.resolveSchedule?.(),
            intervalSec: positiveInt(input.notifyIntervalSec, 5),
            config,
            host,
            connection,
            sessions,
            id,
            command,
            started,
            track: options.track,
          })
      // Periodic checking is the half an out-of-process server can do alone.
      const watch = input.watch === true && started && options.watch !== undefined
        ? options.watch.watch({
            host: host.name,
            taskId: id,
            connection,
            command,
            instruction,
            intervalSec: positiveInt(input.watchIntervalSec, 30),
          })
        : null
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

/**
 * Arrange the "tell me when it ends" follow-up.
 *
 * The watcher is only meaningful for a task that actually started, and only when
 * the Host offers the schedule service and the call carries a session. Each of
 * those gaps is reported instead of silently doing nothing, because an agent that
 * believes it will be called back and never is has no way to notice.
 */
function armNotification({
  instruction,
  sessionId,
  schedule,
  intervalSec,
  config,
  host,
  connection,
  sessions,
  id,
  command,
  started,
  track,
}) {
  if (!started) {
    return { instruction, armed: false, reason: 'the task did not start' }
  }
  if (schedule === undefined) {
    return { instruction, armed: false, reason: 'the Host schedule service is not available in this profile' }
  }  if (typeof sessionId !== 'string' || sessionId === '') {
    return { instruction, armed: false, reason: 'this call ran outside a session, so there is no one to notify' }
  }
  const watcher = watchTask({
    config,
    host,
    connection,
    sessions,
    id,
    intervalSec,
    onSettled: (report) => {
      const prompt = notifyPrompt({ host: host.name, id, command, report, instruction })
      void deliverToSession({
        schedule,
        sessionId,
        title: `${host.name} 的任务 ${id} 已结束`,
        prompt,
      }).catch(() => {
        // A delivery that fails after the task finished leaves the task state
        // readable through ssh_task_status, which is the durable record.
      })
    },
    onError: () => {
      // A poll failure is not fatal: the next poll retries.
    },
  })
  // The disposer goes to the plugin's teardown rather than into the tool result,
  // so a reload never leaves a watcher polling a host, and the result stays a
  // plain description of what was arranged.
  track?.(watcher)
  return { instruction, armed: true, reason: '' }
}

/** `ssh_task_status`: one task's state, or every task on the host. */
export function sshTaskStatusTool(getConfig, askpass, detector, sessions) {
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
        timeoutMs: {
          type: 'integer',
          description: 'Give up after this many milliseconds; defaults to the host command timeout.',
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
      const input = asRecord(args, 'ssh_task_status')
      const { config, host, connection } = await resolveTarget(getConfig, askpass, detector, input, 'ssh_task_status')
      const timeoutMs = positiveInt(input.timeoutMs, config.commandTimeoutMs)
      if (input.id === undefined) {
        const ids = await listTasks({ config, host, connection, sessions, timeoutMs })
        const tasks = []
        for (const id of ids) {
          const report = await readTask({ config, host, connection, sessions, id, timeoutMs })
          tasks.push({ id, state: report.state, exitCode: report.exitCode, pid: report.pid })
        }
        return { host: host.name, tasks }
      }
      const id = requireTaskId(input, 'ssh_task_status')
      const report = await readTask({ config, host, connection, sessions, id, timeoutMs })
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
export function sshTaskLogTool(getConfig, askpass, detector, sessions) {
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
        timeoutMs: {
          type: 'integer',
          description: 'Give up after this many milliseconds; defaults to the host command timeout.',
        },
      },
    },
    output: {
      schema: transferOutputSchema({}),
      render: (_args, value) =>
        textBlock(
          value.text === ''
            ? `${value.host}:${value.id} 的日志为空`
            : `${value.host}:${value.id} 最后 ${value.lines} 行\n${value.text}`,
        ),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const input = asRecord(args, 'ssh_task_log')
      const id = requireTaskId(input, 'ssh_task_log')
      const { config, host, connection } = await resolveTarget(getConfig, askpass, detector, input, 'ssh_task_log')
      const timeoutMs = positiveInt(input.timeoutMs, config.commandTimeoutMs)
      const lines = positiveInt(input.lines, 100)
      const result = await readTaskLog({ config, host, connection, sessions, id, lines, timeoutMs })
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

/** `ssh_task_stop`: signal a running task. */
export function sshTaskStopTool(getConfig, askpass, detector, sessions) {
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
        timeoutMs: {
          type: 'integer',
          description: 'Give up after this many milliseconds; defaults to the host command timeout.',
        },
      },
    },
    output: {
      schema: transferOutputSchema({}),
      render: (_args, value) =>
        textBlock(value.stopped ? `已停止任务 ${value.id}` : `任务 ${value.id} 没有在运行`),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const input = asRecord(args, 'ssh_task_stop')
      const id = requireTaskId(input, 'ssh_task_stop')
      const { config, host, connection } = await resolveTarget(getConfig, askpass, detector, input, 'ssh_task_stop')
      const timeoutMs = positiveInt(input.timeoutMs, config.commandTimeoutMs)
      const result = await stopTask({ config, host, connection, sessions, id, timeoutMs })
      const stopped = /stopped/.test(String(result.stdout ?? ''))
      return { host: host.name, id, stopped, text: '', detail: String(result.stderr ?? '').trim() }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `ssh_task_stop ${typeof args?.host === 'string' ? args.host : ''}`.trim(),
      kind: 'other',
      rawInput: args,
    }),
  }
}

/** `ssh_task_remove`: delete a task's recorded state and log. */
export function sshTaskRemoveTool(getConfig, askpass, detector, sessions) {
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
        timeoutMs: {
          type: 'integer',
          description: 'Give up after this many milliseconds; defaults to the host command timeout.',
        },
      },
    },
    output: {
      schema: transferOutputSchema({}),
      render: (_args, value) => textBlock(`已删除任务 ${value.id} 的记录`),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const input = asRecord(args, 'ssh_task_remove')
      const id = requireTaskId(input, 'ssh_task_remove')
      const { config, host, connection } = await resolveTarget(getConfig, askpass, detector, input, 'ssh_task_remove')
      const timeoutMs = positiveInt(input.timeoutMs, config.commandTimeoutMs)
      const result = await removeTask({ config, host, connection, sessions, id, timeoutMs })
      return { host: host.name, id, text: '', detail: String(result.stderr ?? '').trim() }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `ssh_task_remove ${typeof args?.host === 'string' ? args.host : ''}`.trim(),
      kind: 'other',
      rawInput: args,
    }),
  }
}
