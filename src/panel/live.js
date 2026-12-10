/**
 * In-memory live activity log for the sidebar terminal view.
 *
 * Every SSH call the tools start appends a `start` event, streams output chunks
 * while it runs, and appends an `end` event with the exit code. The log is a
 * bounded ring buffer owned by the plugin instance: it is presentation state, not
 * session truth, so it may be dropped on reload without losing anything durable.
 */

/** Events kept for late subscribers and reconnects. */
const DEFAULT_LIMIT = 400

/**
 * Share of the buffer that one command's output may occupy.
 *
 * A single command can stream thousands of chunks. Without a per-command bound
 * they evict the `start` and `end` events that give every other command its
 * context, and the panel then opens on a fragment with no command line above it.
 */
const CHUNK_SHARE = 0.5

/**
 * Create one bounded, subscribable activity log.
 * @param root0 - options.
 * @param root0.limit - maximum retained events (oldest dropped first).
 */
export function createLiveLog({ limit = DEFAULT_LIMIT } = {}) {
  const events = []
  const listeners = new Set()
  let seq = 0

  /**
   * Drop the oldest chunk.
   *
   * Trimming prefers output over structure: a missing chunk costs a few lines of
   * scrollback, while a missing `start` costs the command that produced them.
   *
   * @returns whether a chunk was dropped.
   */
  function dropOldestChunk() {
    const index = events.findIndex((event) => event.kind === 'chunk')
    if (index < 0) return false
    events.splice(index, 1)
    return true
  }

  /**
   * Append one event and fan it out to subscribers.
   *
   * The log sequence is assigned last so it wins over any field of the same name
   * carried by the event. A command's own identity travels as `call`, because the
   * two numbering schemes answer different questions and a shared name made every
   * event of one command look like the same log position.
   */
  function push(event) {
    const entry = { at: Date.now(), ...event, seq: (seq += 1) }
    events.push(entry)
    const chunkBudget = Math.max(1, Math.floor(limit * CHUNK_SHARE))
    if (event.kind === 'chunk') {
      // Keep one command's stream from monopolizing the retained window.
      let chunks = events.reduce((count, item) => count + (item.kind === 'chunk' ? 1 : 0), 0)
      while (chunks > chunkBudget) {
        if (!dropOldestChunk()) break
        chunks -= 1
      }
    }
    while (events.length > limit) {
      if (!dropOldestChunk()) events.shift()
    }
    for (const listener of listeners) {
      try {
        listener(entry)
      } catch {
        /* a broken subscriber must not break the tool call */
      }
    }
    return entry
  }

  return {
    push,
    /** Every retained event, oldest first. */
    snapshot: () => events.slice(),
    /** Subscribe to new events; returns the disposer. */
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    /** Sequence number of the most recent event. */
    get seq() {
      return seq
    },
  }
}

/**
 * Longest single chunk kept for the viewer.
 *
 * A command may emit tens of kilobytes in one read. The viewer exists to show
 * what is happening, not to be the record — the tool result keeps the full output
 * — so an outsized chunk is shortened and marked rather than shipped whole.
 */
const MAX_CHUNK_TEXT = 4000

/**
 * One tool call's view of the activity log: a start event, streamed chunks, and
 * a final event carrying the outcome.
 * @param live - the plugin's activity log (may be undefined in headless setups).
 * @param detail - what the call is doing: host, tool name and a short label.
 */
export function startActivity(live, { host, tool, detail }) {
  const startedAt = Date.now()
  let call
  if (live !== undefined) {
    call = live.push({ kind: 'start', host, tool, detail }).seq
  }
  return {
    chunk(stream, text) {
      if (live === undefined || text === '') return
      const shown = text.length > MAX_CHUNK_TEXT
        ? `${text.slice(0, MAX_CHUNK_TEXT)}\n…（输出较长，此段已截断）\n`
        : text
      live.push({ kind: 'chunk', host, tool, detail, call, stream, text: shown })
    },
    end(result) {
      if (live === undefined) return
      live.push({
        kind: 'end',
        host,
        tool,
        detail,
        call,
        exitCode: result?.exitCode,
        timedOut: result?.timedOut === true,
        signal: result?.signal ?? '',
        truncated: result?.truncatedStdout === true || result?.truncatedStderr === true,
        durationMs: Date.now() - startedAt,
        // stderr is useful context in the viewer even when the call succeeded.
        text: (result?.stderr ?? '').trim().slice(0, 2000),
      })
    },
    fail(error) {
      if (live === undefined) return
      live.push({
        kind: 'end',
        host,
        tool,
        detail,
        call,
        exitCode: null,
        failed: true,
        durationMs: Date.now() - startedAt,
        text: error instanceof Error ? error.message : String(error),
      })
    },
  }
}
