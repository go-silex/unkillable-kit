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

function openFence(line: string) {
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line)
  if (!match) return
  const [, spaces = '', marker = '', info = ''] = match
  if (marker.startsWith('`') && info.includes('`')) return
  return { marker, indent: spaces.length, yaml: /^yaml(?:\s|$)/.test(info.trim()) }
}

function fenceEnd(lines: string[], start: number, marker: string): number {
  for (let index = start; index < lines.length; index++) {
    const closing = /^ {0,3}(`+|~+)[ \t]*$/.exec(lines[index] ?? '')?.[1]
    if (closing?.startsWith(marker)) return index
  }
  return lines.length
}

function mergeFence(tokens: TokenMap, lines: string[], start: number, end: number, indent: number) {
  if (end === lines.length) throw new Error(`Unclosed YAML block at line ${start + 1}`)
  const block = lines.slice(start + 1, end)
  const strip = new RegExp(`^ {0,${indent}}`)
  mergeBlock(tokens, block.map((line) => line.replace(strip, '')).join('\n'), start + 1)
}

function rawHtmlEnd(lines: string[], start: number, tag: string): number {
  const close = new RegExp(`</${tag}\\s*>`, 'i')
  for (let index = start; index < lines.length; index++) {
    if (close.test(lines[index] ?? '')) return index
  }
  return lines.length
}

export function parseDesignTokens(source: string): TokenMap {
  const lines = source.split(/\r?\n/)
  const tokens: TokenMap = Object.create(null)
  let inComment = false
  for (let index = frontMatterEnd(lines, tokens); index < lines.length; index++) {
    const line = lines[index] ?? ''
    if (inComment || /^ {0,3}<!--/.test(line)) {
      inComment = !line.includes('-->')
      continue
    }
    const rawTag = /^ {0,3}<(pre|script|style|textarea)(?=[\s>]|$)/i.exec(line)?.[1]
    if (rawTag) {
      index = rawHtmlEnd(lines, index, rawTag)
      continue
    }
    const fence = openFence(line)
    if (!fence) continue
    const end = fenceEnd(lines, index + 1, fence.marker)
    if (fence.yaml) mergeFence(tokens, lines, index, end, fence.indent)
    index = end
  }
  return tokens
}

function tokenAt(tree: TokenMap, path: readonly string[], origin: readonly string[]): unknown {
  let value: unknown = tree
  for (const part of path) {
    if (!(isTokenMap(value) && Object.hasOwn(value, part))) {
      throw new Error(`Missing token ${path.join('.')} (from ${origin.join('.')})`)
    }
    value = value[part]
  }
  return value
}

function referenceAt(tree: TokenMap, target: readonly string[], origin: readonly string[]) {
  let match: { path: string[]; value: unknown } | undefined
  const path: string[] = []
  function search(value: unknown, index: number) {
    if (index === target.length) {
      if (match)
        throw new Error(`Ambiguous token reference ${target.join('.')} (from ${origin.join('.')})`)
      match = { path: [...path], value }
      return
    }
    if (!isTokenMap(value)) return
    let key = target[index]!
    for (let end = index + 1; end <= target.length; end++) {
      if (Object.hasOwn(value, key)) {
        path.push(key)
        search(value[key], end)
        path.pop()
      }
      if (end < target.length) key += `.${target[end]}`
    }
  }
  search(tree, 0)
  if (!match) throw new Error(`Missing token ${target.join('.')} (from ${origin.join('.')})`)
  return match
}

function referenceTarget(value: unknown, path: readonly string[]) {
  if (typeof value !== 'string' || !value.startsWith('{')) return
  const target = /^\{([^{}\s]+)\}$/.exec(value)?.[1]?.split('.')
  if (!target || target.length < 2 || target.includes('')) {
    throw new Error(`Malformed token reference at ${path.join('.')}: ${value}`)
  }
  return target
}

export function readTokenReference(
  tree: TokenMap,
  path: readonly string[],
  options: { composite?: boolean } = {},
): unknown {
  let current = path
  let value = tokenAt(tree, current, path)
  let target = referenceTarget(value, current)
  if (target) {
    const seen = new Set([JSON.stringify(current)])
    do {
      const resolved = referenceAt(tree, target, path)
      current = resolved.path
      const key = JSON.stringify(current)
      if (seen.has(key)) {
        throw new Error(`Token reference cycle at ${current.join('.')} (from ${path.join('.')})`)
      }
      seen.add(key)
      value = resolved.value
      target = referenceTarget(value, current)
    } while (target)
  }
  if (isTokenMap(value) && !options.composite) {
    throw new Error(`Token ${current.join('.')} is a group, not a scalar (from ${path.join('.')})`)
  }
  return value
}
