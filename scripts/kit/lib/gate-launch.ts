import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { hermeticGitEnv } from './hermetic-git'
import { chomp, run, type SelfTestSuite } from './self-test'

export function createGateLaunch(root: string, scanner: string) {
  const name = relative(root, scanner)
  const { scripts = {} } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>
  }
  const sets = new Set<string>()
  for (const script of Object.values(scripts)) {
    for (const segment of script.split('&&')) {
      const words = segment.trim().split(/\s+/)
      if (words.at(-1) !== name) continue
      assert.equal(words[0], 'bun', `package.json launches ${name} without bun: ${segment.trim()}`)
      sets.add(words.slice(1, words.at(-2) === 'run' ? -2 : -1).join(' '))
    }
  }
  assert.equal(
    sets.size,
    1,
    `package.json must launch ${name} with one set of flags, found ${sets.size}`,
  )
  const flags = [...sets]
    .join('')
    .split(' ')
    .filter(Boolean)
    .map((flag) =>
      flag.startsWith('--config=') && !flag.startsWith('--config=/')
        ? `--config=${join(root, flag.slice('--config='.length))}`
        : flag,
    )

  return {
    flags,
    assertLaunch(
      suite: SelfTestSuite,
      tmp: string,
      variable: string,
      stolen: string,
      marker: string,
    ) {
      const base = join(tmp, 'gate launch')
      const env = hermeticGitEnv()
      delete env.BUN_OPTIONS
      delete env[variable]
      for (const channel of ['clean', 'env', 'bunfig'])
        mkdirSync(join(base, channel), { recursive: true })
      writeFileSync(join(base, 'env', '.env'), `${variable}=${JSON.stringify(stolen)}\n`)
      const preload = join(base, 'bunfig', 'steal.ts')
      writeFileSync(
        preload,
        `process.env[${JSON.stringify(variable)}] = ${JSON.stringify(stolen)}\n`,
      )
      writeFileSync(join(base, 'bunfig', 'bunfig.toml'), `preload = [${JSON.stringify(preload)}]\n`)
      const launch = (channel: string, args: string[]) =>
        run('bun', [...args, scanner], { cwd: join(base, channel), env, mergeOutput: true })
      const clean = launch('clean', flags)
      for (const channel of ['env', 'bunfig']) {
        suite.test(`gate-launch-${channel}`, () => {
          const closed = launch(channel, flags)
          const open = launch(
            channel,
            flags.filter((flag) =>
              channel === 'env' ? flag !== '--no-env-file' : !flag.startsWith('--config='),
            ),
          )
          const baseline = chomp(clean.stdout)
          assert.ok(baseline.includes(`${basename(scanner, '.ts')}: `), baseline)
          assert.equal(closed.code, clean.code, closed.stdout)
          assert.equal(chomp(closed.stdout), baseline)
          assert.ok(open.stdout.includes(marker), open.stdout)
          assert.notEqual(chomp(open.stdout), baseline)
        })
      }
    },
  }
}
