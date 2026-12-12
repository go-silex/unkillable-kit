import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync } from 'node:fs'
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
  test(caseName: string, fn: () => void | Promise<void>): void | Promise<void>
  skip(caseName: string): void
  finish(): void | Promise<void>
}

export function tempDir(prefix: string): string {
  // Workers and Git report physical paths even when TMPDIR goes through a symlink (macOS /var).
  return mkdtempSync(join(realpathSync(tmpdir()), prefix))
}
export function createSuite(name: string): SelfTestSuite {
  let pass = 0
  let fail = 0
  let skip = 0
  const pending: Promise<void>[] = []
  let unsettled = 0
  const requireSummary = () => {
    const reason = unsettled > 0 ? `${unsettled} unsettled case(s)` : 'finish() was not called'
    console.error(`FAIL: ${name}: ${reason}; no summary`)
    process.exitCode = 1
  }
  process.once('exit', requireSummary)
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
    test(caseName, fn) {
      try {
        const result = fn()
        if (result instanceof Promise) {
          unsettled++
          const settled = result.then(
            () => report(caseName, true),
            (error: unknown) => report(caseName, false, error),
          )
          const complete = settled.then(() => {
            unsettled--
          })
          pending.push(complete)
          return complete
        }
        report(caseName, true)
      } catch (error) {
        report(caseName, false, error)
      }
    },
    skip(caseName) {
      skip++
      console.log(`SKIP: ${caseName}`)
    },
    finish() {
      const summarize = () => {
        process.removeListener('exit', requireSummary)
        console.log(`${name}: ${pass} passed, ${fail} failed${skip ? `, ${skip} skipped` : ''}`)
        if (fail > 0) process.exitCode = 1
      }
      if (pending.length > 0) return Promise.all(pending).then(summarize)
      summarize()
    },
  }
}

// Bash command substitution strips trailing LF, without touching any other whitespace.
export function chomp(output: string): string {
  return output.replace(/\n+$/, '')
}
