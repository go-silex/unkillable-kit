import { isScalar, parseDocument, visit } from 'yaml'

export function isTokenMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseBlock(source: string, context: string): Record<string, unknown> {
  const document = parseDocument(source, {
    uniqueKeys: true,
    version: '1.2',
    schema: 'core',
    merge: false,
    resolveKnownTags: false,
  })
  const problem = document.errors[0] ?? document.warnings[0]
  if (problem) throw new Error(`${context}: invalid YAML: ${problem.message}`)
  visit(document, {
    Alias() {
      throw new Error(`${context}: YAML aliases are not supported`)
    },
    Pair(_index, pair) {
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string') {
        throw new Error(`${context}: YAML mapping keys must be strings`)
      }
      if (pair.key.value === '<<') throw new Error(`${context}: YAML merge keys are not supported`)
    },
  })
  const value: unknown = document.toJS({ maxAliasCount: 0 })
  if (!isTokenMap(value)) throw new Error(`${context}: expected one YAML mapping`)
  return value
}

type TokenMap = Record<string, unknown>

function mergeBlock(tokens: TokenMap, source: string, line: number) {
  const context = `YAML block at line ${line}`
  for (const [key, value] of Object.entries(parseBlock(source, context))) {
    if (Object.hasOwn(tokens, key)) throw new Error(`${context}: duplicate top-level key ${key}`)
    tokens[key] = value
  }
}

function frontMatterEnd(lines: string[], tokens: TokenMap): number {
  if (lines[0] !== '---') return 0
  const end = lines.indexOf('---', 1)
  if (end === -1) throw new Error('Unclosed YAML front matter at line 1')
  mergeBlock(tokens, lines.slice(1, end).join('\n'), 1)
  return end + 1
}

// Only a fence in column 0 is a top-level block: indented fences may belong to a list item, so
// they and their content are prose. Both are still skipped to their closing fence.
function openFence(line: string) {
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line)
  if (!match) return
  const [, spaces = '', marker = '', info = ''] = match
  if (marker.startsWith('`') && info.includes('`')) return
  return { marker, tokens: spaces === '' && /^yaml(?:\s|$)/.test(info.trim()) }
}

function fenceEnd(lines: string[], start: number, marker: string): number {
  for (let index = start; index < lines.length; index++) {
    const closing = /^ {0,3}(`+|~+)[ \t]*$/.exec(lines[index] ?? '')?.[1]
    if (closing?.startsWith(marker)) return index
  }
  return lines.length
}

function mergeFence(tokens: TokenMap, lines: string[], start: number, end: number) {
  if (end === lines.length) throw new Error(`Unclosed YAML block at line ${start + 1}`)
  mergeBlock(tokens, lines.slice(start + 1, end).join('\n'), start + 1)
}

const blockTags =
  'address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|' +
  'dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|' +
  'header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|' +
  'param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul'
const attribute = `\\s+[A-Za-z_:][\\w.:-]*(?:\\s*=\\s*(?:[^\\s"'=<>\`]+|'[^']*'|"[^"]*"))?`
const rawTags = /^(?:pre|script|style|textarea)$/i
const blankLine = /^[ \t]*$/
// Headings, thematic breaks and setext underlines end a paragraph, like blank lines.
const paragraphEnd = /^ {0,3}(?:#{1,6}(?:\s|$)|([-*_])(?:[ \t]*\1){2,}[ \t]*$|=+[ \t]*$)/

// CommonMark HTML block starts (types 1-6) with their end conditions; null ends at a blank line.
const htmlBlocks: readonly [start: RegExp, end: RegExp | null][] = [
  [/^ {0,3}<(?:pre|script|style|textarea)(?:[\s>]|$)/i, /<\/(?:pre|script|style|textarea)>/i],
  [/^ {0,3}<!--/, /-->/],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<![A-Za-z]/, />/],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
  [new RegExp(`^ {0,3}</?(?:${blockTags})(?:[\\s>]|/>|$)`, 'i'), null],
]
// Type 7: one complete open or closing tag alone on its line; it cannot interrupt a paragraph.
const htmlTag = new RegExp(
  `^ {0,3}(?:<([A-Za-z][A-Za-z0-9-]*)(?:${attribute})*\\s*/?>|</([A-Za-z][A-Za-z0-9-]*)\\s*>)[ \\t]*$`,
)

function htmlBlockEnd(lines: string[], start: number, paragraph: boolean): number | undefined {
  const line = lines[start] ?? ''
  let end = htmlBlocks.find(([open]) => open.test(line))?.[1]
  if (end === undefined) {
    const tag = htmlTag.exec(line)
    if (paragraph || !tag || rawTags.test(tag[1] ?? tag[2] ?? '')) return
    end = null
  }
  for (let index = start; index < lines.length; index++) {
    const current = lines[index] ?? ''
    if (end ? end.test(current) : blankLine.test(current)) return index
  }
  return lines.length
}

// Last line of an HTML block or fence starting at `start`, merging a top-level yaml fence.
function blockEnd(tokens: TokenMap, lines: string[], start: number, paragraph: boolean) {
  const html = htmlBlockEnd(lines, start, paragraph)
  if (html !== undefined) return html
  const fence = openFence(lines[start] ?? '')
  if (!fence) return
  const end = fenceEnd(lines, start + 1, fence.marker)
  if (fence.tokens) mergeFence(tokens, lines, start, end)
  return end
}

/**
 * Extract front matter and top-level fenced yaml blocks. Raw HTML blocks, other fences,
 * indented code and fences indented by one to three spaces (list items included) are prose.
 */
export function parseDesignTokens(source: string): TokenMap {
  const lines = source.split(/\r?\n/)
  const tokens: TokenMap = Object.create(null)
  let paragraph = false
  for (let index = frontMatterEnd(lines, tokens); index < lines.length; index++) {
    const line = lines[index] ?? ''
    const end = blockEnd(tokens, lines, index, paragraph)
    if (end !== undefined) {
      index = end
      paragraph = false
    } else if (paragraph || !/^(?: {4}|\t)/.test(line)) {
      // Indented code outside a paragraph leaves it closed; other text opens or continues one.
      paragraph = !(blankLine.test(line) || paragraphEnd.test(line))
    }
  }
  return tokens
}
