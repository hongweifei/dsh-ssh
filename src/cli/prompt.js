/**
 * Terminal prompts.
 *
 * One readline interface is created for the whole process and questions are
 * answered from a line queue. That matters for piped input: `printf 'a\nb\n' |
 * node src/entries/cli.js add` buffers every line, and a fresh interface per question would
 * drop the rest. It also keeps a TTY session predictable, because readline keeps
 * reading ahead while the previous answer is being handled.
 *
 * Callers decide whether prompting is acceptable at all: a command that needs a
 * value it cannot get from flags passes `required: true`, which fails instead of
 * writing an empty host when input has run out.
 */
import { createInterface } from 'node:readline'

/** The single reader for this process. */
let reader
/** Lines that arrived before anyone asked for them. */
const queue = []
/** Pending consumers, oldest first. */
const waiters = []
/** Set once stdin reached EOF. */
let eof = false

function ensureReader() {
  if (reader !== undefined) return reader
  reader = createInterface({ input: process.stdin, terminal: process.stdin.isTTY === true })
  reader.on('line', (line) => {
    const waiter = waiters.shift()
    if (waiter !== undefined) waiter(line)
    else queue.push(line)
  })
  reader.on('close', () => {
    eof = true
    while (waiters.length > 0) waiters.shift()('')
  })
  return reader
}

/** Take the next input line, or '' at end of input. */
function nextLine() {
  ensureReader()
  if (queue.length > 0) return Promise.resolve(queue.shift())
  if (eof) return Promise.resolve('')
  return new Promise((resolve) => waiters.push(resolve))
}

/** A failure the caller should report instead of continuing. */
function missing(label) {
  const error = new Error(`缺少必填项「${label}」：交互运行时请按提示输入，脚本里请用命令行参数提供`)
  error.missing = true
  return error
}

/**
 * Ask one question and return the trimmed answer.
 * @param question - prompt text, usually ending in a space or colon.
 * @param options - `default` for an empty answer; `required` rejects an empty
 * one, and `label` names the field in that error.
 */
export async function askLine(question, options = {}) {
  const { default: fallback, required = false, label = question.trim() } = options
  if (process.stdin.isTTY === true) process.stdout.write(question)
  const answer = (await nextLine()).trim()
  if (answer === '') {
    if (required) throw missing(label)
    return fallback ?? ''
  }
  return answer
}

/**
 * Ask for a secret without echoing it.
 *
 * On a TTY readline is paused and raw mode is used, so the value never reaches
 * the screen. With redirected input there is nothing to hide, so it is a normal
 * line read.
 */
export async function askHidden(question, options = {}) {
  const { required = false, label = '密码' } = options
  if (process.stdin.isTTY !== true) {
    const answer = (await nextLine()).trim()
    if (answer === '' && required) throw missing(label)
    return answer
  }
  ensureReader()
  reader.pause()
  const stdin = process.stdin
  const stdout = process.stdout
  stdout.write(question)
  stdin.setRawMode(true)
  stdin.resume()
  stdin.setEncoding('utf8')
  try {
    return await new Promise((resolve, reject) => {
      let value = ''
      const onData = (chunk) => {
        for (const char of chunk) {
          if (char === '\r' || char === '\n') {
            finish()
            stdout.write('\n')
            if (value === '' && required) reject(missing(label))
            else resolve(value)
            return
          }
          if (char === '\u0003') {
            finish()
            stdout.write('\n')
            const error = new Error('已取消')
            error.cancelled = true
            reject(error)
            return
          }
          if (char === '\u007f' || char === '\b') {
            if (value.length > 0) {
              value = value.slice(0, -1)
              stdout.write('\b \b')
            }
            continue
          }
          if (char === '\u0016') continue // Ctrl+V: paste without echo
          value += char
          stdout.write('*')
        }
      }
      const finish = () => {
        stdin.setRawMode(false)
        stdin.removeListener('data', onData)
        stdin.pause()
        reader.resume()
      }
      stdin.on('data', onData)
    })
  } catch (error) {
    reader.resume()
    throw error
  }
}

/** Ask a yes/no question; the default decides an empty answer. */
export async function askConfirm(question, defaultValue = false) {
  const hint = defaultValue ? '[Y/n]' : '[y/N]'
  const answer = (await askLine(`${question} ${hint} `)).toLowerCase()
  if (answer === '') return defaultValue
  return answer === 'y' || answer === 'yes'
}

/** Close the shared reader, so the process can exit promptly. */
export function closePrompts() {
  if (reader !== undefined) {
    reader.close()
    reader = undefined
  }
}
