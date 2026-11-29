import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { commandCode } from '../check_lib'

function plant(cwd: string, file: boolean): NodeJS.ProcessEnv {
  const dir = join(cwd, file ? 'apps/acme-web/src' : 'apps/acme-web/src/ui')
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(cwd, 'packages'))
  if (!file) {
    for (const i of [1, 2, 3]) writeFileSync(join(dir, `f${i}.ts`), `export const n${i} = ${i}\n`)
    return { QG_FOLDER_MAX: '2', QG_FOLDER_ROOTS: 'apps packages' }
  }
  writeFileSync(join(dir, 'over.tsx'), '// line 1\n// line 2\n// line 3\n// line 4\n')
  const sentinel = join(cwd, '.qg-harness')
  writeFileSync(sentinel, '')
  return {
    QG_FILE_MAX: '3',
    QG_FILE_ROOTS: 'apps packages',
    QG_FILE_MODE: 'tree',
    QG_FILE_HARNESS_SENTINEL: sentinel,
  }
}

// The gate's --self-test is an isolated smoke check, separate from its matrix.
export function selfTest(gate: 'file_length' | 'folder_size', script: string): number {
  const cwd = mkdtempSync(join(tmpdir(), `check_${gate}-`))
  const file = gate === 'file_length'
  const prefix = file ? 'QG_FILE' : 'QG_FOLDER'
  const disable = file ? 'QG_FILE_LENGTH_DISABLE' : 'QG_FOLDER_SIZE_DISABLE'
  const env = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'])
    delete env[key]
  try {
    const init = spawnSync('git', ['-C', cwd, 'init', '-q'], { env, stdio: 'inherit' })
    if (init.status !== 0) return commandCode(init)
    const config = resolve(import.meta.dirname, '../../../config/kit/bunfig.gates.toml')
    const run = (overrides: NodeJS.ProcessEnv) =>
      commandCode(
        spawnSync(process.execPath, ['--no-env-file', `--config=${config}`, 'run', script], {
          cwd,
          env: { ...env, ...overrides },
          stdio: 'inherit',
        }),
      )
    const clean = Object.fromEntries(
      ['MAX', 'EXEMPTIONS', 'ROOTS', 'PRODUCT_EXEMPTIONS'].map((key) => [
        `${prefix}_${key}`,
        undefined,
      ]),
    )
    if (file) {
      clean.QG_FILE_HARNESS_SENTINEL = undefined
      clean.QG_FILE_MODE = undefined
    }
    const expect = (want: number, got: number, detail: string) =>
      assert.equal(
        got,
        want,
        `ERROR: check_${gate} --self-test: expected exit ${want} ${detail}, got ${got}`,
      )
    expect(1, run({ ...clean, [disable]: undefined }), 'on a missing scan root')
    expect(0, run({ ...clean, [disable]: '1' }), `when ${disable}=1`)

    expect(
      1,
      run({ ...plant(cwd, file), [disable]: undefined }),
      `on a ${file ? 'file' : 'folder'} over the cap`,
    )
    return 0
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}
