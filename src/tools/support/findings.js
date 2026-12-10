/**
 * Report finished background tasks on every tool result.
 *
 * A task that ends while its Session is mid-turn cannot start a new turn, and a
 * message queued for it would only arrive after the work already under way. The
 * settlement therefore rides along with whatever the agent asks for next: the
 * findings are appended to that call's own output, so the turn learns about the
 * task without being interrupted and without a second conversation.
 *
 * Draining at render time makes the report arrive once, on whichever call comes
 * first, and through every SSH tool rather than only the one that lists hosts.
 */
import { renderFindings } from '../../tasks/watch.js'
import { textBlock } from './definition.js'

/**
 * Wrap one tool definition so its result carries any pending findings.
 *
 * @param definition - the tool definition to wrap.
 * @param drain - removes the pending findings and returns them.
 * @returns the wrapped definition; the value and schema are untouched, because the
 * findings are presentation joined to the result rather than part of the value.
 */
export function withFindings(definition, drain) {
  const render = definition.output?.render
  return {
    ...definition,
    output: {
      ...definition.output,
      render: (args, value) => {
        const blocks = render === undefined ? [] : render(args, value)
        const findings = drain()
        if (findings.length === 0) return blocks
        return [...blocks, ...textBlock(renderFindings(findings))]
      },
    },
  }
}
