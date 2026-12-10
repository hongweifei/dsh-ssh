/**
 * The terminal page: what the model is doing on the remote hosts right now.
 *
 * The page reads the Host's activity stream and presents it like a terminal
 * session: a prompt line per command, the output underneath, and a dim exit line
 * when the command ends. On top of that it adds the controls a watcher wants - a
 * live indicator, a host filter, a search box, and the ability to copy or clear
 * the view.
 *
 * How a line looks lives in `rows.js`; this module decides how the lines are
 * arranged, batched and scrolled.
 */
import {
  MAX_LINES_PER_EVENT,
  alignRows,
  highlightSegments,
  isNewer,
  rowsOf,
  splitLines,
  trimRows,
} from './rows.js'

const BATCH_MS = 100
const FOLLOW_SLACK_PX = 24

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
