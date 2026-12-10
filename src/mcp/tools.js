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
import { createTarDetector } from '../ssh/transfer.js'
import { createTaskWatcher } from '../tasks/watch.js'
import { withFindings } from '../tools/support/findings.js'
import { readTask } from '../tasks/task.js'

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
 * Build the tool registry for one MCP server instance.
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
  // A standalone server cannot start a conversation, so a finished task is
  // reported with the caller's own next result rather than in a turn of its own.
  const carryFindings = (definition) => withFindings(definition, () => watcher.drain())
  const instances = [
    carryFindings(sshHostsTool(getConfig, detector, sessions, { emptyHint })),
    carryFindings(sshExecTool(getConfig, askpass, live, detector, sessions)),
    carryFindings(sshUploadTool(getConfig, askpass, live, detector, sessions, tarDetector)),
    carryFindings(sshDownloadTool(getConfig, askpass, live, detector, sessions, tarDetector)),
    // A standalone MCP server runs outside DSH, so it has no Host services.
    // `notify` reports that it could not be armed; `watch` starts the periodic
    // check this process can run on its own.
    carryFindings(
      sshTaskStartTool(getConfig, askpass, live, detector, {
        resolveSchedule: () => undefined,
        watch: watcher,
      }),
    ),
    carryFindings(sshTaskStatusTool(getConfig, askpass, detector)),
    carryFindings(sshTaskLogTool(getConfig, askpass, detector)),
    carryFindings(sshTaskStopTool(getConfig, askpass, detector)),
    carryFindings(sshTaskRemoveTool(getConfig, askpass, detector)),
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
      return Array.isArray(rendered) && rendered.length > 0
        ? rendered.map((block) => ({ type: 'text', text: String(block.text ?? '') }))
        : [{ type: 'text', text: JSON.stringify(value, null, 2) }]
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
