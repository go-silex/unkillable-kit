import { writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { discoverBetterAuthApps } from './root-gate-better-auth-apps'
import { readBetterAuthLock } from './root-gate-better-auth-lock'

// One isolated process per fixture workspace; each request reads the current fixture from disk.
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of lines) {
  const { root, compileCache } = JSON.parse(line) as { root: string; compileCache: string }
  try {
    const apps = await discoverBetterAuthApps(root, readBetterAuthLock(root), compileCache)
    writeSync(3, `${JSON.stringify({ count: apps.length })}\n`)
  } catch (error) {
    writeSync(3, `${JSON.stringify({ error: String(error) })}\n`)
  }
}
