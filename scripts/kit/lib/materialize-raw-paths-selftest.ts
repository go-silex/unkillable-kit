#!/usr/bin/env bun
/**
 * Two legal Git path byte-strings must materialize as distinct files.
 * Latin-1 caf\xe9.txt vs UTF-8 caf\xef\xbf\xbd.txt.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { materializeTree } from './materialize-tree.ts'

const hoist = process.argv[2]
if (!hoist) {
  console.error('usage: materialize-raw-paths-selftest.ts <hoist-fixture>')
  process.exit(2)
}

// Observe the child: process.exit inside it skips finally and leaks its tree.
if (!process.argv.includes('--cleanup-child')) {
  const scratch = mkdtempSync(join(tmpdir(), 'rawpath-proof-'))
  let code = 1
  try {
    const result = spawnSync(process.execPath, [import.meta.path, hoist, '--cleanup-child'], {
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch },
    })
    if (result.error) throw result.error
    if (result.stdout) process.stdout.write(result.stdout)
    if (result.stderr) process.stderr.write(result.stderr)
    const leaked = readdirSync(scratch).filter((name) => name.startsWith('rawpath-'))
    if (leaked.length > 0) console.error(`FAIL: temporary tree remains: ${leaked.join(', ')}`)
    code = leaked.length > 0 ? 1 : (result.status ?? 1)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  process.exit(code)
}

const tmp = mkdtempSync(join(tmpdir(), 'rawpath-'))
const repo = join(tmp, 'repo')
const snap = join(tmp, 'snap')

function git(args: string[], cwd = repo) {
  const r = spawnSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'T',
      GIT_AUTHOR_EMAIL: 't@e',
      GIT_COMMITTER_NAME: 'T',
      GIT_COMMITTER_EMAIL: 't@e',
    },
    encoding: 'buffer',
  })
  if (r.status !== 0) {
    throw new Error(Buffer.from(r.stderr || r.stdout || []).toString('utf8') || 'git failed')
  }
  return r
}

function under(root: string, name: Buffer): Buffer {
  return Buffer.concat([Buffer.from(root, 'utf8'), Buffer.from([0x2f]), name])
}

try {
  cpSync(hoist, repo, { recursive: true })
  const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74]) // caf\xe9.txt
  const utf = Buffer.from([0x63, 0x61, 0x66, 0xef, 0xbf, 0xbd, 0x2e, 0x74, 0x78, 0x74]) // caf\uFFFD.txt
  let skipped = false
  try {
    writeFileSync(under(repo, latin), 'latin1\n')
    writeFileSync(under(repo, utf), 'utf8\n')
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.log(`SKIP: raw-path test skipped (filesystem refused non-UTF-8 names: ${msg})`)
    skipped = true
  }
  if (!skipped) {
    git(['add', '-A'])
    git(['commit', '-qm', 'raw-paths'])
    // Confirm both names are distinct in the tree.
    const listed = git(['ls-tree', '-r', '-z', 'HEAD']).stdout
    if (!(listed.includes(latin) && listed.includes(utf))) {
      console.error('git tree missing raw names', [...listed])
      process.exitCode = 1
    } else {
      await materializeTree(repo, 'HEAD', snap)
      const latinBody = readFileSync(under(snap, latin))
      const utfBody = readFileSync(under(snap, utf))
      if (latinBody.equals(Buffer.from('latin1\n')) && utfBody.equals(Buffer.from('utf8\n'))) {
        console.log('PASS: raw non-UTF-8 path bytes stay distinct')
      } else {
        console.error('FAIL: raw-path bodies differ from the committed bytes')
        process.exitCode = 1
      }
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
