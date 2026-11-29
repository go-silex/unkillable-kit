#!/usr/bin/env bun
// Workspace pins stay on Zod 4. The shadcn CLI is the only allowed nested Zod 3.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { decodeConfig, fail, isFile } from './check_lib'

const ROOT = resolve(import.meta.dirname, '../..')
const PIN_FILES = [
  'packages/core/package.json',
  'packages/flows/package.json',
  'packages/mcp/package.json',
  'apps/example-api/package.json',
  'apps/example-web/package.json',
  'apps/mcp-example/package.json',
]

let failed = false
function report(message: string) {
  console.error(`check-zod-major: ${message}`)
  failed = true
}

for (const file of PIN_FILES) {
  const path = resolve(ROOT, file)
  if (!isFile(path)) {
    report(`missing ${file}`)
    continue
  }
  const data = readFileSync(path)
  if (data.includes(0)) {
    report(`NUL in ${file}`)
    continue
  }
  const lines = decodeConfig(data, file)
    .split('\n')
    .filter((line) => line.includes('"zod"'))
    .join('\n')
  if (!lines) {
    report(`${file} has no zod pin (expected ^4.x)`)
    continue
  }
  if (/"zod":[ \t\v\f\r]*"\^?3/.test(lines)) report(`${file} still pins zod 3.x: ${lines}`)
  if (!/"zod":[ \t\v\f\r]*"\^4/.test(lines)) report(`${file} zod pin is not ^4.x: ${lines}`)
}

const lock = resolve(ROOT, 'bun.lock')
if (!isFile(lock)) fail('check-zod-major: bun.lock missing')
for (const line of readFileSync(lock, 'utf8').split('\n')) {
  if (!line.includes('zod@3.')) continue
  const key = /"([^"]+)":[ \t\v\f\r]*\["zod@3\./.exec(line)?.[1]
  if (key === 'shadcn/zod') continue
  report('non-allowlisted zod@3 in bun.lock:')
  console.error(`  ${line}`)
}
if (failed) fail('check-zod-major: FAILED')
console.log('check-zod-major: OK (workspace pins ^4; residual zod@3 allowlisted: shadcn/zod)')
