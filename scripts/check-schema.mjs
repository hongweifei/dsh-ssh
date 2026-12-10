/**
 * Validate every tool schema against the subset DSH enforces.
 *
 * DSH refuses a plugin whose tool schema steps outside its supported JSON Schema
 * subset, and the refusal is total: the plugin does not activate and all of its
 * tools disappear from the session. A type array (`type: ['integer', 'null']`) is
 * one such violation; a nullable object declared beside `properties` is another,
 * because `properties` and `oneOf` cannot coexist.
 *
 * Run this before restarting DSH with a changed tool schema:
 *
 *   node scripts/check-schema.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Types DSH accepts in a schema node. */
const ALLOWED_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null', 'object', 'array', 'json'])

/** Keywords DSH walks; anything else is rejected. */
const KEYWORDS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const'])

/** Keywords that only make sense together with `type` or `oneOf`. */
const ONE_OF_SIBLINGS = ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const']

/** Annotations that carry no schema meaning and are always allowed. */
const ANNOTATIONS = new Set(['description', 'title'])

/**
 * Check one schema node and everything below it.
 * @param node - the schema value.
 * @param path - readable location used in messages.
 * @param violations - collected problems.
 */
function checkSchemaNode(node, path, violations) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    violations.push(`${path} must be a schema object`)
    return
  }
  for (const key of Object.keys(node)) {
    if (KEYWORDS.has(key)) continue
    if (ANNOTATIONS.has(key)) {
      if (typeof node[key] !== 'string') violations.push(`${path}.${key} must be a string`)
      continue
    }
    violations.push(`${path}.${key} is not a supported keyword`)
  }

  const hasType = Object.hasOwn(node, 'type')
  const hasOneOf = Object.hasOwn(node, 'oneOf')
  if (hasType && hasOneOf) {
    violations.push(`${path} cannot declare both type and oneOf`)
    return
  }
  if (!hasType && !hasOneOf) {
    for (const key of ONE_OF_SIBLINGS) {
      if (Object.hasOwn(node, key)) violations.push(`${path}.${key} requires type or oneOf`)
    }
    return
  }
  if (hasOneOf) {
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) {
      violations.push(`${path}.oneOf must be an array of at least two schemas`)
      return
    }
    node.oneOf.forEach((branch, index) => checkSchemaNode(branch, `${path}.oneOf[${index}]`, violations))
    return
  }
  if (typeof node.type !== 'string' || !ALLOWED_TYPES.has(node.type)) {
    violations.push(
      Array.isArray(node.type)
        ? `${path}.type must be a single type string (type arrays are not supported)`
        : `${path}.type must be one of ${[...ALLOWED_TYPES].join('/')}`,
    )
    return
  }

  if (node.type === 'object' && Object.hasOwn(node, 'properties')) {
    if (node.properties === null || typeof node.properties !== 'object' || Array.isArray(node.properties)) {
      violations.push(`${path}.properties must be an object`)
    } else {
      for (const [name, child] of Object.entries(node.properties)) {
        checkSchemaNode(child, `${path}.properties.${name}`, violations)
      }
    }
  }
  if (Object.hasOwn(node, 'required')) {
    if (!Array.isArray(node.required)) violations.push(`${path}.required must be an array`)
    else {
      for (const name of node.required) {
        if (!Object.hasOwn(node.properties ?? {}, name)) {
          violations.push(`${path}.required names "${name}", which is not a property`)
        }
      }
    }
  }
  if (node.type === 'array' && Object.hasOwn(node, 'items')) {
    checkSchemaNode(node.items, `${path}.items`, violations)
  }
  if (Object.hasOwn(node, 'enum') && !Array.isArray(node.enum)) {
    violations.push(`${path}.enum must be an array`)
  }
}

/** Build the tool definitions the plugin registers, without a Cordis context. */
async function buildDefinitions() {
  const configPath = process.argv[2] ?? join(ROOT, 'config.example.json')
  const raw = JSON.parse(readFileSync(configPath, 'utf8'))
  const { readConfig } = await import(pathToFileURL(join(ROOT, 'src/config/file.js')).href)
  const { createAskpass } = await import(pathToFileURL(join(ROOT, 'src/ssh/connection.js')).href)
  const { createOsDetector } = await import(pathToFileURL(join(ROOT, 'src/ssh/detect.js')).href)
  const { createSessionManager } = await import(pathToFileURL(join(ROOT, 'src/ssh/session.js')).href)
  const { createTarDetector } = await import(pathToFileURL(join(ROOT, 'src/ssh/transfer.js')).href)
  const { createTaskWatcher } = await import(pathToFileURL(join(ROOT, 'src/tasks/watch.js')).href)
  const { readTask } = await import(pathToFileURL(join(ROOT, 'src/tasks/task.js')).href)
  const { sshHostsTool } = await import(pathToFileURL(join(ROOT, 'src/tools/hosts.js')).href)
  const { sshExecTool } = await import(pathToFileURL(join(ROOT, 'src/tools/exec.js')).href)
  const { sshUploadTool } = await import(pathToFileURL(join(ROOT, 'src/tools/upload.js')).href)
  const { sshDownloadTool } = await import(pathToFileURL(join(ROOT, 'src/tools/download.js')).href)
  const tasks = await import(pathToFileURL(join(ROOT, 'src/tools/tasks.js')).href)

  const getConfig = () => readConfig(raw)
  const askpass = createAskpass(() => getConfig().config.askpassPath)
  const detector = createOsDetector()
  const sessions = createSessionManager({ getConfig })
  const tarDetector = createTarDetector()
  const taskWatcher = createTaskWatcher({
    readTask: async ({ host, taskId, connection }) => {
      const { config } = getConfig()
      const configured = config.hosts.find((entry) => entry.name === host)
      if (configured === undefined) return { state: 'missing', exitCode: null, pid: null }
      return readTask({ config, host: configured, connection, id: taskId, timeoutMs: 20_000 })
    },
  })

  const definitions = [
    sshHostsTool(getConfig, detector, sessions, { drainFindings: () => taskWatcher.drain() }),
    sshExecTool(getConfig, askpass, undefined, detector, sessions),
    sshUploadTool(getConfig, askpass, undefined, detector, sessions, tarDetector),
    sshDownloadTool(getConfig, askpass, undefined, detector, sessions, tarDetector),
    tasks.sshTaskStartTool(getConfig, askpass, undefined, detector, {
      resolveSchedule: () => undefined,
      watch: taskWatcher,
    }),
    tasks.sshTaskStatusTool(getConfig, askpass, detector),
    tasks.sshTaskLogTool(getConfig, askpass, detector),
    tasks.sshTaskStopTool(getConfig, askpass, detector),
    tasks.sshTaskRemoveTool(getConfig, askpass, detector),
  ]
  return { definitions, taskWatcher }
}

const { definitions, taskWatcher } = await buildDefinitions()
let failures = 0
for (const definition of definitions) {
  const violations = []
  checkSchemaNode(definition.parameters, `${definition.name}.input`, violations)
  checkSchemaNode(definition.output.schema, `${definition.name}.output`, violations)
  if (violations.length === 0) {
    console.log(`ok   ${definition.name}`)
    continue
  }
  failures += 1
  console.log(`FAIL ${definition.name}`)
  for (const violation of violations) console.log(`     ${violation}`)
}
taskWatcher.dispose()
console.log(failures === 0 ? '\nevery schema is inside the subset DSH accepts' : `\n${failures} tool(s) would block the plugin from loading`)
process.exit(failures === 0 ? 0 : 1)
