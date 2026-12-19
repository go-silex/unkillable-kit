import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { discoverBetterAuthApps } from './root-gate-better-auth-apps'
import { runBetterAuthDifferential } from './root-gate-better-auth-fixtures'
import { readBetterAuthLock } from './root-gate-better-auth-lock'

export async function runBetterAuthCheck(
  root: string,
  options: { compileCache?: string; concurrency?: number } = {},
) {
  const version = readBetterAuthLock(root)
  // Share compiled Node modules only within this check, outside every scratch HOME.
  const compileCache =
    options.compileCache ?? mkdtempSync(resolve(tmpdir(), 'root-better-auth-compile-'))
  const budget = Math.max(1, options.concurrency ?? 2)
  try {
    const apps = await discoverBetterAuthApps(root, version, compileCache, budget)
    const appConcurrency = Math.min(apps.length, budget)
    const targetConcurrency = appConcurrency <= 1 ? budget : 1
    const lines: string[] = Array(apps.length)
    let next = 0
    const checkApp = async () => {
      while (next < apps.length) {
        const index = next++
        const app = apps[index]
        await runBetterAuthDifferential(app, compileCache, targetConcurrency)
        lines[index] =
          `better-auth:check: ${app.workspace} differential fixtures passed (${version})`
      }
    }
    await Promise.all(Array.from({ length: appConcurrency }, checkApp))
    for (const line of lines) console.log(line)
    console.log(`better-auth:check: ${apps.length} shipping App composition(s) checked`)
  } finally {
    if (!options.compileCache) rmSync(compileCache, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    await runBetterAuthCheck(resolve(import.meta.dirname, '../..'))
  } catch (error) {
    console.error('better-auth:check:', error)
    process.exitCode = 1
  }
}
