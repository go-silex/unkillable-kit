import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { type createSuite, run } from './self-test'

type Scan = (tree: string) => ReturnType<typeof run>

/** Exercise the CLI's actual project graph and diagnostic exit status. */
export function checkCompilerParity(
  suite: ReturnType<typeof createSuite>,
  parent: string,
  env: NodeJS.ProcessEnv,
  scan: Scan,
) {
  function fixture(name: string) {
    const root = join(parent, name)
    mkdirSync(root, { recursive: true })
    const git = (...args: string[]) => {
      const result = run('git', ['-C', root, ...args], { env })
      assert.equal(result.code, 0, result.stderr)
    }
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    git('init', '-q')
    return { root, git, put }
  }
  function commit(git: (...args: string[]) => void) {
    git('add', '-A')
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'seed')
  }
  const refs = fixture('compiler-references')
  refs.put(
    'scripts/kit/covered.ts',
    "import { foo } from '../../packages/core/tooling/foo'; export { foo }\n",
  )
  refs.put('packages/core/tooling/foo.ts', 'export const foo = 1\n')
  refs.put('packages/core/dist/foo.d.ts', 'export declare const foo = 1;\n')
  refs.put(
    'packages/core/tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        types: [],
        composite: true,
        declaration: true,
        rootDir: 'tooling',
        outDir: 'dist',
      },
      include: ['tooling'],
    }),
  )
  refs.put(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: { types: [], noEmit: true },
      files: ['scripts/kit/covered.ts'],
      references: [{ path: './packages/core' }],
    }),
  )
  commit(refs.git)
  suite.test('built project references do not cover redirected source', () => {
    const result = scan(refs.root)
    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /ORPHAN packages\/core\/tooling\/foo\.ts/)
  })
  mkdirSync(join(refs.root, 'packages/core/nested'))
  symlinkSync('package.json', join(refs.root, 'packages/core/nested/package.json'))
  commit(refs.git)
  suite.test('nested self-referential manifest retains its ELOOP error', () => {
    const result = scan(refs.root)
    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /ELOOP/)
  })

  const ws = fixture('compiler-workspace')
  ws.put('scripts/kit/covered.ts', 'export {}\n')
  ws.put(
    'tsconfig.json',
    JSON.stringify({ compilerOptions: { types: [] }, files: ['scripts/kit/covered.ts'] }),
  )
  ws.put(
    'packages/core/package.json',
    JSON.stringify({ scripts: { typecheck: 'tsc --noEmit -p tsconfig.json' } }),
  )
  ws.put(
    'packages/core/tsconfig.json',
    JSON.stringify({
      compilerOptions: { types: [], allowImportingTsExtensions: true },
      include: ['test'],
    }),
  )
  ws.put('packages/core/test/test-types.ts', 'export {}\n')
  commit(ws.git)
  suite.test('workspace compiler uses the noEmit override', () => {
    const result = scan(ws.root)
    assert.equal(result.code, 0, result.stdout)
  })
  ws.put('packages/core/test/test-types.ts', 'export const broken = ;\n')
  suite.test('syntax-invalid workspace project cannot cover its test source', () => {
    const result = scan(ws.root)
    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /ORPHAN packages\/core\/test\/test-types\.ts/)
  })
}
