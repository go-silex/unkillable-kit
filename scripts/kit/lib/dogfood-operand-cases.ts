import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { resolveLogicalPath } from './physical-path'
import { run } from './self-test'

export function dogfoodOperandCases(
  tmp: string,
  tree: string,
  fixtureEnv: NodeJS.ProcessEnv,
  entry: string[],
) {
  const search = join(tmp, 'search')
  mkdirSync(join(search, 'live'), { recursive: true })
  symlinkSync(tree, join(tmp, '-'))
  const inspect = (args: string[], cdpath: string) =>
    run(process.execPath, [...entry, ...args], {
      cwd: tmp,
      env: { ...fixtureEnv, CDPATH: cdpath, OLDPWD: tree },
      mergeOutput: true,
    })
  const saved = {
    PWD: process.env.PWD,
    CDPATH: process.env.CDPATH,
    SHELLOPTS: process.env.SHELLOPTS,
  }
  try {
    process.env.PWD = tmp
    process.env.SHELLOPTS = ''
    process.env.CDPATH = search
    assert.throws(() => resolveLogicalPath('live', tmp), {
      message: 'ambiguous under CDPATH: live; use ./live or an absolute path',
    })
    process.env.CDPATH = ''
    assert.throws(() => resolveLogicalPath('-', tmp), {
      message: 'ambiguous operand -; use ./- or an absolute path',
    })
    for (const [operand, cdpath, expected] of [
      ['live', '', tree],
      ['./live', search, tree],
      [tree, search, tree],
      ['./-', search, join(tmp, '-')],
    ] as const) {
      process.env.CDPATH = cdpath
      assert.equal(resolveLogicalPath(operand, tmp), expected)
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  for (const [args, cdpath, message] of [
    [['live'], search, 'ambiguous under CDPATH: live; use ./live or an absolute path'],
    [['--generated-product', '-'], '', 'ambiguous operand -; use ./- or an absolute path'],
  ] as const) {
    const rejected = inspect([...args], cdpath)
    assert.equal(rejected.code, 1, rejected.stdout)
    assert.equal(rejected.stdout.trimEnd(), message)
  }
  const explicit = inspect(['--generated-product', './live'], search)
  assert.equal(explicit.code, 0, explicit.stdout)
  assert.match(explicit.stdout, /dogfood product: OK/)
}
