import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function run(
  command: string,
  args: readonly string[] = [],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; stdin?: string; mergeOutput?: boolean } = {},
) {
  const result = spawnSync(
    options.mergeOutput ? 'sh' : command,
    options.mergeOutput ? ['-c', 'exec "$@" 2>&1', 'self-test', command, ...args] : args,
    {
      cwd: options.cwd,
      env: options.env,
      input: options.stdin,
      encoding: 'utf8',
    },
  )
  if (result.error) throw result.error
  if (result.status === null) throw new Error(`${command} exited on signal ${result.signal}`)
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

export interface SelfTestSuite {
  report(caseName: string, passed: boolean, details?: unknown): void
  test(caseName: string, fn: () => void): void
  finish(): void
}

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}
export function createSuite(name: string): SelfTestSuite {
  let pass = 0
  let fail = 0
  function report(caseName: string, passed: boolean, details?: unknown) {
    if (passed) {
      pass++
      console.log(`PASS: ${caseName}`)
    } else {
      fail++
      console.error(`FAIL: ${caseName}`)
      if (details !== undefined) console.error(details)
    }
  }
  return {
    report,
    test(caseName: string, fn: () => void) {
      try {
        fn()
        report(caseName, true)
      } catch (error) {
        report(caseName, false, error)
      }
    },
    finish() {
      console.log(`${name}: ${pass} passed, ${fail} failed`)
      if (fail > 0) process.exitCode = 1
    },
  }
}

// Bash command substitution strips trailing LF, without touching any other whitespace.
export function chomp(output: string): string {
  return output.replace(/\n+$/, '')
}
