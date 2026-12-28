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

export type TokenMap = Record<string, unknown>

function mergeBlock(tokens: TokenMap, source: string, context: string) {
  for (const [key, value] of Object.entries(parseBlock(source, context))) {
    if (Object.hasOwn(tokens, key)) throw new Error(`${context}: duplicate top-level key ${key}`)
    tokens[key] = value
  }
}

/** Source lines split like CommonMark (CRLF, LF or a bare CR): the only line-break definition. */
class SourceLines {
  readonly lines: string[]

  constructor(readonly source: string) {
    this.lines = source.split(/\r\n|\r|\n/)
  }

  /**
   * Exact text of lines [from, to), each without up to `indent` leading spaces, as CommonMark
   * removes a fence's indentation. A line keeps its break, read as LF, only if the source had one.
   */
  text(from: number, to: number, indent = 0): string {
    const last = this.lines.length - 1
    let text = ''
    for (let index = from; index < Math.min(to, last + 1); index++) {
      const line = this.lines[index] ?? ''
      let start = 0
      while (start < indent && line[start] === ' ') start++
      text += line.slice(start) + (index < last ? '\n' : '')
    }
    return text
  }
}

function frontMatterEnd(source: SourceLines, tokens: TokenMap): number {
  if (source.lines[0] !== '---') return 0
  const end = source.lines.indexOf('---', 1)
  if (end === -1) throw new Error('Unclosed YAML front matter at line 1')
  mergeBlock(tokens, source.text(1, end), 'YAML front matter at line 1')
  return end + 1
}

// The Markdown parser replaces NUL with U+FFFD, so a NUL-delimited marker never comes from text.
const marker = '\0'
const dropped = () => ''
const unlocated = 'unlocated'
const yamlOpener = /^([ ]*)(.*?(?:`{3,}|~{3,})[ \t]*)(yaml|yml)(?=[ \t]|$)/

/** A tag prefix absent from the Document, so no author-written info word can carry it. */
function freshTag(source: string): string {
  let tag = 'kit-line-'
  while (source.includes(tag)) tag = `${tag}x`
  return tag
}

/**
 * Top-level fenced yaml blocks in CommonMark order, read from the source. Bun's parser decides
 * block structure and renders children before their container, so a container callback drops
 * every block it holds: only markers of blocks at the document root survive. The rendered text
 * normalizes code whitespace (leading tabs become spaces) and gives no positions, so it only
 * locates a block: the extractor tags each yaml opening line in its info word, and the YAML is
 * the exact source slice between that line and the closing fence.
 */
function topLevelYaml(source: SourceLines, start: number): string[] {
  const tag = freshTag(source.source)
  const tagged = new Set<number>()
  const body = source.lines
    .slice(start)
    .map((line, offset) =>
      line.replace(yamlOpener, (_match, indent: string, fence: string, word: string) => {
        tagged.add(start + offset)
        return `${indent}${fence}${word}-${tag}${start + offset}`
      }),
    )
    .join('\n')
  const lineTag = new RegExp(`^(?:yaml|yml)-${tag}(\\d+)$`)
  const blocks: string[] = []
  const rendered = Bun.markdown.render(body, {
    code(children, meta) {
      const language = meta?.language ?? ''
      const opener = Number(lineTag.exec(language)?.[1] ?? Number.NaN)
      if (!tagged.delete(opener)) {
        // A yaml block the extractor did not tag fails closed if it reaches the document root.
        const yaml = language === 'yaml' || language === 'yml' || !Number.isNaN(opener)
        return yaml ? `${marker}${unlocated}${marker}` : ''
      }
      const first = opener + 1
      const indent = /^ */.exec(source.lines[opener] ?? '')?.[0].length ?? 0
      blocks.push(source.text(first, first + children.split('\n').length - 1, indent))
      return `${marker}${blocks.length - 1}${marker}`
    },
    list: dropped,
    blockquote: dropped,
    table: dropped,
    html: dropped,
    paragraph: dropped,
    heading: dropped,
    hr: dropped,
  })
  return rendered
    .split(marker)
    .filter((_part, index) => index % 2 === 1)
    .map((index) => {
      if (index === unlocated) throw new Error('A top-level YAML block could not be located')
      return blocks[Number(index)] ?? ''
    })
}

/** Extract YAML front matter, then the fenced yaml blocks at the Markdown document root. */
export function parseDesignTokens(source: string): TokenMap {
  const lines = new SourceLines(source)
  const tokens: TokenMap = Object.create(null)
  topLevelYaml(lines, frontMatterEnd(lines, tokens)).forEach((block, index) => {
    mergeBlock(tokens, block, `YAML block ${index + 1}`)
  })
  return tokens
}
