import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { discoverBetterAuthApps } from './root-gate-better-auth-apps'
import { runBetterAuthDifferential } from './root-gate-better-auth-fixtures'
import { readBetterAuthLock } from './root-gate-better-auth-lock'

try {
  const root = resolve(import.meta.dirname, '../..')
  const version = readBetterAuthLock(root)
  // Share compiled Node modules only within this check, outside every scratch HOME.
  const compileCache = mkdtempSync(resolve(tmpdir(), 'root-better-auth-compile-'))
  try {
    const apps = await discoverBetterAuthApps(root, version, compileCache)
    for (const app of apps) {
      await runBetterAuthDifferential(app, compileCache)
      console.log(`better-auth:check: ${app.workspace} differential fixtures passed (${version})`)
    }
    console.log(`better-auth:check: ${apps.length} shipping App composition(s) checked`)
  } finally {
    rmSync(compileCache, { recursive: true, force: true })
  }
} catch (error) {
  console.error('better-auth:check:', error)
  process.exitCode = 1
}
