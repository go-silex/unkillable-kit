#!/usr/bin/env bun
// Workspace pins stay on Zod 4. The shadcn CLI is the only allowed nested Zod 3.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { decodeConfig, fail, isFile } from './check_lib'
import { loadKitApps } from './lib/kit-apps.ts'

const ROOT = resolve(import.meta.dirname, '../..')
const PACKAGE_PINS = ['core', 'flows', 'mcp']
const APP_PINS = ['example-api', 'example-web', 'mcp-example']

let failed = false
function report(message: string) {
  console.error(`check-zod-major: ${message}`)
  failed = true
}

function checkPin(file: string, required: boolean) {
  const path = resolve(ROOT, file)
  if (!isFile(path)) {
    report(`missing ${file}`)
    return
  }
  const data = readFileSync(path)
  if (data.includes(0)) {
    report(`NUL in ${file}`)
    return
  }
  const lines = decodeConfig(data, file)
    .split('\n')
    .filter((line) => line.includes('"zod"'))
    .join('\n')
  if (!lines) {
    if (required) report(`${file} has no zod pin (expected ^4.x)`)
    return
  }
  if (/"zod":[ \t\v\f\r]*"\^?3/.test(lines)) report(`${file} still pins zod 3.x: ${lines}`)
  if (!/"zod":[ \t\v\f\r]*"\^4/.test(lines)) report(`${file} zod pin is not ^4.x: ${lines}`)
}

const { carried, omitted } = loadKitApps(ROOT)
for (const name of PACKAGE_PINS) checkPin(`packages/${name}/package.json`, true)
for (const name of APP_PINS) {
  if (carried.includes(name)) checkPin(`apps/${name}/package.json`, false)
  else if (omitted.includes(name))
    console.log(`check-zod-major: skipped Zod pin check for omitted Kit App ${name}`)
}

const lock = resolve(ROOT, 'bun.lock')
if (!isFile(lock)) fail('check-zod-major: bun.lock missing')
for (const line of readFileSync(lock, 'utf8').split('\n')) {
  if (/"zod@5\.|"zod":[ \t\v\f\r]*"\^5\b/.test(line)) {
    report('zod 5.x in bun.lock:')
    console.error(`  ${line}`)
  }
  if (!line.includes('zod@3.')) continue
  const key = /"([^"]+)":[ \t\v\f\r]*\["zod@3\./.exec(line)?.[1]
  if (key === 'shadcn/zod') continue
  report('non-allowlisted zod@3 in bun.lock:')
  console.error(`  ${line}`)
}
if (failed) fail('check-zod-major: FAILED')
console.log('check-zod-major: OK (workspace pins ^4; residual zod@3 allowlisted: shadcn/zod)')
