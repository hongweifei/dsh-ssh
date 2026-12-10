/**
 * One place that assembles the model-facing tools.
 *
 * Both entry points expose the same nine tools: the DSH plugin and the standalone
 * MCP server. They differ only in what they can wire up — a standalone server has
 * no Host services, so it cannot deliver a message into a Session — not in which
 * tools exist. Keeping the list here means the two cannot drift apart, and a tool
 * added once is available in both.
 */
import { sshDownloadTool } from './download.js'
import { sshExecTool } from './exec.js'
import { sshHostsTool } from './hosts.js'
import { sshUploadTool } from './upload.js'
import { sshTaskLogTool } from './task/log.js'
import { sshTaskRemoveTool } from './task/remove.js'
import { sshTaskStartTool } from './task/start.js'
import { sshTaskStatusTool } from './task/status.js'
import { sshTaskStopTool } from './task/stop.js'

/**
 * Build every SSH tool with the services of one entry point.
 *
 * @param options.getConfig - reads the live config on every call.
 * @param options.askpass - the askpass helper used for password authentication.
 * @param options.detector - per-host operating system detection.
 * @param options.sessions - the persistent shell registry.
 * @param options.live - the activity log behind the sidebar panel, when there is one.
 * @param options.tarDetector - the shared tar probe behind both transfers.
 * @param options.taskWatcher - the periodic checker behind the `watch` parameter.
 * @param options.emptyHint - guidance shown when no host is configured.
 * @param options.schedule - resolves the Host schedule service per call, when the
 * entry point can deliver a message into a Session.
 * @param options.isSessionRunning - whether a Session is mid-turn.
 * @param options.reportFinding - records a settlement for the next tool result.
 * @param options.track - keeps a callback watcher alive with the plugin.
 * @returns the tool definitions, in the order they are presented.
 */
export function createSshTools(options) {
  const { getConfig, askpass, detector, sessions, live, tarDetector, taskWatcher } = options
  return [
    sshHostsTool(getConfig, detector, sessions, { emptyHint: options.emptyHint }),
    sshExecTool(getConfig, askpass, live, detector, sessions),
    sshUploadTool(getConfig, askpass, live, detector, sessions, tarDetector),
    sshDownloadTool(getConfig, askpass, live, detector, sessions, tarDetector),
    sshTaskStartTool(getConfig, askpass, live, detector, {
      resolveSchedule: options.schedule,
      watch: taskWatcher,
      isSessionRunning: options.isSessionRunning,
      reportFinding: options.reportFinding,
      track: options.track,
    }),
    sshTaskStatusTool(getConfig, askpass, detector),
    sshTaskLogTool(getConfig, askpass, detector),
    sshTaskStopTool(getConfig, askpass, detector),
    sshTaskRemoveTool(getConfig, askpass, detector),
  ]
}
