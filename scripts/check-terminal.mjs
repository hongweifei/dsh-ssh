/**
 * Check the sidebar terminal's presentation rules.
 *
 * The panel is the part of this plugin a reader judges it by, and its rules are
 * pure functions: events in, lines out. A change that loses a stream's output, a
 * filter that keeps the wrong lines, or a bound that stops working is caught here
 * rather than in the browser.
 *
 *   node scripts/check-terminal.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const VIEW = await import(pathToFileURL(join(ROOT, 'src/client/panel/rows.js')).href)
const LIVE = await import(pathToFileURL(join(ROOT, 'src/panel/live.js')).href)

const { rowsOf, alignRows, trimRows, splitLines, isNewer, highlightSegments, createRowReader } = VIEW
const { createLiveLog, startActivity } = LIVE

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — ${String(detail).slice(0, 240)}`}`)
  if (!ok) failures += 1
}

// --- a command, its output, and its exit line --------------------------------
{
  const start = { kind: 'start', at: Date.UTC(2026, 11, 10, 12, 0, 0), host: 'prod', tool: 'ssh_exec', detail: 'ls' }
  const rows = alignRows(rowsOf(start))
  check('a command line carries its clock', rows[0].clock !== '' && rows[0].gutterHost === 'prod', rows[0])
  check('a command line leads with its host', rows[0].lead === true, rows[0])

  const end = alignRows(rowsOf({ kind: 'end', at: Date.now(), host: 'prod', exitCode: 3, durationMs: 9, text: '' }))
  check('an exit line leads with its host', end[0].lead === true, end[0])
  check('a failing exit is marked', end[0].ok === false, end[0])
  check('its host is still known', end[0].hostOf === 'prod', end[0].hostOf)
}

// --- output lines keep the full width ---------------------------------------
{
  const rows = alignRows([
    { time: '12:00:00', host: 'prod', text: '$ ls', kind: 'cmd' },
    { time: '', host: 'prod', text: 'file', kind: 'out' },
  ])
  check('output does not repeat the host', rows[1].lead === false, rows[1])
  check('output still knows its host', rows[1].hostOf === 'prod', rows[1].hostOf)
  check('the command keeps its own clock', rows[0].clock === '12:00:00', rows[0])
  check('output has no clock of its own', rows[1].clock === '', rows[1].clock)
}

// --- a filter keeps output rows, not just command rows ----------------------
{
  const rows = alignRows([
    { time: '12:00:00', host: 'a', text: '$ one', kind: 'cmd' },
    { time: '', host: 'a', text: 'from a', kind: 'out' },
    { time: '12:00:01', host: 'b', text: '$ two', kind: 'cmd' },
    { time: '', host: 'b', text: 'from b', kind: 'out' },
  ])
  const onlyA = rows.filter((row) => row.hostOf === 'a')
  check('filtering keeps that host output', onlyA.some((row) => row.text === 'from a'), onlyA)
  check('filtering drops the other host', !onlyA.some((row) => row.text === 'from b'), onlyA)
}

// --- streaming fragments become whole lines ---------------------------------
{
  const first = splitLines('hel')
  check('an unfinished line waits', first.lines.length === 0 && first.carry === 'hel', first)
  const second = splitLines('lo\nwor', first.carry)
  check('the line completes on its newline', second.lines[0] === 'hello', second)
  check('the tail waits again', second.carry === 'wor', second)
  check('the last line completes', splitLines('ld\n', second.carry).lines[0] === 'world')
  const crlf = splitLines('a\r\nb\r\n')
  check('carriage returns are dropped', crlf.lines[0] === 'a' && crlf.lines[1] === 'b', crlf)
}

// --- a whole command renders as command, output and exit --------------------
{
  // The three parts travel as separate events, and the output is what a reader
  // looks at: dropping it would leave a stream of bare exit lines.
  const reader = createRowReader()
  const rows = reader.read([
    { kind: 'start', at: 1_000, host: 'prod', tool: 'ssh_exec', detail: 'ls' },
    { kind: 'chunk', at: 1_001, host: 'prod', call: 1, stream: 'stdout', text: 'one\ntwo\nthr' },
    { kind: 'chunk', at: 1_002, host: 'prod', call: 1, stream: 'stdout', text: 'ee\n' },
    { kind: 'end', at: 1_003, host: 'prod', call: 1, exitCode: 0, durationMs: 3, text: '' },
  ])
  const kinds = rows.map((row) => row.kind)
  check('the command line is kept', kinds.includes('cmd'), kinds)
  check('every output line is kept', rows.filter((row) => row.kind === 'out').map((row) => row.text).join(',') === 'one,two,three', rows)
  check('the exit line is kept', kinds.includes('exit'), kinds)
  check('a fragment boundary does not split a line', !rows.some((row) => row.text === 'thr'), rows)
}

// --- output arriving without a trailing newline still shows -----------------
{
  const reader = createRowReader()
  const rows = reader.read([
    { kind: 'start', at: 1_000, host: 'h', tool: 'ssh_exec', detail: 'echo' },
    { kind: 'chunk', at: 1_001, host: 'h', call: 1, stream: 'stdout', text: 'no newline' },
    { kind: 'end', at: 1_002, host: 'h', call: 1, exitCode: 0, durationMs: 1, text: '' },
  ])
  check('the unfinished tail is shown at the end', rows.some((row) => row.text === 'no newline'), rows)
}

// --- the view stays bounded -------------------------------------------------
{
  const many = Array.from({ length: 2000 }, (_, index) => ({ time: '', host: 'h', text: `line ${index}`, kind: 'out' }))
  check('the row count is capped', trimRows(many).length === 800, trimRows(many).length)
  check('the newest lines are kept', trimRows(many).at(-1).text === 'line 1999')

  const wide = Array.from({ length: 400 }, () => ({ time: '', host: 'h', text: 'x'.repeat(2000), kind: 'out' }))
  const total = trimRows(wide).reduce((sum, row) => sum + row.text.length, 0)
  check('the character total is capped', total <= 202_000, total)
  check('one huge row is still shown', trimRows([{ time: '', host: 'h', text: 'y'.repeat(5000), kind: 'out' }]).length === 1)

  const long = rowsOf({ kind: 'end', at: Date.now(), host: 'h', exitCode: 1, durationMs: 5, text: 'z'.repeat(3000) })
  const line = long.find((row) => row.kind === 'err')
  check('a long line is cut and marked', line.text.length === 2001 && line.text.endsWith('…'), line.text.length)
}

// --- what the tool reported reaches the reader ------------------------------
{
  const rows = rowsOf({ kind: 'end', at: Date.now(), host: 'h', exitCode: 0, durationMs: 1, truncated: true, signal: 'SIGKILL', text: '' })
  check('a truncated result is stated', rows.some((row) => row.text.includes('已截断')), rows)
  check('a signal is named', rows.some((row) => row.text.includes('SIGKILL')), rows)

  const stderr = Array.from({ length: 30 }, (_, index) => `e${index}`).join('\n')
  const many = rowsOf({ kind: 'end', at: Date.now(), host: 'h', exitCode: 1, durationMs: 9, text: stderr })
  check('stderr is capped', many.filter((row) => row.kind === 'err').length === 20, many.length)
  check('the rest of stderr is stated', many.some((row) => row.text.includes('另有 10 行')), many)
}

// --- the log sequence is one per event --------------------------------------
{
  const live = createLiveLog({ limit: 100 })
  const activity = startActivity(live, { host: 'h', tool: 'ssh_exec', detail: 'run' })
  activity.chunk('stdout', 'a\n')
  activity.chunk('stderr', 'b\n')
  activity.end({ exitCode: 0, stderr: '' })

  const events = live.snapshot()
  const sequences = events.map((event) => event.seq)
  check('every event has a sequence', sequences.every((value) => typeof value === 'number'), sequences)
  check('the sequences are unique', new Set(sequences).size === sequences.length, sequences)
  check('the sequences increase', sequences.every((value, index) => index === 0 || value > sequences[index - 1]), sequences)
  const startSeq = events.find((event) => event.kind === 'start').seq
  check('output points at its command', events.filter((event) => event.kind !== 'start').every((event) => event.call === startSeq), events)
}

// --- a burst cannot evict the command lines ---------------------------------
{
  const live = createLiveLog({ limit: 100 })
  const activity = startActivity(live, { host: 'h1', tool: 'ssh_exec', detail: 'find /' })
  for (let index = 0; index < 500; index += 1) activity.chunk('stdout', `line ${index}\n`)
  activity.end({ exitCode: 0, stderr: '' })

  const snapshot = live.snapshot()
  check('the command line survives', snapshot.some((event) => event.kind === 'start'), snapshot.length)
  check('the outcome survives', snapshot.some((event) => event.kind === 'end'), snapshot.length)
  check('the buffer stays bounded', snapshot.length <= 100, snapshot.length)
  check('the view opens on a command line', snapshot[0].kind === 'start', snapshot[0].kind)
  check('chunks stay within their share', snapshot.filter((event) => event.kind === 'chunk').length <= 50, snapshot.length)

  const big = createLiveLog({ limit: 10 })
  startActivity(big, { host: 'h', tool: 'ssh_exec', detail: 'dump' }).chunk('stdout', 'x'.repeat(50_000))
  const kept = big.snapshot().find((event) => event.kind === 'chunk')
  check('a huge chunk is cut down', kept.text.length < 5000, kept.text.length)
  check('the cut is stated', kept.text.includes('已截断'), kept.text.slice(-30))
}

// --- a replayed snapshot is not appended twice ------------------------------
{
  check('a first event is accepted', isNewer({ at: 0 }, { at: 500 }))
  check('an older event is refused', isNewer({ at: 1000 }, { at: 900 }) === false)
  check('the same millisecond is accepted', isNewer({ at: 1000 }, { at: 1000 }))
  check('a fresh log is accepted', isNewer({ at: 1000 }, { at: 2000, seq: 1 }))

  let watermark = { at: 700 }
  const accepted = []
  for (const event of [{ at: 300 }, { at: 400 }, { at: 800 }]) {
    if (!isNewer(watermark, event)) continue
    watermark = { at: event.at }
    accepted.push(event.at)
  }
  check('a replay adds only what is new', accepted.join(',') === '800', accepted)
}

// --- a search term is marked where it appears -------------------------------
{
  const none = highlightSegments('hello world', '')
  check('an empty search marks nothing', none.length === 1 && none[0].hit === false, none)

  const miss = highlightSegments('hello', 'zzz')
  check('a miss keeps the line whole', miss.length === 1 && miss[0].hit === false, miss)

  const one = highlightSegments('run npm test', 'npm')
  check('a hit splits the line', one.map((part) => part.text).join('') === 'run npm test', one)
  check('exactly one part is marked', one.filter((part) => part.hit).length === 1, one)
  check('the marked part is the term', one.find((part) => part.hit).text === 'npm', one)

  const many = highlightSegments('aXaXa', 'x')
  check('every occurrence is marked', many.filter((part) => part.hit).length === 2, many)
  check('matching ignores case', highlightSegments('Npm', 'npm')[0].hit === true)

  const edge = highlightSegments('npm', 'npm')
  check('a whole-line match is marked', edge.length === 1 && edge[0].hit === true, edge)
}

// --- every colour comes from a token the theme actually defines -------------
{
  // The names the Client Theme provider reports for this DSH release. A typo here
  // is invisible in source and silent at runtime, because an unknown custom
  // property simply resolves to nothing.
  const allowed = new Set([
    '--dsw-alias-bg-base',
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-bg-overlay',
    '--dsw-alias-border-l1',
    '--dsw-alias-border-l2',
    '--dsw-alias-brand-primary',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-state-idle-primary',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-warn-primary',
    '--dsw-specific-sidebar-fill',
  ])
  const sheet = readFileSync(join(ROOT, 'src/client/css.js'), 'utf8')
  const used = new Set([...sheet.matchAll(/--dsw-[a-z0-9-]+/g)].map((match) => match[0]))
  // The header comment mentions the prefix in prose.
  used.delete('--dsw-alias-')
  const unknown = [...used].filter((name) => !allowed.has(name))
  check('every custom property exists in the theme', unknown.length === 0, unknown)
}

console.log(failures === 0 ? '\nterminal checks passed' : `\n${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
