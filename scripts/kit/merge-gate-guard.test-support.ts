import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { record, temporaryDirectory } from './merge-gate-test-harness'

export function outputsFrom(path: string): Record<string, string> {
  if (!existsSync(path)) return {}
  return Object.fromEntries(
    readFileSync(path, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const split = line.indexOf('=')
        assert.ok(split > 0, 'expected a single-line GitHub output')
        return [line.slice(0, split), line.slice(split + 1)]
      }),
  )
}

const bunStub = `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(process.env.ARGV_FILE, JSON.stringify(process.argv.slice(2)));
const { stdout, stderr, exit, signal } = JSON.parse(fs.readFileSync(process.env.CHILD_FILE, 'utf8'));
if (stdout) fs.writeFileSync(1, stdout);
if (stderr) fs.writeFileSync(2, stderr);
if (signal) process.kill(process.pid, signal);
else if (exit !== undefined) process.exit(exit);
`

type Child = { stdout?: string; stderr?: string; exit?: number; signal?: string }
export function runGuard(
  script: string,
  cwd: string,
  repo: string,
  snapshot: string,
  child: Child,
) {
  const dir = temporaryDirectory('kit-deps-guard-')
  try {
    const executable = join(dir.path, 'bun')
    const argvFile = join(dir.path, 'argv')
    const outputFile = join(dir.path, 'output')
    const childFile = join(dir.path, 'child')
    writeFileSync(executable, bunStub, { mode: 0o700 })
    writeFileSync(childFile, JSON.stringify(child))
    const result = Bun.spawnSync(['bash', '-e', '-c', script], {
      cwd,
      env: {
        PATH: `${dir.path}${delimiter}${process.env.PATH ?? ''}`,
        GITHUB_OUTPUT: outputFile,
        REPO: repo,
        SNAPSHOT: snapshot,
        ARGV_FILE: argvFile,
        CHILD_FILE: childFile,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const outputs = outputsFrom(outputFile)
    const argv = existsSync(argvFile)
      ? (JSON.parse(readFileSync(argvFile, 'utf8')) as string[])
      : undefined
    for (const [name, value] of Object.entries(outputs)) record('output', { name, value })
    const stderr = result.stderr.toString()
    // Keep large diagnostic streams comparable without bloating the trace.
    record('process', {
      argv,
      exitCode: result.exitCode,
      signal: result.signalCode,
      stdout: result.stdout.toString(),
      stderr:
        stderr.length > 1024
          ? {
              prefix: stderr.slice(0, 64),
              bytes: Buffer.byteLength(stderr),
              sha256: new Bun.CryptoHasher('sha256').update(stderr).digest('hex'),
            }
          : stderr,
    })
    return { outputs, argv, exitCode: result.exitCode, stderr }
  } finally {
    dir.dispose()
  }
}
