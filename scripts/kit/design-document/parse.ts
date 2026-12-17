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

function mergeBlock(tokens: TokenMap, source: string, context: string) {
  for (const [key, value] of Object.entries(parseBlock(source, context))) {
    if (Object.hasOwn(tokens, key)) throw new Error(`${context}: duplicate top-level key ${key}`)
    tokens[key] = value
  }
}

function frontMatterEnd(lines: string[], tokens: TokenMap): number {
  if (lines[0] !== '---') return 0
  const end = lines.indexOf('---', 1)
  if (end === -1) throw new Error('Unclosed YAML front matter at line 1')
  mergeBlock(tokens, lines.slice(1, end).join('\n'), 'YAML front matter at line 1')
  return end + 1
}

// The Markdown parser replaces NUL with U+FFFD, so a NUL-delimited marker never comes from text.
const marker = '\0'
const dropped = () => ''
const yamlOpener = /^([ ]*)(.*?(?:`{3,}|~{3,})[ \t]*)(yaml|yml)(?=[ \t]|$)/
const lineTag = /^(?:yaml|yml)-L(\d+)$/

/**
 * Top-level fenced yaml blocks in CommonMark order, read from the source lines. Bun's parser
 * decides block structure and renders children before their container, so a container callback
 * drops every block it holds: only markers of blocks at the document root survive. The rendered
 * text normalizes code whitespace (leading tabs become spaces), so it only locates a block: each
 * yaml info word carries its source line, and the YAML is the source lines it spans.
 */
function topLevelYaml(lines: readonly string[], start: number): string[] {
  const body = lines
    .slice(start)
    .map((line, offset) => line.replace(yamlOpener, `$1$2$3-L${start + offset}`))
    .join('\n')
  const blocks: string[] = []
  const rendered = Bun.markdown.render(body, {
    code(children, meta) {
      const opener = Number(lineTag.exec(meta?.language ?? '')?.[1] ?? Number.NaN)
      if (Number.isNaN(opener)) return ''
      const count = children.split('\n').length - 1
      // CommonMark removes up to the opening fence's indentation from each content line.
      const indent = new RegExp(`^ {0,${/^ */.exec(lines[opener] ?? '')?.[0].length ?? 0}}`)
      const source = lines.slice(opener + 1, opener + 1 + count)
      blocks.push(source.map((line) => line.replace(indent, '')).join('\n'))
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
    .map((index) => blocks[Number(index)] ?? '')
}

/** Extract YAML front matter, then the fenced yaml blocks at the Markdown document root. */
export function parseDesignTokens(source: string): TokenMap {
  const lines = source.split(/\r?\n/)
  const tokens: TokenMap = Object.create(null)
  topLevelYaml(lines, frontMatterEnd(lines, tokens)).forEach((block, index) => {
    mergeBlock(tokens, block, `YAML block ${index + 1}`)
  })
  return tokens
}
