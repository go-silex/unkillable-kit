export type CommentLine = {
  line: number
  /** Comment content on this line with comment delimiters stripped and trimmed. */
  body: string
  /** Original source line, trimmed. */
  raw: string
}

const REGEX_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'else',
  'do',
])

const REGEX_AFTER_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '=',
  '!',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
])

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || ch === '_' || ch === '$'
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return isIdentStart(ch) || (code >= 48 && code <= 57)
}

function scanString(text: string, start: number, quote: string): number {
  let i = start + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      if (text[i + 1] === '\n') return i + 1
      i += 2
      continue
    }
    if (ch === '\n') return i
    if (ch === quote) return i + 1
    i++
  }
  return i
}

function scanRegex(text: string, start: number): number {
  let i = start + 1
  let inClass = false
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      if (text[i + 1] === '\n') return i + 1
      i += 2
      continue
    }
    if (ch === '\n') return i
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) return i + 1
    i++
  }
  return i
}

function scanTemplateChunk(
  text: string,
  start: number,
): { next: number; newlines: number; enteredExpr: boolean } {
  let i = start
  let newlines = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      if (text[i + 1] === '\n') newlines++
      i += 2
      continue
    }
    if (ch === '\n') {
      newlines++
      i++
      continue
    }
    if (ch === '`') return { next: i + 1, newlines, enteredExpr: false }
    if (ch === '$' && text[i + 1] === '{') return { next: i + 2, newlines, enteredExpr: true }
    i++
  }
  return { next: i, newlines, enteredExpr: false }
}

function scanLineComment(
  text: string,
  start: number,
  line: number,
  lines: string[],
  out: CommentLine[],
): number {
  let end = text.indexOf('\n', start + 2)
  if (end < 0) end = text.length
  const body = text
    .slice(start + 2, end)
    .replace(/^\/+/, '')
    .trim()
  if (body) out.push({ line, body, raw: (lines[line - 1] ?? '').trim() })
  return end
}

function scanBlockComment(
  text: string,
  start: number,
  line: number,
  lines: string[],
  out: CommentLine[],
): { next: number; newlines: number } {
  const close = text.indexOf('*/', start + 2)
  const end = close < 0 ? text.length : close
  const parts = text.slice(start + 2, end).split(/\r?\n/)
  for (let k = 0; k < parts.length; k++) {
    const body = (parts[k] ?? '').replace(/^\s*\*+/, '').trim()
    if (body) out.push({ line: line + k, body, raw: (lines[line + k - 1] ?? '').trim() })
  }
  return { next: close < 0 ? text.length : close + 2, newlines: parts.length - 1 }
}

function scanIdent(text: string, start: number): { next: number; word: string } {
  let i = start + 1
  while (i < text.length && isIdentPart(text[i] ?? '')) i++
  return { next: i, word: text.slice(start, i) }
}

type ScanState = {
  i: number
  line: number
  regexAllowed: boolean
  templateDepths: number[]
}

function stepTemplateClose(text: string, state: ScanState): boolean {
  const top = state.templateDepths.at(-1)
  if (top === undefined) return false
  if (top > 0) {
    state.templateDepths[state.templateDepths.length - 1] = top - 1
    state.i++
    state.regexAllowed = false
    return true
  }
  state.templateDepths.pop()
  const chunk = scanTemplateChunk(text, state.i + 1)
  state.i = chunk.next
  state.line += chunk.newlines
  if (chunk.enteredExpr) {
    state.templateDepths.push(0)
    state.regexAllowed = true
  } else {
    state.regexAllowed = false
  }
  return true
}

function stepSlash(text: string, state: ScanState, lines: string[], out: CommentLine[]): void {
  const next = text[state.i + 1]
  if (next === '/') {
    state.i = scanLineComment(text, state.i, state.line, lines, out)
    return
  }
  if (next === '*') {
    const block = scanBlockComment(text, state.i, state.line, lines, out)
    state.i = block.next
    state.line += block.newlines
    return
  }
  if (state.regexAllowed) {
    state.i = scanRegex(text, state.i)
    state.regexAllowed = false
    return
  }
  state.i++
  state.regexAllowed = true
}

function stepTemplateOpen(text: string, state: ScanState): void {
  const chunk = scanTemplateChunk(text, state.i + 1)
  state.i = chunk.next
  state.line += chunk.newlines
  if (chunk.enteredExpr) {
    state.templateDepths.push(0)
    state.regexAllowed = true
  } else {
    state.regexAllowed = false
  }
}

function stepOpenBrace(state: ScanState): void {
  if (state.templateDepths.length > 0) {
    state.templateDepths[state.templateDepths.length - 1] = (state.templateDepths.at(-1) ?? 0) + 1
  }
  state.i++
  state.regexAllowed = true
}

function stepToken(text: string, state: ScanState, lines: string[], out: CommentLine[]): void {
  const ch = text[state.i] ?? ''
  if (ch === '\n') {
    state.line++
    state.i++
    return
  }
  if (ch === ' ' || ch === '\t' || ch === '\r') {
    state.i++
    return
  }
  if (ch === '/') {
    stepSlash(text, state, lines, out)
    return
  }
  if (ch === "'" || ch === '"') {
    state.i = scanString(text, state.i, ch)
    state.regexAllowed = false
    return
  }
  if (ch === '`') {
    stepTemplateOpen(text, state)
    return
  }
  if (ch === '{') {
    stepOpenBrace(state)
    return
  }
  if (ch === '}' && stepTemplateClose(text, state)) return
  if (isIdentStart(ch)) {
    const ident = scanIdent(text, state.i)
    state.i = ident.next
    state.regexAllowed = REGEX_KEYWORDS.has(ident.word)
    return
  }
  state.i++
  state.regexAllowed = REGEX_AFTER_PUNCT.has(ch)
}

/** Extract real JS/TS comment lines, ignoring string, template and regex literals. */
export function extractCommentLines(text: string): CommentLine[] {
  const lines = text.split(/\r?\n/)
  const out: CommentLine[] = []
  const state: ScanState = { i: 0, line: 1, regexAllowed: true, templateDepths: [] }
  while (state.i < text.length) {
    stepToken(text, state, lines, out)
  }
  return out
}
