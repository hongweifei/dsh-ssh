/**
 * What an activity event looks like as terminal lines.
 *
 * Everything here is pure: an event in, rows out. That is deliberate, because the
 * rules that matter — how a streamed fragment becomes a whole line, what a search
 * marks, how the view stays bounded — are the rules worth checking without a
 * browser.
 */

/** How many lines the view keeps. */
const MAX_ROWS = 800

/** Longest text the view keeps, in characters, across all rows. */
const MAX_CHARS = 200_000

/** Longest single displayed line; a longer one is shortened and marked. */
const MAX_LINE_CHARS = 2_000

/** How many lines one event may add, so one burst cannot swamp the view. */
const MAX_LINES_PER_EVENT = 200

/** How long events are collected before one render, in milliseconds. */

/** Distance from the bottom, in pixels, still counted as following along. */

/** A clock reading without a locale, so the column keeps one width. */
function clockOf(at) {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`
}

/** One output line, shortened when it is longer than the view keeps. */
function lineRow(text, kind, host) {
  const shown = text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}…` : text
  return { time: '', host: host ?? '', text: shown, kind }
}

/**
 * Split streamed text into whole lines, keeping the unfinished tail for later.
 *
 * A read boundary falls anywhere, including mid-line. Emitting the tail as its
 * own row would split one logical line into several, so it waits for the rest.
 *
 * @param text - the fragment that arrived.
 * @param carry - the unfinished tail of the previous fragment.
 * @returns the complete lines and the new tail.
 */
export function splitLines(text, carry = '') {
  const parts = `${carry}${text}`.split('\n')
  const nextCarry = parts.pop() ?? ''
  return { lines: parts.map((line) => line.replace(/\r$/, '')), carry: nextCarry.replace(/\r/g, '') }
}

/**
 * Turn one structural event into terminal lines.
 *
 * Output lines travel through {@link splitLines} instead, because only they can
 * be split across reads.
 *
 * @returns a list of row descriptors, each `{ time, host, text, kind, ok }`.
 */
export function rowsOf(event) {
  const time = clockOf(event.at)
  const host = String(event.host ?? 'remote')
  if (event.kind === 'start') {
    const tool = String(event.tool ?? '')
    const verb = tool === 'ssh_upload' ? 'scp ▸ ' : tool === 'ssh_download' ? 'scp ◂ ' : ''
    return [{ time, host, text: `$ ${verb}${String(event.detail ?? '')}`, kind: 'cmd' }]
  }
  if (event.kind === 'end') {
    const ok = event.failed !== true && event.exitCode === 0
    const status = event.failed === true
      ? 'failed'
      : `exit ${event.exitCode}${event.timedOut === true ? ' (timeout)' : ''}`
    const rows = [{ time, host, text: `↳ ${status} · ${event.durationMs}ms`, kind: 'exit', ok }]
    if (event.truncated === true) {
      rows.push({ time: '', host, text: '注意：输出超过上限，工具结果中已截断', kind: 'note' })
    }
    if (typeof event.signal === 'string' && event.signal !== '') {
      rows.push({ time: '', host, text: `信号：${event.signal}`, kind: 'note' })
    }
    const text = typeof event.text === 'string' ? event.text : ''
    if (text !== '') {
      const lines = text.split('\n')
      for (const line of lines.slice(0, 20)) rows.push(lineRow(line, 'err', host))
      if (lines.length > 20) {
        rows.push({ time: '', host, text: `… stderr 另有 ${lines.length - 20} 行未显示，完整内容在工具结果里`, kind: 'note' })
      }
    }
    return rows
  }
  return []
}

/**
 * Work out what each line shows and which host it belongs to.
 *
 * Every line keeps the same left column so the view reads as one stream: the
 * clock occupies a fixed narrow column, present on a command and its exit line
 * and blank elsewhere, and the text starts at the same place on every row. The
 * host is not a column of its own; it opens the command line it belongs to, which
 * leaves the rest of the width to the output.
 *
 * @returns rows carrying `clock` (what the column shows), `lead` (whether the
 * host opens the line) and `hostOf` (the host this line came from, for filtering).
 */
export function alignRows(rows) {
  let host = ''
  return rows.map((row) => {
    if (row.host !== '') host = row.host
    const lead = row.kind === 'cmd' || row.kind === 'exit'
    return {
      ...row,
      clock: row.time,
      lead,
      gutterHost: lead ? row.host : '',
      hostOf: host,
    }
  })
}

/**
 * Turn a stream of activity events into terminal rows.
 *
 * Output arrives in fragments that can break anywhere, so the reader keeps one
 * unfinished tail per stream across batches. A command that ends mid-line still
 * ends with a line worth showing, which is why the tail is flushed on `end`.
 *
 * @returns a reader whose `read` turns one batch of events into rows.
 */
export function createRowReader() {
  /** Unfinished tail per command and stream, until its next fragment or its end. */
  const carries = new Map()

  return {
    /**
     * @param events - events in the order they arrived.
     * @returns the rows those events add, oldest first.
     */
    read(events) {
      const added = []
      for (const event of events) {
        if (event.kind === 'chunk') {
          const key = `${event.call ?? ''}\u0000${event.stream ?? 'out'}`
          const { lines, carry } = splitLines(String(event.text ?? ''), carries.get(key) ?? '')
          carries.set(key, carry)
          const kind = event.stream === 'stderr' ? 'err' : 'out'
          const shown = lines.slice(0, MAX_LINES_PER_EVENT)
          for (const line of shown) added.push(lineRow(line, kind, event.host))
          if (lines.length > shown.length) {
            added.push({
              time: '',
              host: String(event.host ?? ''),
              text: `…（此段还有 ${lines.length - shown.length} 行未显示）`,
              kind: 'note',
            })
          }
          continue
        }
        if (event.kind === 'end') {
          for (const [key, carry] of carries) {
            if (carry === '' || !key.startsWith(`${event.call ?? ''}\u0000`)) continue
            added.push(lineRow(carry, 'out', event.host))
            carries.delete(key)
          }
        }
        added.push(...rowsOf(event))
      }
      return added
    },
  }
}

/**
 * Drop the oldest rows until the view is within both limits.
 *
 * The row count alone is not enough: a few thousand very long lines cost more
 * than the browser can lay out smoothly, so total characters are bounded too.
 */
export function trimRows(rows) {
  let total = 0
  let keep = 0
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    total += rows[index].text.length
    if (keep > 0 && total > MAX_CHARS) break
    keep += 1
    if (keep >= MAX_ROWS) break
  }
  return keep >= rows.length ? rows : rows.slice(rows.length - keep)
}

/**
 * Whether an event is past the watermark of what has already been shown.
 *
 * A reconnect replays the retained snapshot, which must not be appended twice,
 * and a plugin reload starts a fresh log whose events must still be shown. The
 * event time separates the two: a replay repeats times at or before the
 * watermark, while anything newly produced is later.
 *
 * @param seen - `{ at }` of the newest event accepted so far.
 * @param event - the candidate event.
 */
export function isNewer(seen, event) {
  if (typeof event.at !== 'number') return true
  return event.at >= seen.at
}

/**
 * Split one line into the parts a search matched and the parts it did not.
 *
 * Matching is case-insensitive and every occurrence is marked, so a term that
 * appears several times in a long line shows each one instead of only the first.
 *
 * @param text - the line as displayed.
 * @param needle - the search term, already trimmed; empty means no search.
 * @returns segments in order, each `{ text, hit }`.
 */
export function highlightSegments(text, needle) {
  if (needle === '') return [{ text, hit: false }]
  const target = needle.toLowerCase()
  const lower = text.toLowerCase()
  const parts = []
  let from = 0
  for (;;) {
    const at = lower.indexOf(target, from)
    if (at < 0) break
    if (at > from) parts.push({ text: text.slice(from, at), hit: false })
    parts.push({ text: text.slice(at, at + target.length), hit: true })
    from = at + target.length
  }
  if (parts.length === 0) return [{ text, hit: false }]
  if (from < text.length) parts.push({ text: text.slice(from), hit: false })
  return parts
}

/**
 * The terminal page component.
 * @param jsx - the JSX factory.
 * @param jsxs - the JSX factory for multiple children.
 * @param react - the React runtime.
 */

export { MAX_ROWS, MAX_CHARS, MAX_LINE_CHARS, MAX_LINES_PER_EVENT }
