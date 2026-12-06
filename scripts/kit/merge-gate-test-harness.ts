import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as authorization from './lib/head-authorization'
import * as receipt from './lib/head-authorization-core'
import * as gate from './lib/merge-gate'
import type { GateCommand } from './merge-gate-cli'

export const mergeWorkflow = '.github/workflows/merge-on-green.yml'
export const depsWorkflow = '.github/workflows/dependabot-automerge.yml'
const workflows = [mergeWorkflow, depsWorkflow]

export function implementation(root: string) {
  const source = (path: string) => {
    assert.ok(workflows.includes(path), `unexpected workflow: ${path}`)
    return readFileSync(join(root, path), 'utf8')
  }
  return { root, source, authorization, receipt, gate }
}

const gateCommand =
  /^bun --no-env-file --config=config\/kit\/bunfig\.gates\.toml --no-install \.\/scripts\/kit\/merge-gate-cli\.ts (preflight|evaluate|land|reconcile-reviewed|deps-config|deps-capture|deps-evaluate|deps-publish|deps-withdraw-failed)$/

export function literalGateCommand(source: string) {
  const line = source.trim()
  const match = gateCommand.exec(line)
  return match ? { command: match[1] as GateCommand, argv: line.split(' ').slice(1) } : undefined
}

export function temporaryDirectory(prefix: string) {
  const path = mkdtempSync(join(tmpdir(), prefix))
  return { path, dispose: () => rmSync(path, { recursive: true, force: true }) }
}

export function stepCore(outputFile?: string) {
  const outputs: Record<string, string> = {}
  const failures: string[] = []
  return {
    outputs,
    failures,
    setOutput(name: string, value: string) {
      outputs[name] = value
      if (outputFile) appendFileSync(outputFile, `${name}=${value}\n`)
    },
    setFailed(message: string) {
      failures.push(message)
    },
  }
}
