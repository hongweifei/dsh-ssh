/**
 * The MCP tool surface.
 *
 * The DSH plugin and the MCP server expose the same four operations. Rather
 * than reimplement them, the MCP layer instantiates the plugin's own tool
 * objects and reuses their descriptions, JSON Schemas and renderers, so a fix or
 * a new option only has to land in one place.
 *
 * Differences that stay in this adapter:
 * - DSH passes an `exec` context with an AbortSignal; MCP passes the signal for
 *   the matching request id.
 * - DSH renders a tool result with `output.render`; MCP wraps the same text
 *   blocks as JSON-RPC `content`.
 * - Tool failures become `isError: true` results instead of thrown errors.
 */
import { sshDownloadTool } from '../tools/download.js'
import { sshExecTool } from '../tools/exec.js'
import { sshHostsTool } from '../tools/hosts.js'
import {
  sshTaskLogTool,
  sshTaskRemoveTool,
  sshTaskStartTool,
  sshTaskStatusTool,
  sshTaskStopTool,
} from '../tools/tasks.js'
import { sshUploadTool } from '../tools/upload.js'
import { createTarDetector } from '../transfer.js'
import { createTaskWatcher } from '../watch.js'
import { readTask } from '../task.js'

/**
 * Hints MCP clients use to decide whether a call needs confirmation. They are
 * advisory; the tools can still change remote state.
 */
const ANNOTATIONS = {
  ssh_hosts: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  ssh_exec: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  ssh_upload: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  ssh_download: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  ssh_task_start: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  ssh_task_status: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  ssh_task_log: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  ssh_task_stop: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  ssh_task_remove: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
}

/**
 * Render the tasks that finished since the previous call.
 *
 * The block is separate from the tool's own output so a caller can tell a fresh
 * finding from the answer it asked for. Each line names the task and its outcome,
 * and says how to read the log, because the caller now needs one more call to see
 * the details.
 */
function renderFindings(findings) {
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

/**
 * @param root0 - config accessor and the shared plugin services.
 */
export function createMcpTools({ getConfig, askpass, detector, sessions, configPath }) {
  const live = undefined
  const tarDetector = createTarDetector()
  // A standalone MCP server has no Host schedule service, so it cannot wake the
  // client. It can keep checking the tasks itself and report what it found on the
  // next call; the watcher holds those findings until a caller collects them.
  const watcher = createTaskWatcher({
    readTask: async ({ host, taskId, connection, command }) => {
      const { config } = getConfig()
      const configured = config.hosts.find((entry) => entry.name === host)
      if (configured === undefined) return { state: 'missing', exitCode: null, pid: null }
      return readTask({
        config,
        host: configured,
        connection,
        sessions,
        id: taskId,
        timeoutMs: Math.max(15_000, config.commandTimeoutMs),
      })
    },
  })
  const emptyHint = [
    `No SSH hosts are configured in ${configPath}.`,
    'Add them to that JSON file (the same shape as an entry in the plugin config), for example:',
    '  {',
    '    "hosts": [',
    '      { "name": "prod", "host": "example.com", "username": "deploy",',
    '        "auth": "password", "passwordEnv": "DSH_SSH_PROD_PASSWORD" }',
    '    ]',
    '  }',
    'Then call ssh_hosts again; edits are picked up without restarting the server.',
    'Use --config or $DSH_SSH_CONFIG to point at another file.',
  ]
  const instances = [
    sshHostsTool(getConfig, detector, sessions, { emptyHint }),
    sshExecTool(getConfig, askpass, live, detector, sessions),
    sshUploadTool(getConfig, askpass, live, detector, sessions, tarDetector),
    sshDownloadTool(getConfig, askpass, live, detector, sessions, tarDetector),
    // A standalone MCP server runs outside DSH, so it has no Host services.
    // `notify` reports that it could not be armed; `watch` starts the periodic
    // check this process can run on its own.
    sshTaskStartTool(getConfig, askpass, live, detector, sessions, {
      resolveSchedule: () => undefined,
      watch: watcher,
    }),
    sshTaskStatusTool(getConfig, askpass, detector, sessions),
    sshTaskLogTool(getConfig, askpass, detector, sessions),
    sshTaskStopTool(getConfig, askpass, detector, sessions),
    sshTaskRemoveTool(getConfig, askpass, detector, sessions),
  ]
  const byName = new Map(instances.map((tool) => [tool.name, tool]))

  return {
    /** The `tools/list` payload, in a stable order. */
    list() {
      return instances.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
        annotations: ANNOTATIONS[tool.name],
      }))
    },
    /** Whether a tool exists (checked before argument validation). */
    has(name) {
      return byName.has(name)
    },
    /**
     * Run one tool and return MCP content blocks.
     * @throws when the tool does not exist; tool failures are returned as
     * `{ content, isError: true }` by {@link callSafely}.
     */
    async call(name, args, signal) {
      const tool = byName.get(name)
      if (tool === undefined) {
        const error = new Error(`Unknown tool: ${name}`)
        error.code = 'UNKNOWN_TOOL'
        throw error
      }
      const value = await tool.execute(args ?? {}, { signal })
      const rendered = tool.output?.render?.(args ?? {}, value)
      const content = Array.isArray(rendered) && rendered.length > 0
        ? rendered.map((block) => ({ type: 'text', text: String(block.text ?? '') }))
        : [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      // Tasks that finished since the previous call are reported here. A server
      // cannot start a conversation, so this is the point at which a caller can
      // learn about them: its own next call.
      const findings = watcher.drain()
      if (findings.length > 0) content.push({ type: 'text', text: renderFindings(findings) })
      return content
    },
    /**
     * Run one tool and never throw: protocol errors and tool errors both come
     * back as a text content block with `isError: true`.
     */
    async callSafely(name, args, signal) {
      try {
        return { content: await this.call(name, args, signal), isError: false }
      } catch (error) {
        if (error?.code === 'UNKNOWN_TOOL') throw error
        const message = error instanceof Error ? error.message : String(error)
        return { content: [{ type: 'text', text: message }], isError: true }
      }
    },
  }
}
