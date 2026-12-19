import { runBetterAuthCheck } from './root-gate-better-auth'

// Isolated Bun process per runtime fixture case so ESM composition imports never cache,
// while sharing the replica's Node compile cache across cases.
if (process.argv.length < 4) {
  console.error('usage: root-gate-better-auth-runtime.test.ts <root> <compileCache>')
  process.exit(2)
}
const [, , root, compileCache] = process.argv
try {
  // Multi-replica test harnesses already parallelize across workspaces; keep per-replica work serial.
  await runBetterAuthCheck(root, { compileCache, concurrency: 1 })
} catch (error) {
  console.error('better-auth:check:', error)
  process.exitCode = 1
}
