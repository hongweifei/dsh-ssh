/**
 * What the background-task tools share: the state they report, how a task identity
 * is validated, how a target is resolved, and how the end-of-task callback is
 * arranged.
 */
import { connectionFor } from '../../ssh/connection.js'
import { requireHost } from '../../ssh/openssh.js'
import { resolveHostOs } from '../../ssh/remote.js'
import { deliverToSession, notifyPrompt, watchTask } from '../../tasks/notify.js'
import { isValidTaskId } from '../../tasks/task.js'
import { requireString } from '../support/definition.js'

export const TASK_STATE_SCHEMA = {
  id: { type: 'string' },
  state: { type: 'string', enum: ['running', 'exited', 'vanished', 'missing'] },
  exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
  pid: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
}

/** Render one task state for a human. */

export function describeState(value) {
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

export function requireTaskId(args, toolName) {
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

export async function resolveTarget(getConfig, askpass, detector, args, toolName) {
  const { config } = getConfig()
  const configured = requireHost(config, requireString(args, 'host', toolName))
  const connection = await connectionFor(configured, askpass)
  const host = await resolveHostOs(config, configured, connection, detector)
  return { config, host, connection }
}

/** `ssh_task_start`: launch a command that keeps running after the call returns. */

/**
 * Arrange the "tell me when it ends" follow-up.
 *
 * The watcher is only meaningful for a task that actually started, and only when
 * the Host offers the schedule service and the call carries a session. Each of
 * those gaps is reported instead of silently doing nothing, because an agent that
 * believes it will be called back and never is has no way to notice.
 */
export function armNotification({
  instruction,
  sessionId,
  schedule,
  isSessionRunning,
  reportFinding,
  intervalSec,
  config,
  host,
  connection,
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
  }
  if (typeof sessionId !== 'string' || sessionId === '') {
    return { instruction, armed: false, reason: 'this call ran outside a session, so there is no one to notify' }
  }
  const watcher = watchTask({
    config,
    host,
    connection,
    id,
    intervalSec,
    onSettled: (report) => {
      // A Session in the middle of a turn cannot be interrupted, and a message
      // queued for it would only arrive after the work in progress. While it runs,
      // the settlement joins the findings reported with its next tool result; when
      // it is idle, a message starts the turn that reports the task.
      if (isSessionRunning?.(sessionId) === true) {
        reportFinding?.(
          { host: host.name, taskId: id, command, instruction },
          report,
        )
        return
      }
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
