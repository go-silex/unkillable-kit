import { sep } from 'node:path'

type GateIssue = { file: string; line: number; message: string }

/** UTF-16 order used by the supply-chain and documentation gates. */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * One issue list per invocation. `failed` sorts, prints `file:line: message`,
 * sets exitCode and returns true. The OK line stays with the caller.
 */
export function createGateIssues(name: string) {
  const issues: GateIssue[] = []
  return {
    report(file: string, line: number, message: string): void {
      issues.push({ file: file.split(sep).join('/'), line, message })
    },
    failed(): boolean {
      issues.sort(
        (a, b) =>
          compareText(a.file, b.file) || a.line - b.line || compareText(a.message, b.message),
      )
      if (issues.length === 0) return false
      for (const issue of issues) console.error(`${issue.file}:${issue.line}: ${issue.message}`)
      console.error(`${name}: FAIL (${issues.length} violation(s))`)
      process.exitCode = 1
      return true
    },
  }
}
