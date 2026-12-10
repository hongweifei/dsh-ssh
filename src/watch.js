/**
 * Watching background tasks on a schedule, independent of any client.
 *
 * This exists because an MCP server cannot start a conversation. The protocol
 * lets a server answer a call and send log notifications; it has no way to wake
 * a client, and the delivery paths DSH uses for a Host plugin (`schedule`) are
 * unavailable outside DSH. So the scheduler does the half it can do alone: it
 * keeps checking the tasks and records what it found, and every later tool call
 * reports the pending findings.
 *
 * The result is that a caller is told "this finished while you were away" on its
 * next call, instead of being interrupted at the moment it finished. That is a
 * real limitation of the transport, and it is reported as such rather than
 * dressed up as a notification.
 *
 * Findings survive only as long as this process: they are for the next call,
 * while the task itself remains readable on the host through `ssh_task_status`.
 */

/** Shortest and longest watch interval accepted, in seconds. */
const MIN_INTERVAL_SEC = 5
const MAX_INTERVAL_SEC = 3600

/** Cap on retained findings, so a long-lived server cannot grow without bound. */
const MAX_FINDINGS = 50

/**
 * Create the watcher registry: one poll loop per watched task, plus the findings
 * that have not yet been reported to a caller.
 *
 * @param root0 - the task reader and the clock functions, injected for testing.
 */
export function createTaskWatcher({ readTask, now = () => Date.now() }) {
  /** id → { host, taskId, connection, command, instruction, intervalSec, timer, finished } */
  const watches = new Map()
  /** Findings not yet handed to a caller, oldest first. */
  const pending = []
  let disposed = false

  /** Keep the newest findings and drop the oldest beyond the cap. */
  function trim() {
    if (pending.length > MAX_FINDINGS) pending.splice(0, pending.length - MAX_FINDINGS)
  }

  /** Record one settlement for the next caller. */
  function record(entry, report) {
    pending.push({
      host: entry.host,
      taskId: entry.taskId,
      command: entry.command,
      instruction: entry.instruction,
      state: report.state,
      exitCode: report.exitCode ?? null,
      at: now(),
    })
    trim()
  }

  /** Poll one watch until it settles, then stop. */
  async function poll(key) {
    const entry = watches.get(key)
    if (entry === undefined || disposed) return
    try {
      const report = await readTask(entry)
      if (report.state === 'exited' || report.state === 'vanished' || report.state === 'missing') {
        watches.delete(key)
        record(entry, report)
        return
      }
    } catch {
      // A poll failure is transient by assumption: the task is still on the host,
      // and the next interval retries. The watch is not abandoned on one error.
    }
    if (disposed) return
    entry.timer = setTimeout(() => void poll(key), entry.intervalSec * 1000)
    entry.timer.unref?.()
  }

  return {
    /**
     * Start watching one task.
     *
     * Repeated registration of the same host and task replaces the earlier watch,
     * so a caller that asks twice does not produce two findings.
     */
    watch(entry) {
      if (disposed) return { watching: false, reason: 'the watcher has been stopped' }
      const key = `${entry.host}\0${entry.taskId}`
      const existing = watches.get(key)
      if (existing !== undefined) {
        return { watching: true, reason: 'already watching this task' }
      }
      const intervalSec = Math.min(MAX_INTERVAL_SEC, Math.max(MIN_INTERVAL_SEC, entry.intervalSec ?? 30))
      const watch = { ...entry, intervalSec, timer: undefined }
      watches.set(key, watch)
      watch.timer = setTimeout(() => void poll(key), intervalSec * 1000)
      watch.timer.unref?.()
      return { watching: true, reason: '' }
    },

    /** Stop watching one task without recording a finding. */
    unwatch(host, taskId) {
      const key = `${host}\0${taskId}`
      const watch = watches.get(key)
      if (watch === undefined) return false
      clearTimeout(watch.timer)
      watches.delete(key)
      return true
    },

    /**
     * Record a task the caller already knows finished.
     *
     * The `notify` path settles a task itself, so it reports the settlement here
     * instead of starting a second poll loop over a task it has already observed.
     */
    report(entry, report) {
      if (disposed) return
      record({ host: entry.host, taskId: entry.taskId, command: entry.command, instruction: entry.instruction }, report)
    },

    /** Findings recorded since the last drain, and forget them. */
    drain() {
      const found = pending.splice(0, pending.length)
      return found
    },

    /** Findings without clearing them, for an inspection call. */
    peek() {
      return pending.slice()
    },

    /** Which tasks are being watched, for an inspection call. */
    watching() {
      return [...watches.values()].map((watch) => ({
        host: watch.host,
        taskId: watch.taskId,
        intervalSec: watch.intervalSec,
      }))
    },

    /** Stop every loop; a stopped watcher records nothing more. */
    dispose() {
      disposed = true
      for (const watch of watches.values()) clearTimeout(watch.timer)
      watches.clear()
    },
  }
}

/**
 * Render the tasks that finished since the previous call.
 *
 * The block stands apart from a tool's own output, so a caller can tell a fresh
 * finding from the answer it asked for. Each line names the task and its outcome
 * and says how to read the log, because seeing the details takes one more call.
 */
export function renderFindings(findings) {
  const lines = ['--- 后台任务已完成 ---']
  for (const finding of findings) {
    const outcome =
      finding.state === 'exited'
        ? `exit=${finding.exitCode}`
        : finding.state === 'vanished'
          ? '进程已消失且没有退出码，结果未知'
          : '任务记录已不存在'
    lines.push(`${finding.host} / ${finding.taskId}：${outcome}`)
    if (finding.command !== '') lines.push(`  命令：${finding.command}`)
    if (finding.instruction !== '') lines.push(`  待办：${finding.instruction}`)
    lines.push(`  用 ssh_task_log 读取 ${finding.taskId} 的日志`)
  }
  return lines.join('\n')
}

export { MIN_INTERVAL_SEC, MAX_INTERVAL_SEC, MAX_FINDINGS }
