#!/usr/bin/env bun
// AGENTS.md ADR hygiene: fail by default. AGENTS_ADR_MODE=warn is advisory for a direct run only:
// the Root gate strips it.
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { checkedPath, isFile } from './check_lib'

const file = checkedPath(process.env.AGENTS_ADR_FILE || 'AGENTS.md', 'AGENTS_ADR_FILE')
const path = isAbsolute(file) ? file : `${import.meta.dirname}/../../${file}`
const warnOnly = process.env.AGENTS_ADR_MODE === 'warn'

if (!isFile(path)) {
  console.error(`WARN: ${file} not found — skip agents-adr hygiene`)
  process.exit(0)
}

let text: string
try {
  text = readFileSync(path, 'utf8')
} catch {
  // The legacy advisory filtered grep read errors and reported no matches.
  text = ''
}

/** Reference-style link definitions: `[label]: url` (optional title). */
const definitions = new Set<string>()
for (const line of text.split('\n')) {
  const match = /^\[([^\]]+)\]:\s+\S+/.exec(line)
  if (match) definitions.add(match[1].toLowerCase())
}

const adrToken = /ADR-[0-9]+/g
const inlineLink = /\[[^\]]*ADR-[0-9]+[^\]]*\]\([^)]+\)/g
/** Full `[text][label]` or shortcut `[ADR-N]` reference links. */
const referenceLink = /\[([^\]]*)\](?:\[([^\]]*)\])?/g

function linkedAdrs(line: string): Set<string> {
  const linked = new Set<string>()
  for (const match of line.matchAll(inlineLink)) {
    for (const adr of match[0].matchAll(adrToken)) linked.add(adr[0])
  }
  for (const match of line.matchAll(referenceLink)) {
    const textPart = match[1]
    const label = (match[2] ?? textPart).trim()
    if (!label || !definitions.has(label.toLowerCase())) continue
    for (const adr of textPart.matchAll(adrToken)) linked.add(adr[0])
    if (match[2] === undefined) {
      // Shortcut `[ADR-N]` — the label is the ADR token itself when defined.
      for (const adr of label.matchAll(adrToken)) linked.add(adr[0])
    }
  }
  return linked
}

const bare: string[] = []
for (const [index, line] of text.split('\n').entries()) {
  if (!/ADR-[0-9]+/.test(line)) continue
  // A `[ADR-N]: url` definition line is the link target, not a bare pointer.
  if (/^\[[^\]]*ADR-[0-9]+[^\]]*\]:\s+\S+/.test(line)) continue
  const linked = linkedAdrs(line)
  const tokens = [...line.matchAll(adrToken)].map((match) => match[0])
  if (tokens.every((token) => linked.has(token))) continue
  bare.push(`${index + 1}:${line}`)
}
if (!bare.length) {
  console.log(`check-agents-adr-hygiene: no bare ADR-NNN in ${file} — OK`)
  process.exit(0)
}
// Legacy grep prefixed line numbers before checking for headings, so headings with bare refs count too.
console.error(
  `\n${warnOnly ? 'WARN' : 'FAIL'}: ${file} has ${bare.length} line(s) with bare ADR-NNN (prefer domain link or [ADR-N](docs/kit/...)):`,
)
console.error(bare.join('\n'))
console.error('\nSee docs/kit/debt-tracking.md § AGENTS.md ADR hygiene.')
process.exitCode = warnOnly ? 0 : 1
