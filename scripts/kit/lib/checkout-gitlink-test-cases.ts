import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { type createSuite, run } from './self-test'

export function checkUnsafeGitlink(
  c: {
    suite: ReturnType<typeof createSuite>
    dir: string
    env: NodeJS.ProcessEnv
    git: (...args: string[]) => void
    commit: () => void
    scan: (file: string, variable: string) => ReturnType<typeof run>
  },
  source: string,
) {
  if (process.platform !== 'linux') {
    c.suite.skip('non-UTF-8 gitlinks are refused')
    return
  }
  c.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'unsafe')
  const child = join(c.dir, 'unsafe')
  const childGit = (...args: string[]) => {
    const result = run('git', ['-C', child, ...args], { env: c.env })
    assert.equal(result.code, 0, result.stderr)
    return result.stdout.trim()
  }
  childGit('sparse-checkout', 'set', '--no-cone', '/missing/')
  const oid = childGit('rev-parse', 'HEAD')
  const path = Buffer.concat([Buffer.from('outside-'), Buffer.from([0x80])])
  const disk = Buffer.concat([Buffer.from(`${c.dir}/`), path])
  renameSync(child, disk)
  c.git('update-index', '--force-remove', '--', 'unsafe')
  const update = (args: string[], input: Buffer) => {
    const result = spawnSync('git', ['update-index', ...args], { cwd: c.dir, env: c.env, input })
    assert.equal(result.status, 0, result.stderr.toString())
  }
  update(
    ['-z', '--index-info'],
    Buffer.concat([Buffer.from(`160000 ${oid}\t`), path, Buffer.from([0])]),
  )
  const scanners = [
    ['check-import-boundaries.ts', 'IMPORT_BOUNDARY_ROOT'],
    ['check-tsconfig-orphans.ts', 'TSCONFIG_ORPHANS_ROOT'],
    ['check-qualified-refs.ts', 'QUALIFIED_REFS_ROOT'],
    ['check-banned-strings.ts', 'ZERO_EDIT_ROOT'],
  ] as const
  const refuses = (where: string) => {
    for (const [file, variable] of scanners) {
      c.suite.test(`${file} refuses non-UTF-8 ${where} gitlink`, () => {
        const result = c.scan(file, variable)
        assert.notEqual(result.code, 0, result.stdout)
        assert.match(result.stdout, /non-UTF-8 gitlink/i)
      })
    }
  }
  refuses('index')
  c.commit()
  update(['--force-remove', '-z', '--stdin'], Buffer.concat([path, Buffer.from([0])]))
  refuses('HEAD')
  rmSync(disk, { recursive: true, force: true })
  c.commit()
}
