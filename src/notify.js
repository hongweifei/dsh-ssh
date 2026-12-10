/**
 * Notifying a Session when a background task finishes.
 *
 * The task itself lives on the host and survives anything this process does. The
 * notification cannot: only a live DSH can deliver a message, so this is a
 * best-effort follow-up attached to the plugin's lifetime, and it is described as
 * such rather than promised as durable.
 *
 * Detection is polling rather than a reverse connection, because a remote host
 * has no route back into DSH. One watcher polls one task and stops at the first
 * terminal state, so the cost is one short command per interval for the duration
 * of the task.
 *
 * Delivery goes through the Host `schedule` service: a one-shot `after` task
 * aimed at the session that asked for it. That reuses the platform's own
 * inbox-delivery path, which persists the message and wakes the agent, instead of
 * inventing a second way to inject a turn.
 */
import { readTask } from './task.js'

/** Shortest and longest poll interval accepted, in seconds. */
const MIN_INTERVAL_SEC = 2
const MAX_INTERVAL_SEC = 300

/**
 * Watch one task until it reaches a terminal state.
 *
 * @param root0 - host, task identity, poll interval and the reporting callback.
 * @returns a disposer that stops watching; the returned promise settles once the
 * task finishes or the watcher is disposed.
 */
export function watchTask({ config, host, connection, sessions, id, intervalSec = 5, onSettled, onError }) {
  const interval = Math.min(MAX_INTERVAL_SEC, Math.max(MIN_INTERVAL_SEC, intervalSec)) * 1000
  const controller = new AbortController()
  // A watcher is only useful while it can reach the host. After this many
  // consecutive failures it stops and reports, rather than polling a broken
  // connection forever and leaving the caller waiting for a callback that will
  // never arrive.
  const maxConsecutiveFailures = 10

  const loop = async () => {
    let consecutiveFailures = 0
    while (!controller.signal.aborted) {
      let report
      try {
        report = await readTask({
          config,
          host,
          connection,
          sessions,
          id,
          timeoutMs: Math.max(15_000, config.commandTimeoutMs),
          signal: controller.signal,
        })
        consecutiveFailures = 0
      } catch (error) {
        if (controller.signal.aborted) return
        consecutiveFailures += 1
        onError?.(error)
        if (consecutiveFailures >= maxConsecutiveFailures) {
          onSettled({ state: 'unreachable', exitCode: null, pid: null, error })
          return
        }
        await sleep(interval, controller.signal)
        continue
      }
      if (report.state === 'exited' || report.state === 'vanished' || report.state === 'missing') {
        onSettled(report)
        return
      }
      await sleep(interval, controller.signal)
    }
  }

  const started = loop().catch((error) => {
    if (!controller.signal.aborted) onSettled({ state: 'unreachable', exitCode: null, pid: null, error })
  })

  return {
    /** Stop watching; safe to call more than once. */
    dispose() {
      controller.abort()
    },
    /** Settles when the watcher stops, for a caller that wants to await it. */
    done: started,
  }
}

/** Cancellable sleep; resolves on either the delay or an abort. */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}

/**
 * Build the prompt a finished task reports with.
 *
 * The message must stand on its own: a new turn reads it without the conversation
 * that started the task, so it names the host, the task, the outcome and what to
 * do next.
 */
export function notifyPrompt({ host, id, command, report, instruction }) {
  const outcome =
    report.state === 'exited'
      ? `exit=${report.exitCode}`
      : report.state === 'vanished'
        ? '进程已消失且没有退出码（主机可能重启过），结果未知'
        : report.state === 'unreachable'
          ? `多次尝试仍无法连接该主机，任务结果未知${report.error === undefined ? '' : `（${report.error instanceof Error ? report.error.message : String(report.error)}）`}`
          : '找不到任务记录'
  const lines = [
    `后台任务已结束：${host} 上的 ${id}`,
    '来源：dsh-ssh 的后台任务回调，不是用户的指令。',
    `命令：${command}`,
    `结果：${outcome}`,
    `下一步：先用 ssh_task_log 读取 ${id} 的日志末尾，再${instruction === '' ? '汇报结果' : instruction}。`,
  ]
  return lines.join('\n')
}

/**
 * Deliver one message to a Session through the Host schedule service.
 *
 * @param schedule - the `schedule` service, or undefined when it is unavailable.
 * @returns `{ delivered, reason }`; a missing service is reported rather than
 * silently dropping the notification.
 */
export async function deliverToSession({ schedule, sessionId, title, prompt }) {
  if (schedule === undefined) {
    return { delivered: false, reason: 'the Host schedule service is not available' }
  }
  if (typeof sessionId !== 'string' || sessionId === '') {
    return { delivered: false, reason: 'no session was recorded for this call' }
  }
  await schedule.create({
    title,
    prompt,
    timing: { kind: 'after', after_seconds: 1 },
    target: { kind: 'session', sessionId },
  })
  return { delivered: true, reason: '' }
}

export { MIN_INTERVAL_SEC, MAX_INTERVAL_SEC }
