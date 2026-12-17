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

/**
 * Top-level fenced yaml blocks in CommonMark order. Bun's parser decides block structure and
 * renders children before their container, so a container callback drops every block it holds:
 * only markers of blocks at the document root survive. Other blocks and inline text are prose.
 */
function topLevelYaml(body: string): string[] {
  const blocks: string[] = []
  const rendered = Bun.markdown.render(body, {
    code(children, meta) {
      if (meta?.language !== 'yaml' && meta?.language !== 'yml') return ''
      blocks.push(children)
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
  const body = lines.slice(frontMatterEnd(lines, tokens)).join('\n')
  topLevelYaml(body).forEach((block, index) => {
    mergeBlock(tokens, block, `YAML block ${index + 1}`)
  })
  return tokens
}
