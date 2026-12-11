import assert from 'node:assert/strict'
import { scriptProjects } from '../check-tsconfig-orphans'
import type { SelfTestSuite } from './self-test'

export function testUnsafeCoverageCommands(suite: SelfTestSuite) {
  for (const script of [
    'echo ok # tsc --noEmit -p tsconfig.json',
    'tsc --noEmit -p tsconfig.json; true',
    'true || tsc --noEmit -p tsconfig.json',
    'tsc --noEmit -p tsconfig.json --noCheck',
    'tsc --noEmit -p tsconfig.json --showConfig',
    'bun check --no-script -p tsconfig.json --noCheck',
    'bun check --no-script -p tsconfig.json --build',
    'bun check --no-script -p tsconfig.json src',
    'tsc --noEmit -p tsconfig.json & true',
    'echo $(tsc --noEmit -p tsconfig.json)',
  ]) {
    suite.test(`unsupported checking command: ${script} → orphan`, () => {
      const { eligible } = scriptProjects(script, 'packages/core', [])
      assert.ok(!eligible?.has('packages/core/tsconfig.json'))
    })
  }
}

export function testUnreachedCommands(suite: SelfTestSuite) {
  for (const script of [
    'echo done # && bun check --no-script -p tsconfig.json',
    'true || bun check --no-script -p tsconfig.json',
    'bun check --no-script --no-pretty -p tsconfig.json; echo done',
    "echo '&& bun check --no-script -p tsconfig.json &&'",
    'bun check --no-script --no-pretty -p tsconfig.json good.ts',
    'bun check --no-script --no-pretty -p tsconfig.json --noCheck',
    'bun check --no-script -p tsconfig.json # trailing comment',
    'true || tsc --noEmit -p tsconfig.json',
  ]) {
    suite.test(`checker does not cite a project: ${script} → 1`, () => {
      const { runs } = scriptProjects(script, 'apps/web', [])
      assert.ok(!runs.has('apps/web/tsconfig.json'))
    })
  }
}
