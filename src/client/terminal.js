/**
 * The terminal page: what the model is doing on the remote hosts right now.
 *
 * The page reads the Host's activity stream and presents it like a terminal
 * session: a prompt line per command, the output underneath, and a dim exit line
 * when the command ends. On top of that it adds the controls a watcher wants - a
 * live indicator, a host filter, a search box, and the ability to copy or clear
 * the view.
 *
 * Output arrives as fast as the command produces it, in arbitrary fragments, so
 * the page buffers fragments into whole lines, batches renders, and caps both the
 * number of rows and their total size. Without those bounds a single verbose
 * command makes the panel unusable, which is the opposite of its purpose.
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
const BATCH_MS = 100

/** Distance from the bottom, in pixels, still counted as following along. */
const FOLLOW_SLACK_PX = 24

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
export function createTerminalPage(jsx, jsxs, react) {
  return function SshTerminal(props) {
    const [rows, setRows] = react.useState(
      props.events === undefined ? [] : trimRows(props.events.flatMap(rowsOf)),
    )
    const [state, setState] = react.useState(props.events === undefined ? 'connecting' : 'live')
    const [filter, setFilter] = react.useState('')
    const [query, setQuery] = react.useState('')
    const [follow, setFollow] = react.useState(true)
    const [fresh, setFresh] = react.useState(0)
    // How many rows have ever been added, so the view can say when the oldest ones
    // have scrolled out instead of silently beginning mid-stream.
    const [seen, setSeen] = react.useState(0)
    const [clearedAt, setClearedAt] = react.useState(0)
    const [copied, setCopied] = react.useState('')
    const bodyRef = react.useRef(null)
    // The stream replays its retained snapshot on every reconnect, so what has
    // already been shown is skipped by position: the sequence number and the
    // timestamp together, because a reconnect repeats both while a live event
    // always carries a later time.
    const lastSeenRef = react.useRef({ at: 0 })
    // Set while a clear is in flight, so events older than it stay hidden.
    const clearedRef = react.useRef(0)

    react.useEffect(() => {
      clearedRef.current = clearedAt
    }, [clearedAt])

    react.useEffect(() => {
      if (typeof EventSource === 'undefined') {
        setState('unsupported')
        return undefined
      }
      // Events arrive as fast as the command produces output. Collecting them for
      // a short window turns a burst into one render instead of one per fragment.
      const gathered = []
      const carries = new Map()
      let timer = 0
      const flush = () => {
        timer = 0
        if (gathered.length === 0) return
        const events = gathered.splice(0, gathered.length)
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
            // A command that ends mid-line still ends with a line to show.
            for (const [key, carry] of carries) {
              if (carry === '' || !key.startsWith(`${event.call ?? ''}\u0000`)) continue
              added.push(lineRow(carry, 'out', event.host))
              carries.delete(key)
            }
          }
          added.push(...rowsOf(event))
        }
        if (added.length === 0) return
        setRows((previous) => trimRows(previous.concat(added)))
        setSeen((count) => count + added.length)
        setFresh((count) => count + added.length)
      }
      const source = new EventSource('/plugins/dsh-ssh/live')
      source.onopen = () => setState('live')
      source.onerror = () => setState('closed')
      source.onmessage = (message) => {
        let event
        try {
          event = JSON.parse(message.data)
        } catch {
          return
        }
        if (!isNewer(lastSeenRef.current, event)) return
        if (typeof event.at === 'number') lastSeenRef.current = { at: event.at }
        if (clearedRef.current > 0 && typeof event.at === 'number' && event.at <= clearedRef.current) return
        gathered.push(event)
        if (timer === 0) timer = setTimeout(flush, BATCH_MS)
      }
      return () => {
        clearTimeout(timer)
        // Whatever arrived since the last render is still worth showing.
        flush()
        source.close()
      }
    }, [])

    react.useEffect(() => {
      const body = bodyRef.current
      if (body !== null && follow) body.scrollTop = body.scrollHeight
    }, [rows, follow])

    const onScroll = () => {
      const body = bodyRef.current
      if (body === null) return
      const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight <= FOLLOW_SLACK_PX
      setFollow(atBottom)
      if (atBottom) setFresh(0)
    }

    const allRows = alignRows(rows)
    const hosts = Array.from(new Set(allRows.map((row) => row.hostOf).filter(Boolean))).sort()
    const needle = query.trim().toLowerCase()
    const visible = allRows.filter((row) => {
      if (filter !== '' && row.hostOf !== filter) return false
      if (needle !== '' && !row.text.toLowerCase().includes(needle)) return false
      return true
    })
    const failures = visible.filter((row) => row.kind === 'exit' && row.ok === false).length
    const matches = needle === ''
      ? 0
      : visible.reduce((count, row) => count + highlightSegments(row.text, needle).filter((part) => part.hit).length, 0)

    const copyAll = () => {
      const text = visible
        .map((row) => [row.clock, row.lead ? row.gutterHost : '', row.text].filter((part) => part !== '').join('  '))
        .join('\n')
      const done = navigator.clipboard?.writeText(text)
      if (done === undefined) {
        setCopied('复制失败')
        return
      }
      done.then(
        () => setCopied(`已复制 ${visible.length} 行`),
        () => setCopied('复制失败'),
      )
    }

    const clear = () => {
      setRows([])
      setSeen(0)
      setFresh(0)
      setClearedAt(Date.now())
    }

    const resetFilters = () => {
      setFilter('')
      setQuery('')
    }

    const emptyText =
      rows.length > 0
        ? '没有符合当前筛选条件的行。'
        : clearedAt > 0
          ? '已清空视图。最近的活动仍保留在服务端，刷新页面后会重新显示。'
          : '等待 SSH 活动…\n模型调用 ssh_exec / ssh_upload / ssh_download 时，这里会像真实终端一样逐行显示命令与输出。'

    return jsxs('section', {
      className: 'dssTerm',
      children: [
        jsxs('header', {
          className: 'dssTermBar',
          children: [
            jsx('span', { className: 'dssDot', 'data-state': state, 'aria-hidden': 'true' }),
            jsx('span', {
              className: 'dssTermCount',
              role: 'status',
              children:
                state === 'live'
                  ? '实时'
                  : state === 'closed'
                    ? '已断开，浏览器会自动重连'
                    : state === 'unsupported'
                      ? '此浏览器不支持实时流'
                      : '连接中…',
            }),
            jsx('span', { className: 'dssTermCount', children: `· ${visible.length} 行` }),
            needle === '' ? null : jsx('span', { className: 'dssTermCount', children: `· ${matches} 处匹配` }),
            failures > 0 ? jsx('span', { className: 'dssTermCount', children: `· ${failures} 条失败` }) : null,
            copied !== '' ? jsx('span', { className: 'dssTermCount', role: 'status', children: `· ${copied}` }) : null,
            jsxs('div', {
              className: 'dssTermTools',
              children: [
                jsx('select', {
                  className: 'dssInput',
                  style: { width: 'auto' },
                  value: filter,
                  disabled: hosts.length === 0,
                  'aria-label': '按主机筛选',
                  onChange: (event) => setFilter(event.target.value),
                  children: [
                    jsx('option', { value: '', children: '全部主机' }),
                    ...hosts.map((host) => jsx('option', { value: host, children: host }, host)),
                  ],
                }),
                jsx('input', {
                  className: 'dssInput',
                  style: { width: '140px' },
                  type: 'search',
                  value: query,
                  placeholder: '搜索输出',
                  'aria-label': '搜索终端输出',
                  onChange: (event) => setQuery(event.target.value),
                }),
                jsx('button', {
                  type: 'button',
                  className: 'dssBtn',
                  'aria-pressed': follow ? 'true' : 'false',
                  onClick: () => {
                    setFollow(true)
                    setFresh(0)
                    const body = bodyRef.current
                    if (body !== null) body.scrollTop = body.scrollHeight
                  },
                  children: '跟随最新',
                }),
                jsx('button', {
                  type: 'button',
                  className: 'dssBtn',
                  disabled: visible.length === 0,
                  onClick: copyAll,
                  children: '复制',
                }),
                jsx('button', {
                  type: 'button',
                  className: 'dssBtn',
                  disabled: rows.length === 0,
                  onClick: clear,
                  children: '清空视图',
                }),
              ],
            }),
          ],
        }),
        !follow && fresh > 0
          ? jsx('button', {
              type: 'button',
              className: 'dssJump',
              onClick: () => {
                setFollow(true)
                setFresh(0)
                const body = bodyRef.current
                if (body !== null) body.scrollTop = body.scrollHeight
              },
              children: `↓ ${fresh} 行新内容`,
            })
          : null,
        jsx('div', {
          className: 'dssTermBody',
          ref: bodyRef,
          tabIndex: 0,
          role: 'region',
          'aria-label': '终端输出',
          onScroll,
          children: [
            // The view keeps a bounded scrollback, so it says where it begins
            // rather than pretending the first visible line is the first line.
            seen > rows.length
              ? jsx('p', { className: 'dssDropped', key: 'dropped', children: `… 更早的 ${seen - rows.length} 行已滚出视图` })
              : null,
            visible.length === 0
              ? jsxs('div', {
                  className: 'dssTermEmpty',
                  key: 'empty',
                  children: [
                    jsx('p', { className: 'dssTermEmptyText', children: emptyText }),
                    rows.length > 0
                      ? jsx('button', {
                          type: 'button',
                          className: 'dssBtn',
                          onClick: resetFilters,
                          children: '清除筛选条件',
                        })
                      : null,
                  ],
                })
              : visible.map((row, index) =>
                  jsx(
                    'p',
                    {
                      className: 'dssLine',
                      key: index,
                      children: [
                        jsx('span', { className: 'dssTime', children: row.clock }),
                        jsxs('span', {
                          className: 'dssBody',
                          children: [
                            row.lead && row.gutterHost !== ''
                              ? jsx('span', { className: 'dssTermHost', title: row.gutterHost, children: row.gutterHost })
                              : null,
                            jsx('span', {
                              className:
                                row.kind === 'cmd'
                                  ? 'dssCmd'
                                  : row.kind === 'err'
                                    ? 'dssErr'
                                    : row.kind === 'exit'
                                      ? 'dssExit'
                                      : row.kind === 'note'
                                        ? 'dssNote'
                                        : 'dssOut',
                              'data-ok': row.kind === 'exit' ? String(row.ok !== false) : undefined,
                              children: needle === ''
                                ? row.text
                                : highlightSegments(row.text, needle).map((part, at) =>
                                    part.hit
                                      ? jsx('mark', { className: 'dssMark', children: part.text }, at)
                                      : part.text,
                                  ),
                            }),
                          ],
                        }),
                      ],
                    },
                  )
                ),
          ],
        }),
      ],
    })
  }
}
