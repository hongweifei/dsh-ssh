/**
 * dsh-ssh — remote command execution and file transfer for DeepSeek Harness.
 *
 * Design notes
 * - Zero runtime dependencies beyond the config schema: the transport is the
 *   system OpenSSH client (`ssh`, `scp`), so the plugin runs on Linux, macOS and
 *   Windows 10+ with nothing installed, and it inherits the user's keys,
 *   ssh-agent and `~/.ssh/config` entries.
 * - Hosts are a whitelist: every call names an alias declared in this plugin's
 *   config, so no other destination can be reached through these tools.
 * - Password / key-passphrase authentication uses `SSH_ASKPASS` together with
 *   `SSH_ASKPASS_REQUIRE=force` (OpenSSH 8.4+). The secret only ever travels in
 *   the child process environment - never in argv, never in a tool result.
 *
 * Module layout
 *   src/config.js      raw config -> normalized hosts (+ warnings)
 *   src/process.js     OpenSSH client process plumbing: bounded, cancellable
 *   src/connection.js  credentials and the SSH_ASKPASS helper
 *   src/openssh.js     ssh/scp argument construction and host lookup
 *   src/settings.js    Config schema rendered by the Harness settings panel
 *   src/live.js        in-memory activity log feeding the live panel
 *   src/route.js       same-origin SSE endpoint for the live panel
 *   src/tools/*.js     one file per model-facing tool
 */
import { createAskpass } from './src/ssh/connection.js'
import { readConfig } from './src/config/file.js'
import { createOsDetector } from './src/ssh/detect.js'
import { createLiveLog } from './src/panel/live.js'
import { liveRoute } from './src/panel/route.js'
import { createSessionManager } from './src/ssh/session.js'
import { createTarDetector } from './src/ssh/transfer.js'
import { createTaskWatcher } from './src/tasks/watch.js'
import { withFindings } from './src/tools/support/findings.js'
import { readTask } from './src/tasks/task.js'
import { sshDownloadTool } from './src/tools/download.js'
import { sshExecTool } from './src/tools/exec.js'
import { sshHostsTool } from './src/tools/hosts.js'
import { sshUploadTool } from './src/tools/upload.js'
import {
  sshTaskLogTool,
  sshTaskRemoveTool,
  sshTaskStartTool,
  sshTaskStatusTool,
  sshTaskStopTool,
} from './src/tools/tasks.js'
import { Config } from './src/config/settings.js'

/** Cordis plugin name. */
export const name = 'dsh-ssh'

/** Services required to register the remote tools. */
export const inject = ['tools']

/**
 * Config schema: the Harness settings form and the profile YAML are two views of
 * the same row config, validated by this schema.
 */
export { Config }

/**
 * Register the SSH tools for this profile.
 * @param ctx - Cordis context carrying the tool registry.
 * @param raw - plugin config from the profile patch layer.
 */
export function apply(ctx, raw) {
  // Every config field is volatile, so the settings panel can change hosts while
  // the plugin runs. Tools therefore read the live config per call instead of
  // capturing it here.
  const getConfig = () => readConfig(raw)
  const askpass = createAskpass(() => getConfig().config.askpassPath)
  const live = createLiveLog()
  const detector = createOsDetector()
  const sessions = createSessionManager({ getConfig })
  // One tar probe per host per process, shared by both transfer directions.
  const tarDetector = createTarDetector()
  // Watchers that report a finished task back to the session that started it.
  // They live as long as the plugin, so a reload stops polling every host.
  const watchers = new Set()
  const track = (watcher) => {
    watchers.add(watcher)
    void watcher.done.finally(() => watchers.delete(watcher))
  }
  // The periodic checker behind the `watch` parameter. It is the same registry the
  // MCP server uses, so the parameter means one thing in both entry points: the
  // findings appear on the next tool result rather than starting a turn.
  const taskWatcher = createTaskWatcher({
    readTask: async ({ host, taskId, connection }) => {
      const { config } = getConfig()
      const configured = config.hosts.find((entry) => entry.name === host)
      if (configured === undefined) return { state: 'missing', exitCode: null, pid: null }
      return readTask({
        config,
        host: configured,
        connection,
        id: taskId,
        timeoutMs: Math.max(15_000, config.commandTimeoutMs),
      })
    },
  })
  ctx.effect(() => askpass.cleanup)
  ctx.effect(() => () => sessions.closeAll())
  ctx.effect(() => () => {
    taskWatcher.dispose()
    for (const watcher of watchers) watcher.dispose()
    watchers.clear()
  })
  // A session in the middle of a turn cannot be handed a message: a queued
  // reminder waits until the turn ends, and by then the work has moved on. Ask
  // the live Session instead, and let a running one learn about the task from its
  // next tool result.
  const isSessionRunning = (sessionId) => {
    const live = ctx.get('sessions')?.get(sessionId)
    if (live === undefined) return false
    const boundary = ctx.get('agents')?.turnBoundaryOf(live)
    if (boundary === undefined) return false
    return boundary.openTurnStartSeq !== null
  }
  ctx.effect(() => {
    // Findings ride along with every SSH tool result, so a running turn reports a
    // finished task on whatever it asks for next.
    const register = (definition) => ctx.tools.register(withFindings(definition, () => taskWatcher.drain()))
    const disposers = [
      register(sshHostsTool(getConfig, detector, sessions)),
      register(sshExecTool(getConfig, askpass, live, detector, sessions)),
      register(sshUploadTool(getConfig, askpass, live, detector, sessions, tarDetector)),
      register(sshDownloadTool(getConfig, askpass, live, detector, sessions, tarDetector)),
      register(
        sshTaskStartTool(getConfig, askpass, live, detector, {
          // Resolved per call: the service may activate after this registration,
          // and a value captured here would stay undefined for the whole run.
          resolveSchedule: () => ctx.get('schedule'),
          watch: taskWatcher,
          isSessionRunning,
          reportFinding: (entry, report) => taskWatcher.report(entry, report),
          track,
        }),
      ),
      register(sshTaskStatusTool(getConfig, askpass, detector)),
      register(sshTaskLogTool(getConfig, askpass, detector)),
      register(sshTaskStopTool(getConfig, askpass, detector)),
      register(sshTaskRemoveTool(getConfig, askpass, detector)),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  })
  // The live panel needs the web carrier; the tools themselves do not.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register(liveRoute(live)))
  })
}
