import { parseSync } from 'oxc-parser'

export type CommentLine = {
  line: number
  /** Comment content on this line with comment delimiters stripped and trimmed. */
  body: string
  /** Original source line, trimmed. */
  raw: string
}

const MARKER = /biome-ignore|@ts-expect-error|@ts-ignore/

/**
 * Comment lines of a source file that may carry a suppression. Parsing keeps markers quoted in
 * string, template and regex literals out. An unparsable file with a marker throws: it must not
 * pass as clean.
 */
export function extractCommentLines(file: string, text: string): CommentLine[] {
  if (!MARKER.test(text)) return []
  const { comments, errors } = parseSync(file, text)
  if (errors.length) throw new Error(`cannot parse ${file}: ${errors[0]?.message}`)
  const lines = text.split('\n')
  const out: CommentLine[] = []
  for (const { start, value } of comments) {
    if (!MARKER.test(value)) continue
    const first = text.slice(0, start).split('\n').length
    for (const [index, content] of value.split('\n').entries()) {
      out.push({
        line: first + index,
        // TypeScript honors `/// @ts-ignore`; `*` and spaces are block comment layout.
        body: content.replace(/^\/*[\s*]*/, '').trimEnd(),
        raw: (lines[first + index - 1] ?? '').trim(),
      })
    }
  }
  return out
}
