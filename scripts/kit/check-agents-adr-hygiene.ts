#!/usr/bin/env bun
// Soft AGENTS.md ADR hygiene: warn by default, fail with AGENTS_ADR_MODE=fail.
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { checkedPath, isFile } from './check_lib'

const file = checkedPath(process.env.AGENTS_ADR_FILE || 'AGENTS.md', 'AGENTS_ADR_FILE')
const path = isAbsolute(file) ? file : `${import.meta.dirname}/../../${file}`
const strict = process.env.AGENTS_ADR_MODE === 'fail'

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
const bare: string[] = []
for (const [index, line] of text.split('\n').entries()) {
  if (/ADR-[0-9]+/.test(line) && !/\[[^\]]*ADR-[0-9]+[^\]]*\]\([^)]+\)/.test(line)) {
    bare.push(`${index + 1}:${line}`)
  }
}
if (!bare.length) {
  console.log(`check-agents-adr-hygiene: no bare ADR-NNN in ${file} — OK`)
  process.exit(0)
}
// Legacy grep prefixed line numbers before checking for headings, so headings with bare refs count too.
console.error(
  `\n${strict ? 'FAIL' : 'WARN'}: ${file} has ${bare.length} line(s) with bare ADR-NNN (prefer domain link or [ADR-N](docs/kit/...)):`,
)
console.error(bare.join('\n'))
console.error('\nSee docs/kit/debt-tracking.md § AGENTS.md ADR hygiene.')
process.exitCode = strict ? 1 : 0
