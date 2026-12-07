import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git'
import { chomp, createSuite, run, tempDir } from './lib/self-test'

const kitRoot = join(import.meta.dir, '../..')
let suite: ReturnType<typeof createSuite>
const releaseScript = join(kitRoot, 'scripts/kit/release-prepare.ts')
const releaseDate = '2026-01-03'
const fixtureReadToken = ['read', 'token'].join('-')
const fixtureWriteToken = ['write', 'token'].join('-')
const beforeMidnight = '2031-05-07T23:59:59Z'
const afterMidnight = '2031-05-08T00:00:01Z'
const productChangelog = 'docs/product/CHANGELOG.md'
const inheritancePath = 'config/product/inheritance.json'
const defaultGates = ['.github/workflows/ci.yml', '.github/workflows/secret-scan.yml']
const productPaths = [...defaultGates, '.github/workflows/product-ci.yml']
const productGates = productPaths.flatMap((path) => ['--gate', path])
const changelogHeader = '# Changelog\n\n## Unreleased\n'
const write = writeFileSync
const append = appendFileSync
const read = (path: string) => readFileSync(path, 'utf8')
const bytes = readFileSync
const lines = (...values: string[]) => `${values.join('\n')}\n`
function json(path: string) {
  return JSON.parse(read(path))
}
function writeJson(path: string, value: unknown) {
  write(path, `${JSON.stringify(value)}\n`)
}
function exists(path: string) {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}
function exactFile(actual: string, expected: string, message?: string) {
  assert(bytes(actual).equals(bytes(expected)), message ?? `${actual} differs from ${expected}`)
}
function checked(command: string, args: string[], options: Parameters<typeof run>[2] = {}) {
  const result = run(command, args, options)
  assert.equal(result.code, 0, `${command} ${args.join(' ')}:\n${result.stdout}${result.stderr}`)
  return result.stdout
}
function workflowRun(
  id: number,
  path: string,
  sha: string,
  event = 'push',
  conclusion: string | null = 'success',
) {
  return { id, path, head_sha: sha, head_branch: 'main', event, conclusion }
}

function ghApiOptions(args: string[], repo: string) {
  if (args.shift() !== 'api') return
  const prefix = `repos/${repo}/`
  let method = 'GET',
    path = '',
    query = ''
  while (args.length) {
    const arg = args.shift()!
    switch (arg) {
      case '--method':
        method = args.shift()!
        break
      case '--input':
        assert.equal(args.shift(), '-')
        break
      case '--jq':
        query = args.shift()!
        break
      case '--paginate':
      case '--slurp':
        break
      default:
        assert.equal(path, '')
        path = arg.startsWith(prefix) ? arg.slice(prefix.length) : arg
    }
  }
  return { method, path, query }
}

// Only the GitHub boundary is fake. Git uses a real bare remote with only the file protocol enabled.
export function fakeGh(args: string[]) {
  const { STATE, FIXTURE_BRANCH, GITHUB_REPOSITORY, GH_TOKEN } = process.env
  assert(STATE && FIXTURE_BRANCH && GITHUB_REPOSITORY)
  const state = (name: string) => join(STATE, name)
  const options = ghApiOptions(args, GITHUB_REPOSITORY)
  if (!options) return 90
  const { method, path, query } = options
  if (GH_TOKEN !== (method === 'GET' ? fixtureReadToken : fixtureWriteToken))
    return method === 'GET' ? 92 : 93
  if (method !== 'GET') append(state('writes'), lines(`${method} ${path}`))
  const env = { ...hermeticGitEnv(), GIT_ALLOW_PROTOCOL: 'file' }
  const ref = (name: string) =>
    run('git', [`--git-dir=${state('origin.git')}`, 'rev-parse', '--verify', name], { env })
  const branch = `refs/heads/${FIXTURE_BRANCH}`
  const refSha = (name: string) => {
    const result = ref(name)
    assert.equal(result.code, 0, result.stderr)
    return chomp(result.stdout)
  }
  const showPull = (sha = '', status = 'open', baseRef = 'main', baseRepo = GITHUB_REPOSITORY) => ({
    ...json(state('pull')),
    state: status || 'open',
    head: {
      sha: sha && sha !== '-' ? sha : refSha(branch),
      ref: FIXTURE_BRANCH,
      repo: { full_name: GITHUB_REPOSITORY },
    },
    base: { ref: baseRef || 'main', repo: { full_name: baseRepo || GITHUB_REPOSITORY } },
  })
  const emit = (value: unknown) => console.log(JSON.stringify(value))
  const optional = (name: string, fallback: string) =>
    existsSync(state(name)) ? chomp(read(state(name))) : fallback
  const payload = () => JSON.parse(readFileSync(0, 'utf8'))
  function get() {
    switch (true) {
      case path === 'git/ref/heads/main': {
        const sha = refSha('refs/heads/main')
        if (query === '.object.sha') console.log(sha)
        else emit({ object: { sha } })
        return 0
      }
      case path.startsWith('actions/runs?'): {
        const sha = refSha('refs/heads/main')
        if (!path.includes(`head_sha=${sha}&`)) return 95
        if (existsSync(state('runs'))) process.stdout.write(read(state('runs')))
        else
          emit([
            { workflow_runs: defaultGates.map((gate, index) => workflowRun(index + 1, gate, sha)) },
          ])
        return 0
      }
      case path === `git/matching-refs/heads/${FIXTURE_BRANCH}`: {
        const found = ref(branch)
        emit(found.code === 0 ? [{ ref: branch, object: { sha: chomp(found.stdout) } }] : [])
        return 0
      }
      case path.startsWith('pulls?'): {
        const base = optional('list-base', 'main')
        emit(
          !existsSync(state('pull')) || (path.includes('base=main&') && base !== 'main')
            ? [[]]
            : [[showPull(optional('list-sha', ''), 'open', base)]],
        )
        return 0
      }
      case path === 'pulls/7': {
        const count = Number(optional('pull-reads', '0')) + 1
        write(state('pull-reads'), lines(String(count)))
        const entries = optional('pull-sequence', '').split('\n')
        const [sha, status, baseRef, baseRepo] =
          entries[Math.min(count, entries.length) - 1]!.split(/[ \t]+/)
        emit(showPull(sha, status, baseRef, baseRepo))
        return 0
      }
      case path === 'user/42':
        emit({ type: 'Bot', id: 42, login: 'kit-ci[bot]' })
        return 0
      case path.startsWith('issues/7/comments?'):
        emit([json(state('comments'))])
        return 0
      default:
        console.error(`unexpected fake gh operation: ${method} ${path}`)
        return 94
    }
  }
  if (method === 'GET') return get()
  switch (`${method} ${path}`) {
    case 'POST pulls':
    case 'PATCH pulls/7': {
      const data = payload()
      if (method === 'POST')
        assert(
          data.head === FIXTURE_BRANCH && data.base === 'main',
          'POST must target main from the proposal branch',
        )
      writeJson(state('pull'), { ...data, number: 7, state: 'open' })
      emit(showPull())
      return 0
    }
    case 'POST issues/7/comments':
      writeJson(state('comments.next'), [
        ...json(state('comments')),
        { ...payload(), id: 101, user: { id: 42 } },
      ])
      renameSync(state('comments.next'), state('comments'))
      emit({})
      return 0
    case 'PATCH issues/comments/101': {
      const update = payload()
      writeJson(
        state('comments.next'),
        json(state('comments')).map((comment: { id: number }) =>
          comment.id === 101 ? { ...comment, ...update } : comment,
        ),
      )
      renameSync(state('comments.next'), state('comments'))
      emit({})
      return 0
    }
    default:
      console.error(`unexpected fake gh operation: ${method} ${path}`)
      return 94
  }
}

function executable(path: string, source: string) {
  write(path, `#!${process.execPath} --no-env-file\n${source}`)
  chmodSync(path, 0o755)
}

interface Fixture {
  readonly base: string
  readonly env: NodeJS.ProcessEnv
  repo: string
  source: string
  script: string
  out: string
  state(name: string): string
  file(path: string): string
  gitAt(cwd: string, ...args: string[]): string
  git(...args: string[]): string
  remote(...args: string[]): string
  localShow(ref: string, cwd?: string): Buffer
  remoteShow(ref: string): Buffer
  head(): string
  hasHead(): boolean
  pull(): { title: string; body: string }
  writes(): string
  expect(text: string): void
  reject(text: string): void
  origin(): void
  commit(message: string): void
  entries(...notes: string[]): void
  invoke(args: string[], extra?: NodeJS.ProcessEnv, cwd?: string): number
  ok(args: string[], extra?: NodeJS.ProcessEnv, cwd?: string): void
  apply(args?: string[], extra?: NodeJS.ProcessEnv): void
  refuse(args: string[], message: string, extra?: NodeJS.ProcessEnv): void
  refuseApply(message: string): void
  assertRefused(message: string, args: string[], extra?: NodeJS.ProcessEnv): void
  noProposal(): void
  grammarRejected(line: number, rule: string): void
  closingRejected(): void
  preserved(tag: string): void
  dryRunPatch(): void
  fullAction(): void
  maintainerPreserved(sha: string): void
}

function makeFixture(tmp: string, name: string): Fixture {
  const dir = join(tmp, name)
  const state = (name: string) => join(dir, name)
  const env = {
    ...hermeticGitEnv(),
    PATH: `${join(tmp, 'bin')}:${process.env.PATH}`,
    GITHUB_REPOSITORY: 'fixture/kit',
    FIXTURE_BRANCH: 'release/kit',
    STATE: dir,
    GH_TOKEN: fixtureReadToken,
    RELEASE_BOT_USER_ID: '42',
    KIT_RELEASE_TEST_POLL_MS: '0',
    GIT_AUTHOR_NAME: 'Maintainer',
    GIT_AUTHOR_EMAIL: 'maintainer@example.invalid',
    GIT_COMMITTER_NAME: 'Maintainer',
    GIT_COMMITTER_EMAIL: 'maintainer@example.invalid',
    // Test committer (not author or local calendar) dates independently of the clock.
    GIT_AUTHOR_DATE: '2026-01-02T10:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-02T23:45:00-05:00',
    GIT_ALLOW_PROTOCOL: 'file',
    GITHUB_OUTPUT: undefined,
    RELEASE_WRITE_TOKEN: undefined,
    FIXTURE_CLOCK: undefined,
  } satisfies NodeJS.ProcessEnv
  const gitShow = (args: string[]) => {
    const result = spawnSync('git', args, { env })
    if (result.error) throw result.error
    assert.equal(result.status, 0, result.stderr.toString())
    return result.stdout
  }
  const f: Omit<Fixture, 'base'> = {
    state,
    env,
    repo: state('work'),
    source: '',
    script: releaseScript,
    out: '',
    gitAt: (cwd: string, ...args: string[]) => chomp(checked('git', ['-C', cwd, ...args], { env })),
    git: (...args: string[]) => f.gitAt(f.repo, ...args),
    localShow: (ref: string, cwd = f.repo) => gitShow(['-C', cwd, 'show', ref]),
    remote: (...args: string[]) =>
      chomp(checked('git', [`--git-dir=${state('origin.git')}`, ...args], { env })),
    remoteShow: (ref: string) => gitShow([`--git-dir=${state('origin.git')}`, 'show', ref]),
    head: () => f.remote('rev-parse', '--verify', `refs/heads/${env.FIXTURE_BRANCH}`),
    hasHead: () =>
      run(
        'git',
        [
          `--git-dir=${state('origin.git')}`,
          'rev-parse',
          '--verify',
          `refs/heads/${env.FIXTURE_BRANCH}`,
        ],
        { env },
      ).code === 0,
    file: (path: string) => join(f.repo, path),
    pull: () => json(state('pull')) as { title: string; body: string },
    writes: () => chomp(read(state('writes'))),
    expect: (text: string) => assert(f.out.includes(text), `missing output: ${text}`),
    reject: (text: string) => assert(!f.out.includes(text), `unexpected output: ${text}`),
    origin() {
      f.git('clone', '-q', '--bare', f.repo, state('origin.git'))
      f.git('remote', 'add', 'origin', state('origin.git'))
      writeJson(state('comments'), [])
      write(state('writes'), '')
    },
    commit(message: string) {
      f.git('add', '.')
      f.git('commit', '-qm', message, '--allow-empty')
      f.git('push', '-q', 'origin', 'main')
      f.source = f.git('rev-parse', 'HEAD')
    },
    entries(...notes: string[]) {
      write(state('notes'), lines('', '### Consumer changes', '', ...notes, ''))
      write(
        f.file('CHANGELOG.md'),
        Buffer.concat([Buffer.from(changelogHeader), bytes(state('notes')), bytes(state('old'))]),
      )
      f.commit('record the pending notes')
    },
    invoke(args: string[], extra: NodeJS.ProcessEnv = {}, cwd = f.repo) {
      const options = extra.FIXTURE_CLOCK ? ['--preload', join(tmp, 'clock.js')] : []
      const result = run(
        process.execPath,
        [
          '--no-env-file',
          `--config=${join(kitRoot, 'config/kit/bunfig.gates.toml')}`,
          ...options,
          f.script,
          ...args,
        ],
        { cwd, env: { ...env, ...extra }, mergeOutput: true },
      )
      f.out = result.stdout
      return result.code
    },
    ok(args: string[], extra?: NodeJS.ProcessEnv, cwd?: string) {
      assert.equal(f.invoke(args, extra, cwd), 0, f.out)
    },
    apply(args: string[] = [], extra?: NodeJS.ProcessEnv) {
      f.ok(['--apply', ...args], { RELEASE_WRITE_TOKEN: fixtureWriteToken, ...extra })
    },
    refuse(args: string[], message: string, extra?: NodeJS.ProcessEnv) {
      assert.notEqual(f.invoke(args, extra), 0, message)
    },
    refuseApply(message: string) {
      f.refuse(['--apply'], message, { RELEASE_WRITE_TOKEN: fixtureWriteToken })
    },
    assertRefused(message: string, args: string[], extra?: NodeJS.ProcessEnv) {
      f.refuse(args, `expected refusal: ${message}`, extra)
      f.expect(message)
    },
    noProposal() {
      assert(
        read(state('writes')).length === 0 && !existsSync(state('pull')),
        'expected no GitHub writes',
      )
      assert(!f.hasHead(), 'expected no proposal branch')
    },
    grammarRejected(line: number, rule: string) {
      f.refuseApply('expected invalid CHANGELOG grammar to stop preparation')
      f.expect(`CHANGELOG.md line ${line}:`)
      f.expect(rule)
      f.noProposal()
    },
    closingRejected() {
      f.refuseApply('expected issue-closing notes to be rejected')
      f.expect('rephrase CHANGELOG.md line')
      f.noProposal()
    },
    preserved(tag: string) {
      const actual = f.remoteShow(`${f.head()}:CHANGELOG.md`)
      const expected = Buffer.concat([
        Buffer.from(`${changelogHeader}\n## kit/${tag} — ${releaseDate}\n`),
        bytes(state('notes')),
        bytes(state('old')),
      ])
      assert(
        actual.equals(expected),
        `expected byte-identical tagged sections and notes (release heading: ${actual.toString().match(/^## kit\/v.*$/m)?.[0] ?? ''})`,
      )
    },
    dryRunPatch() {
      f.ok(['--dry-run'])
      f.expect('chore(release): kit/v0.1.1')
    },
    fullAction() {
      const actual =
        f.pull().body.split('### Product actions\n\n')[1]?.split('\n\n## kit/')[0] ?? ''
      assert(
        Buffer.from(actual).equals(bytes(state('action'))),
        'expected byte-identical Product action bullets apart from pinned destinations',
      )
    },
    maintainerPreserved(sha: string) {
      assert.equal(f.head(), sha, 'expected maintainer head to stay unchanged')
    },
  }
  mkdirSync(f.file('.dev'), { recursive: true })
  f.git('init', '-q', '-b', 'main')
  write(f.file('.dev/stack.yml'), 'release:\n  component: kit\n')
  // Trailing spaces and no final newline detect normalization.
  write(state('old'), '## kit/v0.1.0 — 2026-01-01\n\n- Previously released\n\nOld tail  ')
  write(f.file('CHANGELOG.md'), `${changelogHeader}\n${read(state('old'))}`)
  f.git('add', '.')
  f.git('commit', '-qm', 'initial')
  f.git('tag', '-am', 'baseline', 'kit/v0.1.0')
  for (const tag of ['kit/v0.0.50', 'kit/v999.0.0-rc.1', 'sibling/v900.0.0']) f.git('tag', tag)
  return Object.assign(f, { base: f.git('rev-parse', 'HEAD') })
}
function test(name: string, body: () => void) {
  try {
    body()
  } catch (error) {
    suite.report(name, false)
    throw error
  }
  suite.report(name, true)
}
function refreshFixture(f: Fixture) {
  f.entries('- A patch proposal.')
  f.apply()
  const previous = f.head()
  copyFileSync(f.state('pull'), f.state('original-pull'))
  f.entries('- **Product action:** Follow the new instructions.')
  function metadata() {
    assert.equal(f.writes(), 'POST pulls\nPATCH pulls/7', 'expected exactly one proposal PATCH')
    const { title, body } = f.pull()
    assert(
      title === 'chore(release): kit/v0.2.0' &&
        body.includes(f.source) &&
        body.includes('Follow the new instructions.'),
      'expected the proposal title and body to describe the new source',
    )
  }
  function refresh() {
    assert.equal(
      f.invoke(['--apply'], { RELEASE_WRITE_TOKEN: fixtureWriteToken }),
      0,
      'expected the lagging proposal refresh to succeed',
    )
    assert.notEqual(f.head(), previous, 'expected a new proposal branch head')
    metadata()
  }
  function refused(message: string, reads: number) {
    f.refuseApply('expected an unsafe or unsynced proposal refresh to stop')
    f.expect(message)
    assert.equal(f.writes(), 'POST pulls', 'expected no proposal PATCH')
    exactFile(f.state('pull'), f.state('original-pull'), 'expected unchanged proposal metadata')
    assert.equal(
      chomp(read(f.state('pull-reads'))),
      String(reads),
      'unexpected number of proposal reads',
    )
  }
  return {
    previous,
    metadata,
    refresh,
    refused,
    sequence: (...rows: string[]) => write(f.state('pull-sequence'), lines(...rows)),
    retargetRefused() {
      refused('proposal no longer targets main in this repository', 1)
      assert.equal(f.head(), previous, 'expected no branch update for a retargeted proposal')
    },
  }
}

const grammarCases: [name: string, line: number, rule: string, ...notes: string[]][] = [
  ['fence', 7, 'fences', '```md'],
  ['tilde-fence', 7, 'fences', '  ~~~md'],
  ['nested-fence', 7, 'fences', '- ```md'],
  ['html-comment', 7, 'HTML comments', 'Text <!-- comment -->'],
  ['html-block', 7, 'HTML, blockquotes and tables', '<details>'],
  ['quote', 7, 'HTML, blockquotes and tables', '> quote'],
  ['table', 7, 'HTML, blockquotes and tables', '| table |'],
  ['table-delimiter', 8, 'table delimiter', 'Left | Right', '--- | --- |'],
  ['nested-heading', 8, 'block marker', '- Item', '  ## Nested'],
  ['nested-item', 8, 'block marker', '- Item', '  - Nested'],
  ['lazy', 8, 'plain paragraph', '- Item', 'Lazy continuation'],
  ['reference', 7, 'link reference', '[label]: /url'],
  ['item-reference', 7, 'expected [text](destination)', '- [x]: y'],
  ['multiline-reference', 7, 'link reference', '[label', 'continued]: /url'],
  ['continuation-reference', 8, 'link reference', '- Item', '  [label]: /url'],
  ['setext', 8, 'setext', 'Text', '===='],
  ['thematic', 7, 'thematic breaks', '- - -'],
  ['pipe-free-table', 8, 'table delimiter', 'Column', ':---:'],
  ['tabs', 7, 'only ASCII space and LF', '- Tab\there'],
  ['code', 7, 'indentation', '    code'],
  ['indented-blank', 7, 'indentation', '    '],
  ['star', 7, 'list items', '* Item'],
  ['plus', 7, 'list items', '+ Item'],
  ['ordered', 7, 'list items', '1) Item'],
  ['heading', 7, 'heading', '#### Heading'],
  ['disconnected', 9, 'continuation', '- Item', '', '  Disconnected'],
  ['empty-action', 7, 'Product action marker', '- **Product action:**', '  Migrate the client.'],
  ['action-spaces', 7, 'Product action marker', '- **Product action:**  Migrate the client.'],
  ['near-miss', 7, 'Product action marker', '- **Product action**: Migrate the client.'],
  ['lower-case', 7, 'Product action marker', '- **product action:** Migrate the client.'],
  ['italic-action', 7, 'Product action marker', '- *Product action:* Migrate the client.'],
  [
    'duplicate-unreleased',
    8,
    'duplicate ## Unreleased',
    '- First change',
    '## Unreleased',
    '- **Product action:** Another change.',
  ],
  [
    'duplicate-release',
    10,
    'duplicate release version',
    '## kit/v0.1.0 — 2026-01-02',
    '- Duplicate section',
  ],
  ['inline-release', 8, 'expected canonical', '- First change', '## `kit/v0.1.1` — 2026-01-02'],
  ['nbsp-release', 7, 'only ASCII space and LF', '## kit/v0.1.1\u00a0—\u00a02026-01-02'],
  [
    'formatted-unreleased',
    8,
    'expected canonical',
    '- First change',
    '## **Unreleased**',
    '- **Product action:** Another change.',
  ],
  ['wrong-component', 7, 'expected canonical', '## other-kit/v0.1.1 — 2026-01-02'],
  ['trailing-release', 7, 'expected canonical', '## kit/v0.1.1 — 2026-01-02 '],
  ['ascii-date', 7, 'expected canonical', '## kit/v0.1.1 — ２０２６-01-02'],
  [
    'semver-order',
    8,
    'strictly descending',
    '## kit/v0.2.0 — 2026-01-02',
    '## kit/v0.10.0 — 2026-01-03',
  ],
  ['unreleased-first', 3, 'first ## heading', '- First change'],
  ['html-decimal', 7, 'HTML character references', '- **Product&#32;action:** Migrate.'],
  ['html-hex', 8, 'HTML character references', '- Item', '  More&nbsp information&#x20;here.'],
  ['html-named', 7, 'HTML character references', '### Named &nbsp; text'],
  [
    'literal-url',
    7,
    'bare URLs are not allowed',
    '- Visit https://example.com/[label](docs/page.md).',
  ],
  ['angle-autolink', 7, '< is not allowed', '- Read [<https://example.com>](docs/relative.md).'],
  [
    'inline-html',
    7,
    '< is not allowed',
    '- Keep <span title="[fake](docs/fake.md)">literal</span>.',
  ],
  ['html-bracket', 7, '< is not allowed', '- Read [<span title="]">label</span>](docs/real.md).'],
  ['unicode-line', 7, 'only ASCII space and LF', '- Keep `code\u2028- [x](y)`.'],
  ['code-line', 7, 'same backtick run on the same line', '- Keep `code', '  with [x](y)`.'],
  ['separator-control', 7, 'only ASCII space and LF', '- Keep `x\u0085y`.'],
  ['crlf', 7, 'only ASCII space and LF', '- Record a CRLF\r'],
  ['nbsp-title', 7, 'only ASCII space and LF', '- Read [x](docs/page.md "title"\u00a0).'],
  ['title', 7, 'no title', '- Read [x](docs/page.md "title").'],
  ['angle-destination', 7, 'non-empty destination', '- Read [x](<docs/page.md>).'],
  ['empty-destination', 7, 'non-empty destination', '- Read [x]().'],
  ['empty-angle', 7, 'non-empty destination', '- Read [x](<> "t").'],
  ['query-only', 7, 'HTTPS URL, a fragment, or a relative path', '- Read [x](?plain=1).'],
  ['root-relative', 7, 'HTTPS URL, a fragment, or a relative path', '- Read [x](/docs/page.md).'],
  [
    'protocol-relative',
    7,
    'HTTPS URL, a fragment, or a relative path',
    '- Read [x](//example.com).',
  ],
  [
    'other-scheme',
    7,
    'HTTPS URL, a fragment, or a relative path',
    '- Read [x](mailto:kit@example.com).',
  ],
  ['shortcut', 7, 'expected [text](destination)', '- Read [x].'],
  ['unmatched-code', 7, 'same backtick run on the same line', '- Keep ``code`.'],
  ['escaped-bracket', 7, 'backslashes are not allowed', '- Keep \\[x](y).'],
  ['bare-www', 7, 'bare URLs are not allowed', '- Visit www.example.com.'],
  ['bare-mailto', 7, 'bare URLs are not allowed', '- Send to mailto:kit@example.com.'],
]

interface ReleaseWorkflow {
  permissions: Record<string, string>
  jobs: {
    prepare: {
      if: string
      permissions: Record<string, string>
      env: Record<string, string>
      steps: {
        id?: string
        if?: string
        uses?: string
        env: Record<string, string>
        with: Record<string, string | number | boolean>
        run: string
      }[]
    }
  }
}

function readWorkflow(path: string) {
  return Bun.YAML.parse(read(path)) as ReleaseWorkflow
}

function eligibilityStep(workflow: ReleaseWorkflow) {
  const steps = workflow.jobs.prepare.steps
  const step = steps.find((step) => step.id === 'eligible')!
  assert(
    steps[0]!.with.ref === 'main' &&
      step.env.GH_TOKEN === `\${{ github.token }}` &&
      step.env.REQUESTED_SHA ===
        `\${{ github.event_name == 'workflow_dispatch' && inputs.sha || '' }}`,
    'eligibility must read with github.token and only bind a SHA for explicit dispatches',
  )
  return chomp(step.run)
}
function runWorkflow(f: Fixture, step: string, args: string[], extra: NodeJS.ProcessEnv) {
  const result = run('bash', [...args, '-c', step], {
    cwd: f.repo,
    env: { ...f.env, ...extra },
    mergeOutput: true,
  })
  f.out = result.stdout
  return result.code
}
function runEligibility(f: Fixture, step: string, requested: string, extra?: NodeJS.ProcessEnv) {
  return runWorkflow(f, step, [], {
    REQUESTED_SHA: requested,
    GITHUB_OUTPUT: f.state('eligible-output'),
    ...extra,
  })
}
function eventFixture(f: Fixture, sha: string) {
  const path = f.state('event.json')
  writeJson(path, {
    workflow_run: { head_sha: sha, event: 'push', head_branch: 'main', conclusion: 'success' },
  })
  return path
}

function runKitCases(tmp: string, kitEligibility: () => string) {
  const fixture = (name: string) => {
    const f = makeFixture(tmp, name)
    f.origin()
    return f
  }
  const writeOutput = join(tmp, 'patch/workflow-output')
  test('ancestral baseline, pending-only scope, patch bump, byte safety and no tag writes', () => {
    const f = fixture('patch')
    f.entries('- Standard change')
    const remoteBefore = f.remote('show-ref', '--tags')
    // A greater version outside source ancestry cannot become the baseline.
    f.git('switch', '-qc', 'unrelated', f.base)
    f.git('commit', '-qm', 'side', '--allow-empty')
    f.git('tag', 'kit/v9.0.0')
    const localBefore = f.git('show-ref', '--tags')
    f.git('switch', '-q', 'main')
    f.dryRunPatch()
    f.expect('eligibility: not checked (dry-run)')
    f.expect(`Base tag: \`kit/v0.1.0\` (\`${f.base}\`)`)
    f.expect(`Source SHA: \`${f.source}\``)
    f.expect('Commits in range: 1')
    f.expect('Standard change')
    f.reject('Previously released')
    assert.equal(read(f.state('writes')), '')
    f.ok(['--plan'], { GITHUB_OUTPUT: writeOutput })
    assert.equal(chomp(read(writeOutput)), 'write=true')
    assert.equal(read(f.state('writes')), '')
    f.apply()
    f.preserved('v0.1.1')
    assert.equal(f.git('show-ref', '--tags'), localBefore)
    assert.equal(f.remote('show-ref', '--tags'), remoteBefore)
  })
  test('minor bump, untrusted notes as data, one-commit branch, idempotent refresh and metadata-only repair', () => {
    const f = fixture('minor')
    const notes = [
      '- **Product action:** Set a header.',
      `- \${{ secrets.FAKE }}; $(touch dangerous)`,
      '- ::error::printed as data',
    ]
    f.entries(...notes)
    f.ok(['--dry-run'])
    f.expect('chore(release): kit/v0.2.0')
    f.expect(notes[0]!)
    f.reject('::error::')
    f.apply()
    f.preserved('v0.2.0')
    assert(notes.every((note) => f.pull().body.includes(note)))
    assert(!exists(f.file('dangerous')))
    const first = f.head()
    assert.equal(f.remote('rev-list', '--parents', '-1', first), `${first} ${f.source}`)
    assert.equal(
      f.remote('diff-tree', '--no-commit-id', '--name-only', '-r', first),
      'CHANGELOG.md',
    )
    assert.equal(f.pull().title, f.remote('show', '-s', '--format=%s', first))
    f.apply()
    assert.equal(f.head(), first)
    assert.equal(f.writes(), 'POST pulls')
    rmSync(writeOutput, { force: true })
    f.ok(['--plan'], { GITHUB_OUTPUT: writeOutput })
    assert(!exists(writeOutput))
    f.entries('- **Product action:** Set a different header.')
    f.apply()
    const refreshed = f.head()
    assert.notEqual(refreshed, first)
    assert.equal(f.remote('rev-parse', `${refreshed}^1`), f.source)
    assert.equal(f.writes(), 'POST pulls\nPATCH pulls/7')
    writeJson(f.state('pull'), { ...f.pull(), title: 'stale metadata' })
    f.apply()
    assert.equal(f.head(), refreshed)
    assert.equal(f.pull().title, 'chore(release): kit/v0.2.0')
    assert.equal(f.writes(), 'POST pulls\nPATCH pulls/7\nPATCH pulls/7')
  })
  const changed = 'proposal changed; rerun release preparation'
  const recovery = 'workflow_dispatch without sha'
  const retargeted = 'proposal no longer targets main in this repository'
  test('refresh waits for a lagging PR head before patching the title and body once', () => {
    const f = fixture('lagging-after-push'),
      r = refreshFixture(f)
    r.sequence('- open', `${r.previous} open`, `${r.previous} open`, '- open')
    r.refresh()
    assert.equal(chomp(read(f.state('pull-reads'))), '4')
  })
  test('a third PR head stops the refresh without a PATCH', () => {
    const f = fixture('third-head-after-push'),
      r = refreshFixture(f)
    r.sequence('- open', `${r.previous} open`, `${f.base} open`, '- open')
    r.refused(changed, 3)
  })
  test('a PR closing during the wait stops the refresh without a PATCH', () => {
    const r = refreshFixture(fixture('closed-during-wait'))
    r.sequence('- open', `${r.previous} open`, '- closed', '- open')
    r.refused(changed, 3)
  })
  test('a PR head that never syncs stops after the bound and names the dispatch recovery', () => {
    const r = refreshFixture(fixture('never-syncs-after-push'))
    r.sequence('- open', `${r.previous} open`)
    r.refused(recovery, 17)
  })
  test('reconciliation waits for a stale list result to sync and repairs metadata without a push', () => {
    const f = fixture('lagging-at-start'),
      r = refreshFixture(f)
    r.sequence('- open', `${r.previous} open`)
    r.refused(recovery, 17)
    const refreshed = f.head()
    write(f.state('list-sha'), lines(r.previous))
    r.sequence(`${r.previous} open`, '- open')
    rmSync(f.state('pull-reads'))
    f.apply()
    assert.equal(f.head(), refreshed)
    assert.equal(chomp(read(f.state('pull-reads'))), '3')
    r.metadata()
  })
  test('reconciliation stops before pushing if the start heads never converge', () => {
    const f = fixture('never-syncs-at-start'),
      r = refreshFixture(f)
    write(f.state('list-sha'), lines(f.base))
    r.sequence(`${f.base} open`)
    r.refused(recovery, 16)
    assert.equal(f.head(), r.previous)
  })
  test('a stale list entry for a retargeted PR cannot authorize a branch update or PATCH', () => {
    const r = refreshFixture(fixture('retargeted-at-start'))
    r.sequence('- open staging')
    r.retargetRefused()
  })
  test('an open PR visibly targeting staging blocks branch updates and duplicate proposals', () => {
    const f = fixture('retargeted-visible'),
      r = refreshFixture(f)
    write(f.state('list-base'), lines('staging'))
    r.sequence('- open staging')
    f.refuseApply('expected refusal of an open proposal targeting staging')
    f.expect(retargeted)
    assert.equal(f.head(), r.previous)
    assert.equal(f.writes(), 'POST pulls')
    exactFile(f.state('pull'), f.state('original-pull'))
  })
  test('a detail response targeting main in another repository cannot authorize a branch update or PATCH', () => {
    const r = refreshFixture(fixture('wrong-base-repo-at-start'))
    r.sequence('- open main other/kit')
    r.retargetRefused()
  })
  test('a PR retargeted during the post-push wait cannot authorize a PATCH', () => {
    const f = fixture('retargeted-during-wait'),
      r = refreshFixture(f)
    r.sequence('- open', `${r.previous} open`, '- open staging')
    r.refused(retargeted, 3)
    assert.notEqual(f.head(), r.previous)
  })
  test('issue-closing keywords in generated notes stop before writing', () => {
    for (const closing of [
      'Closes fixture/kit#7',
      'FiXeD: [issue](https://github.com/fixture/kit/issues/7)',
      'resolve: [pull request](https://github.com/fixture/kit/pull/7)',
      'Resolves\n  fixture/kit#7',
    ]) {
      const f = fixture(`closing-${closing.split(/[ :]/)[0]}`)
      f.entries(`- ${closing}`)
      f.closingRejected()
    }
  })
  test('neutral references stay verbatim; metadata and checklist precede generated Markdown', () => {
    const f = fixture('neutral-reference')
    write(f.state('old'), '')
    f.entries('- Refs fixture/kit#7')
    f.apply()
    const { body } = f.pull()
    // jq compares missing indices (null) before numbers.
    const index = (text: string) => body.indexOf(text)
    assert(
      index('Proposed tag:') < index('### Manual publication') &&
        index('Publish the GitHub Release') < index('### Product actions') &&
        index('### Product actions') < index('- Refs fixture/kit#7'),
    )
  })
  for (const [invalid, line, rule, ...notes] of grammarCases)
    test(`invalid ${invalid} fails preparation and the doc gate`, () => {
      const f = fixture(`grammar-${invalid}`)
      f.entries(...notes)
      if (invalid === 'unreleased-first') {
        const path = f.file('CHANGELOG.md')
        write(
          path,
          `# Changelog\n\n## kit/v0.2.0 — 2026-01-02\n${read(path).split('\n').slice(2).join('\n')}`,
        )
        f.commit('put a release before Unreleased')
      }
      f.grammarRejected(line, rule)
      f.refuse(['--check-changelog'], `doc gate accepted ${invalid}`)
      f.expect(`CHANGELOG.md line ${line}:`)
    })
  test('same-text heading substitution fails before writing', () => {
    const f = fixture('same-text-heading-substitution')
    f.entries(
      '- First pending note',
      '<!--',
      '## kit/v0.1.0 — 2026-01-01',
      '-->',
      '- Second pending note',
      '- A nested fence',
      '  ~~~',
    )
    f.grammarRejected(8, 'HTML comments')
  })
  test('same-count marker substitution fails before writing', () => {
    const f = fixture('same-count-marker-substitution')
    f.entries(
      '<!--',
      '- **Product action:** Draft instruction.',
      '-->',
      '- **Product action:**',
      '  Carry out the real migration.',
    )
    f.grammarRejected(7, 'HTML comments')
  })
  test('the grammar also checks tagged sections', () => {
    const f = fixture('invalid-tagged-section')
    append(f.state('old'), '\n\n> Forbidden in a tagged section')
    f.entries('- Valid unreleased change')
    f.grammarRejected(15, 'HTML, blockquotes and tables')
  })
  test('the complete multiline Product action appears in the PR summary', () => {
    const f = fixture('multiline-action')
    const action = [
      '- **Product action:** Set the header.',
      '  Restart the client.',
      '  Verify the response.',
    ]
    f.entries(
      ...action,
      '- This is a long ordinary description with the **Product action:** phrase later in the same line.',
    )
    write(f.state('action'), action.join('\n'))
    f.ok(['--check-changelog'])
    f.apply()
    f.preserved('v0.2.0')
    f.fullAction()
  })
  test('a link or code span in a Product action keeps the marker verbatim', () => {
    const f = fixture('marker-before-inline-markup')
    const action = [
      '- **Product action:** [migration](#guide)',
      '  "title"',
      '- **Product action:** Keep ```sh ` [x](y)``` as an example.',
    ]
    f.entries(...action)
    write(f.state('action'), action.join('\n'))
    f.ok(['--check-changelog'])
    f.apply()
    f.fullAction()
  })
  test('proposal destinations pin to the source SHA without changing Markdown or commit bytes', () => {
    const f = fixture('release-links')
    const relative =
      '- **Product action:** Follow the [manual Kit sync](docs/kit/product-consumer-contract.md#pulling-kit-upgrades).'
    const image =
      '  See ![diagram](images/flow%20chart.svg) and the [guide with `]`](docs/guide.md).'
    const literal =
      '- Keep `[single](../example.md)` and ``literal ` [double](../example.md)`` and `<span> \\[x](y) https://example.com`.'
    const external = '- Keep [HTTPS](https://example.com/doc?q=1#heading) and [anchor](#heading).'
    f.entries(
      relative,
      image,
      literal,
      external,
      '- [Kit docs](docs/kit/README.md?next=%2Fdocs#part%2e1)',
    )
    const pin = `https://github.com/fixture/kit/blob/${f.source}`
    const relativePinned = `- **Product action:** Follow the [manual Kit sync](${pin}/docs/kit/product-consumer-contract.md#pulling-kit-upgrades).`
    const imagePinned = `  See ![diagram](${pin}/images/flow%20chart.svg) and the [guide with \`]\`](${pin}/docs/guide.md).`
    write(f.state('action'), `${relativePinned}\n${imagePinned}`)
    f.apply()
    f.fullAction()
    const expected = lines(
      '',
      '### Consumer changes',
      '',
      relativePinned,
      imagePinned,
      literal,
      external,
      `- [Kit docs](${pin}/docs/kit/README.md?next=%2Fdocs#part%2e1)`,
      '',
    )
    const actual = f
      .pull()
      .body.split('\n\n## kit/')[1]
      ?.replace(/^[^\n]*\n/, '')
    assert.equal(
      actual,
      expected,
      'expected byte-identical full notes apart from pinned destinations',
    )
    f.preserved('v0.2.0')
    f.ok(['--dry-run'])
    f.expect(relativePinned)
    f.git('remote', 'set-url', 'origin', 'git@github.com:fixture/kit.git')
    f.ok(['--dry-run'], { GITHUB_REPOSITORY: undefined })
    f.expect(relativePinned)
    f.git('remote', 'set-url', 'origin', f.state('origin.git'))
    f.ok(['--dry-run'], { GITHUB_REPOSITORY: undefined })
    f.expect('cannot identify a GitHub repository')
    f.expect(relative)
  })
  test('relative paths reject empty and dot segments and encoded separators, dots, and percent signs', () => {
    const f = fixture('invalid-relative-path')
    for (const target of [
      'docs/kit//../README.md',
      'docs/kit//README.md',
      'docs/kit/',
      'docs/kit/%2e%2e/README.md',
      './docs/x.md',
      'docs/x/./y.md',
      'docs/../../outside.md',
      'docs/x%2Fy.md',
      'docs/x%5Cy.md',
      'docs/file%2Emd',
      'docs/x%252fy.md',
    ]) {
      f.entries(`- Read [Kit docs](${target}).`)
      const rule =
        target.includes('//') || target.endsWith('/')
          ? 'use a relative path without doubled or trailing slashes'
          : 'use a repository-root-relative path without . or .. segments or encoded /, backslash, . or %'
      const diagnostic = `release-prepare: CHANGELOG.md line 7: ${rule}: ${target}`
      f.grammarRejected(7, rule)
      assert(f.out.split('\n').includes(diagnostic))
      f.refuse(['--check-changelog'], 'doc gate accepted an ambiguous relative path')
      assert(f.out.split('\n').includes(diagnostic))
    }
  })
  test('an already merged release section waits for manual tagging', () => {
    const f = fixture('pending-publication')
    const old = f.state('old')
    write(old, `\n## kit/v0.1.1 — 2026-01-02\n\n- Merged, not tagged\n${read(old)}`)
    f.entries('- **Product action:** New migration after the merged patch.')
    f.apply()
    for (const note of ['::warning::', 'kit/v0.1.1', 'publish its tag first']) f.expect(note)
    f.noProposal()
  })
  const offMainTag = (f: Fixture, tag: string) => {
    f.git('switch', '-qc', 'unrelated', f.base)
    f.git('commit', '-qm', 'off main', '--allow-empty')
    f.git('tag', tag)
    f.git('switch', '-q', 'main')
  }
  test('an existing tag off the source history blocks the proposal without moving tags', () => {
    const f = fixture('colliding-tag')
    f.entries('- Next patch')
    offMainTag(f, 'kit/v0.1.1')
    const local = f.git('show-ref', '--tags'),
      remote = f.remote('show-ref', '--tags')
    f.refuseApply('expected a tag collision to fail')
    f.expect('tag kit/v0.1.1 already exists')
    f.noProposal()
    assert.equal(f.git('show-ref', '--tags'), local)
    assert.equal(f.remote('show-ref', '--tags'), remote)
  })
  test('a tag off main cannot make the proposed CHANGELOG go out of version order', () => {
    const f = fixture('older-than-latest-heading')
    const old = f.state('old')
    write(old, `## kit/v0.10.0 — 2026-01-02\n\n- Newer release\n\n${read(old)}`)
    f.entries('- New change with a bare &')
    offMainTag(f, 'kit/v0.10.0')
    f.ok(['--check-changelog'])
    f.refuseApply('expected a proposal older than the latest section to fail')
    f.expect('must be newer than the latest CHANGELOG release kit/v0.10.0')
    f.noProposal()
  })
  test('a merge of main cannot move a pending entry into the tagged section; the release proposal passes', () => {
    const f = fixture('merge-into-tagged-section')
    const path = f.file('CHANGELOG.md')
    f.entries('- Released change')
    f.git('switch', '-qc', 'feature')
    write(path, read(path).replace('- Released change\n', '- Released change\n- Branch change\n'))
    f.git('commit', '-qam', 'record a pending branch change')
    f.git('switch', '-q', 'main')
    f.apply()
    f.git('fetch', '-q', 'origin', 'release/kit')
    f.git('switch', '-q', '--detach', 'FETCH_HEAD')
    f.ok(['--check-changelog'])
    f.expect(
      'released sections match their tags (1 compared); newer sections not compared: kit/v0.1.1\n',
    )
    f.git('switch', '-q', 'main')
    f.git('merge', '-q', '--no-ff', '-m', 'merge the release proposal', 'FETCH_HEAD')
    f.git('tag', '-am', 'kit/v0.1.1', 'kit/v0.1.1')
    f.ok(['--check-changelog'])
    f.expect('released sections match their tags (2 compared)\n')
    f.git('switch', '-q', 'feature')
    // Git applies the branch entry inside the new release section without a conflict.
    f.git('merge', '-q', '--no-edit', 'main')
    const moved =
      'CHANGELOG.md line 10: section kit/v0.1.1 differs from tag kit/v0.1.1; restore its tagged text and move new entries under ## Unreleased'
    f.assertRefused(moved, ['--check-changelog'])
    const notCompared =
      'no kit/vX.Y.Z tag is merged into HEAD; released sections not compared (fetch tags and full history to compare them)'
    const untagged = f.state('untagged-clone')
    f.git('clone', '-q', '--no-tags', '--single-branch', '--branch', 'feature', f.repo, untagged)
    f.ok(['--check-changelog'], {}, untagged)
    f.expect(notCompared)
    f.gitAt(untagged, 'fetch', '-q', '--tags', 'origin')
    assert.notEqual(f.invoke(['--check-changelog'], {}, untagged), 0, 'fetched tags were ignored')
    f.expect(moved)
    const shallowNote =
      'shallow clone; released sections not compared (fetch tags and full history to compare them)'
    const shallow = f.state('shallow-clone')
    f.git('clone', '-q', '--depth', '1', '--branch', 'feature', `file://${f.repo}`, shallow)
    f.ok(['--check-changelog'], {}, shallow)
    f.expect(shallowNote)
    f.gitAt(shallow, 'fetch', '-q', '--tags', 'origin')
    f.ok(['--check-changelog'], {}, shallow)
    f.expect(shallowNote)
    f.gitAt(shallow, 'fetch', '-q', '--unshallow', 'origin')
    assert.notEqual(f.invoke(['--check-changelog'], {}, shallow), 0, 'full history was ignored')
    f.expect(moved)
    write(
      path,
      read(path)
        .replace('- Branch change\n', '')
        .replace('## Unreleased\n', '## Unreleased\n\n- Branch change\n'),
    )
    f.ok(['--check-changelog'])
    f.expect('released sections match their tags (2 compared)\n')
  })
  test('a released section matches its own tag and cannot change, disappear or gain an untagged neighbour; tags outside HEAD are ignored', () => {
    const f = fixture('released-history')
    const path = f.file('CHANGELOG.md')
    const old = read(f.state('old'))
    const released = `${changelogHeader}\n## kit/v0.2.0 — 2026-01-02\n\n- Minor release\n\n${old}`
    write(path, released)
    f.commit('release kit/v0.2.0')
    f.git('tag', '-am', 'kit/v0.2.0', 'kit/v0.2.0')
    f.ok(['--check-changelog'])
    f.expect('released sections match their tags (2 compared)\n')
    const refused = (text: string, message: string) => {
      write(path, text)
      f.assertRefused(message, ['--check-changelog'])
    }
    refused(
      released.replace('— 2026-01-02', '— 2026-01-03'),
      'CHANGELOG.md line 5: section kit/v0.2.0 differs from tag kit/v0.2.0',
    )
    refused(
      released.replace('## kit/v0.2.0', '## kit/v0.2.1'),
      'CHANGELOG.md: section kit/v0.2.0, published at tag kit/v0.2.0, is missing; restore it',
    )
    refused(
      released.replace(old, ''),
      'CHANGELOG.md: section kit/v0.1.0, published at tag kit/v0.1.0, is missing; restore it',
    )
    refused(
      released.replace('- Minor release\n', '- Minor release\n- Moved before the next heading\n'),
      'CHANGELOG.md line 8: section kit/v0.2.0 differs from tag kit/v0.2.0',
    )
    refused(
      released.replace(
        '## kit/v0.1.0',
        '## kit/v0.1.5 — 2026-01-02\n\n- Inserted below a released section\n\n## kit/v0.1.0',
      ),
      'CHANGELOG.md line 9: section kit/v0.1.5 sits below released section kit/v0.2.0',
    )
    write(path, released)
    f.git('switch', '-qc', 'parallel-release')
    write(
      path,
      `${changelogHeader}\n## kit/v0.3.0 — 2026-01-03\n\n- Parallel release\n\n${released.slice(changelogHeader.length + 1).replace('- Minor release', '- Rewritten release')}`,
    )
    f.git('commit', '-qam', 'release kit/v0.3.0 outside main')
    f.git('tag', '-am', 'kit/v0.3.0', 'kit/v0.3.0')
    f.git('switch', '-q', 'main')
    f.ok(['--check-changelog'])
    f.expect('released sections match their tags (2 compared)\n')
    // A newer tag that carries a rewritten section does not replace that section's own tag.
    write(
      path,
      `${changelogHeader}\n## kit/v0.2.1 — 2026-01-03\n\n- Patch release\n\n${released.slice(changelogHeader.length + 1).replace('- Minor release', '- Rewritten release')}`,
    )
    f.commit('release kit/v0.2.1 with a rewritten section')
    f.git('tag', '-am', 'kit/v0.2.1', 'kit/v0.2.1')
    f.assertRefused('CHANGELOG.md line 11: section kit/v0.2.0 differs from tag kit/v0.2.0', [
      '--check-changelog',
    ])
    write(path, read(path).replace('- Rewritten release', '- Minor release'))
    f.ok(['--check-changelog'])
    f.expect('released sections match their tags (3 compared)\n')
  })
  test('a tag whose CHANGELOG fails the current grammar is no reference', () => {
    const f = fixture('legacy-tag')
    const path = f.file('CHANGELOG.md')
    const old = read(f.state('old'))
    write(path, `${changelogHeader}\n## kit/v0.2.0 - 2026-01-02\n\n- Minor release\n\n${old}`)
    f.commit('release kit/v0.2.0 with a legacy heading')
    f.git('tag', '-am', 'kit/v0.2.0', 'kit/v0.2.0')
    const canonical = `${changelogHeader}\n## kit/v0.2.1 — 2026-01-03\n\n- Patch release\n\n## kit/v0.2.0 — 2026-01-02\n\n- Minor release\n\n${old}`
    write(path, canonical)
    f.commit('release kit/v0.2.1')
    f.git('tag', '-am', 'kit/v0.2.1', 'kit/v0.2.1')
    f.ok(['--check-changelog'])
    f.expect(
      'released sections match their tags (3 compared); tags skipped (CHANGELOG fails the current grammar): kit/v0.2.0\n',
    )
    write(path, canonical.replace('- Minor release', '- Rewritten release'))
    f.assertRefused('CHANGELOG.md line 11: section kit/v0.2.0 differs from tag kit/v0.2.1', [
      '--check-changelog',
    ])
  })
  test('empty Unreleased makes no proposal', () => {
    const f = fixture('empty')
    f.commit('no unreleased notes')
    f.apply()
    f.expect('no unreleased changes')
    assert.equal(read(f.state('writes')), '')
    assert(!f.hasHead(), 'an empty Unreleased created a proposal branch')
  })
  test('maintainer commits preserve head and PR; marked comment is idempotent and updated in place', () => {
    const f = fixture('human')
    f.entries('- Pending change')
    f.apply()
    const human = addMaintainer(f, 'keep the maintainer notes', 'human edit\n')
    f.apply()
    assert.equal(f.writes(), 'POST pulls')
    copyFileSync(f.state('pull'), f.state('initial-pull'))
    f.commit('advance main past the edited proposal')
    f.apply()
    f.maintainerPreserved(human)
    exactFile(f.state('pull'), f.state('initial-pull'))
    let comments = json(f.state('comments'))
    assert.equal(comments.length, 1)
    assert.equal(
      comments[0].body,
      `<!-- kit-release-proposal -->\nThis release proposal is behind main at \`${f.source}\`. Refresh it manually to preserve maintainer commits.`,
    )
    f.apply()
    assert.equal(f.writes(), 'POST pulls\nPOST issues/7/comments')
    f.commit('advance main again')
    f.apply()
    f.maintainerPreserved(human)
    comments = json(f.state('comments'))
    assert.equal(comments.length, 1)
    assert(comments[0].body.includes(f.source))
    assert.equal(f.writes(), 'POST pulls\nPOST issues/7/comments\nPATCH issues/comments/101')
  })
  test('Product tree returns before any GitHub call', () => {
    const f = fixture('product')
    f.entries('- Would otherwise release')
    mkdirSync(f.file('config/product'), { recursive: true })
    writeJson(f.file(inheritancePath), {})
    f.commit('mark Product tree')
    f.apply([], { GH_TOKEN: '' })
    f.expect('Product tree; skipped')
    assert.equal(read(f.state('writes')), '')
  })
  const f = fixture('eligibility')
  f.entries('- Would otherwise release')
  const old = f.source
  f.git('switch', '-qc', 'side')
  f.git('commit', '-qm', 'side', '--allow-empty')
  const side = f.git('rev-parse', 'HEAD')
  f.git('switch', '-q', 'main')
  f.git('merge', '-q', '--no-ff', '-m', 'merge side', 'side')
  f.git('push', '-q', 'origin', 'main')
  f.source = f.git('rev-parse', 'HEAD')
  test('stale completion wakes the current tip; stale explicit dispatch is skipped', () => {
    // Run the checked-in workflow shell, not a port of its decisions.
    const event = eventFixture(f, old),
      output = f.state('eligible-output')
    assert.equal(
      runEligibility(f, kitEligibility(), '', {
        GITHUB_EVENT_NAME: 'workflow_run',
        GITHUB_EVENT_PATH: event,
      }),
      0,
      f.out,
    )
    assert.equal(chomp(read(output)), `sha=${f.source}`)
    rmSync(output)
    assert.equal(
      runEligibility(f, kitEligibility(), old, {
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_EVENT_PATH: event,
      }),
      0,
      f.out,
    )
    f.expect('Requested source is not the current first-parent tip')
    assert(!exists(output))
  })
  test('stale first-parent, merged side parent, failed, pending and missing push evidence are ineligible', () => {
    for (const ineligible of [old, side]) {
      f.apply(['--sha', ineligible])
      f.expect('not the current first-parent tip')
    }
    for (const conclusion of ['failure', null, 'success']) {
      const runs = [
        workflowRun(1, defaultGates[0]!, f.source),
        workflowRun(2, defaultGates[1]!, f.source, 'pull_request'),
      ]
      if (conclusion !== 'success')
        runs.push(workflowRun(3, defaultGates[1]!, f.source, 'push', conclusion))
      writeJson(f.state('runs'), [{ workflow_runs: runs }])
      f.apply()
      f.expect('not both green for this main push')
    }
    assert.equal(read(f.state('writes')), '')
  })
}

function addMaintainer(f: Fixture, subject: string, edit?: string) {
  f.git('fetch', '-q', 'origin', 'release/kit')
  f.git('switch', '-qc', 'maintainer', 'FETCH_HEAD')
  if (edit === undefined) f.git('commit', '-qm', subject, '--allow-empty')
  else {
    append(f.file('CHANGELOG.md'), edit)
    f.git('commit', '-qam', subject)
  }
  const human = f.git('rev-parse', 'HEAD')
  f.git('push', '-q', 'origin', 'HEAD:release/kit')
  f.git('switch', '-q', 'main')
  return human
}

function insertLegacyKitExamples(path: string, rawHtmlOnly = false) {
  const rows = read(path).split('\n')
  const examples = rawHtmlOnly
    ? []
    : [
        '',
        '````markdown',
        '```',
        '## kit/v99.0.0 — 2026-02-01',
        '````',
        '',
        '~~~markdown',
        '## kit/v98.0.0 — 2026-02-01',
        '~~~',
        '',
        '<!-- example heading',
        '## kit/v97.0.0 — 2026-02-01',
        '-->',
      ]
  rows.splice(
    3,
    0,
    ...examples,
    '<pre>',
    '## kit/v96.0.0 — 2026-02-01',
    '</pre>',
    '',
    '## kit/v2.0.0 — 2026-02-01',
    '',
    '- **Product action:** Do not import this legacy Kit action.',
  )
  write(path, rows.join('\n'))
}
interface ProductFixture extends Fixture {
  kit: string
  initialPin: string
  bootstrap: string
  notes: string
  pinFile: string
  kitFile(path: string): string
  kitGit(...args: string[]): string
  pin(upstreamCommit: string): void
  productEntries(entry: string): void
  publish(tag: string): string
  upgrade(...args: string[]): string
  noCount(): void
  firstBase(): void
  firstDate(extra: NodeJS.ProcessEnv): void
  firstApply(args?: string[], extra?: NodeJS.ProcessEnv): void
  moveFallback(old: string, next: string, reason: string): void
}

function productFixture(tmp: string, name: string, legacy = false): ProductFixture {
  const f = makeFixture(tmp, name)
  const kit = f.repo
  const kitFile = (path: string) => join(kit, path)
  const kitGit = (...args: string[]) => f.gitAt(kit, ...args)
  mkdirSync(kitFile('config/kit'), { recursive: true })
  copyFileSync(
    join(kitRoot, 'config/kit/zero-edit-zones.json'),
    kitFile('config/kit/zero-edit-zones.json'),
  )
  if (legacy) insertLegacyKitExamples(kitFile('CHANGELOG.md'))
  kitGit('add', '.')
  kitGit('commit', '-qm', 'seed Kit ownership rules')
  const initialPin = kitGit('rev-parse', 'HEAD')
  f.repo = f.state('product')
  kitGit('clone', '-q', kit, f.repo)
  f.git('remote', 'rename', 'origin', 'upstream')
  f.env.GITHUB_REPOSITORY = 'fixture/acme'
  f.env.FIXTURE_BRANCH = 'release/acme'
  const notes = f.file(productChangelog)
  const pinFile = f.file(inheritancePath)
  const pin = (upstreamCommit: string) => writeJson(pinFile, { version: 1, upstreamCommit })
  mkdirSync(f.file('docs/product'), { recursive: true })
  mkdirSync(f.file('config/product'), { recursive: true })
  pin(initialPin)
  write(f.file('.dev/stack.yml'), 'release:\n  component: acme\n')
  write(notes, changelogHeader)
  f.git('add', '.')
  f.git('commit', '-qm', 'bootstrap Product')
  const bootstrap = f.git('rev-parse', 'HEAD')
  f.git('switch', '-qc', 'feature')
  write(f.file('docs/product/guide.md'), '# Product guide\n')
  f.git('add', '.')
  f.git('commit', '-qm', 'add Product feature')
  append(notes, '\n- **Product action:** Follow [the guide](guide.md).\n')
  f.git('add', '.')
  f.git('commit', '-qm', 'document pending Product changes')
  f.git('switch', '-q', 'main')
  f.git('merge', '-q', '--no-ff', '-m', 'merge Product feature PR', 'feature')
  f.origin()
  f.git('push', '-q', 'origin', 'main')
  f.source = f.git('rev-parse', 'HEAD')
  return Object.assign(f, {
    kit,
    kitFile,
    kitGit,
    initialPin,
    bootstrap,
    pin,
    pinFile,
    notes,
    productEntries(entry: string) {
      const rows = read(notes).split('\n')
      rows.splice(3, 0, '', entry)
      write(notes, rows.join('\n'))
      f.commit('record Product release notes')
    },
    publish(tag: string) {
      f.git('fetch', '-q', 'origin', 'release/acme')
      f.git('merge', '-q', '--no-ff', '-m', `publish ${tag}`, 'FETCH_HEAD')
      f.source = f.git('rev-parse', 'HEAD')
      f.git('tag', '-a', tag, '-m', tag)
      f.git('push', '-q', 'origin', 'main', `:refs/heads/${f.env.FIXTURE_BRANCH}`)
      rmSync(f.state('pull'))
      write(f.state('writes'), '')
      return f.source
    },
    upgrade(...args: string[]) {
      f.git('fetch', '-q', '--tags', 'upstream')
      const upgraded = f.git('rev-parse', 'refs/remotes/upstream/main')
      f.git('merge', '-q', '--no-ff', '--no-commit', ...args, upgraded)
      pin(upgraded)
      f.commit('merge Kit upgrade and record the new pin')
      return upgraded
    },
    noCount() {
      f.reject('Product integrations on main:')
      f.reject('Commits in range:')
    },
    firstBase() {
      assert(
        f.invoke(['--dry-run', '--product']) === 0 &&
          f.out.includes('Base tag: None (first Product release)'),
        'expected Product proposal without a Kit base',
      )
      this.noCount()
    },
    firstDate(extra: NodeJS.ProcessEnv) {
      f.ok(['--dry-run', '--product'], extra)
      f.expect(`## acme/v0.1.0 — ${releaseDate}`)
    },
    firstApply(args: string[] = [], extra?: NodeJS.ProcessEnv) {
      assert(
        f.invoke(['--apply', '--product', ...args], {
          RELEASE_WRITE_TOKEN: fixtureWriteToken,
          ...extra,
        }) === 0 && f.hasHead(),
        'expected a successful Product apply with a proposal branch',
      )
      const prepared = f.head()
      const paths = run(
        'git',
        [
          `--git-dir=${f.state('origin.git')}`,
          'diff-tree',
          '--no-commit-id',
          '--name-only',
          '-r',
          prepared,
        ],
        { env: f.env },
      )
      assert(
        paths.code === 0 && chomp(paths.stdout) === productChangelog,
        `expected Product proposal to use only ${productChangelog}`,
      )
      const zones = json(f.file('config/kit/zero-edit-zones.json'))
      const protectedPath =
        zones.protected_files.includes(productChangelog) ||
        zones.protected_prefixes.some((prefix: string) => productChangelog.startsWith(prefix))
      assert(!protectedPath, 'proposal changed a protected path')
      assert.deepEqual(
        f.remoteShow(`${prepared}:CHANGELOG.md`),
        f.localShow(`${f.source}:CHANGELOG.md`),
        'expected byte-identical inherited Kit CHANGELOG.md',
      )
    },
    moveFallback(old: string, next: string, reason: string) {
      assert.equal(
        f.invoke(['--dry-run', '--product']),
        0,
        'expected a Product proposal with a Kit fallback',
      )
      assert.equal(
        kitUpdate(f.out),
        lines(
          '',
          `Kit pin moved from \`${old}\` to \`${next}\`; ${reason}.`,
          '',
          `[Kit CHANGELOG](https://github.com/fixture/acme/blob/${next}/CHANGELOG.md)`,
          '',
        ),
        'expected only the exact Kit fallback and pinned changelog link',
      )
    },
  })
}
function kitUpdate(out: string, nonempty = false) {
  const rows = out.split('\n')
  // Only the terminating line separator is not a record. Keep blank lines for byte checks.
  if (rows.at(-1) === '') rows.pop()
  let found = false
  const selected: string[] = []
  for (const row of rows) {
    if (row === '### Kit update') {
      found = true
      continue
    }
    if (!found) continue
    if (row.startsWith('## ')) break
    if (!nonempty || /[^ \t]/.test(row)) selected.push(row)
  }
  return selected.length ? lines(...selected) : ''
}

function mutant(f: Fixture, tmp: string, name: string, needle: string, replacement: string) {
  const input = read(releaseScript)
  assert.equal(input.split(needle).length, 2, `expected one mutation target: ${needle}`)
  f.script = join(tmp, `${name}.ts`)
  write(
    f.script,
    input.replace(needle, () => replacement),
  )
}
function killed(f: Fixture, name: string, expected: string, check: () => void) {
  let diagnostic: string | undefined
  try {
    check()
  } catch (error) {
    if (!(error instanceof assert.AssertionError)) throw error
    diagnostic = `FAIL: ${error.message}`
  }
  test(`mutant killed: ${name}`, () => {
    assert(diagnostic !== undefined, `mutant ${name} survived`)
    assert(diagnostic.includes(`FAIL: ${expected}`), diagnostic)
  })
  console.log(diagnostic)
  if (f.out) process.stdout.write(f.out)
}

function checkProductWorkflow(f: ProductFixture, kitEligibility: () => string) {
  const workflow = readWorkflow(
    join(kitRoot, 'docs/kit/templates/product-release-prepare.example.yml'),
  )
  const eligibility = eligibilityStep(workflow)
  const eligibleOutput = f.state('eligible-output')
  const job = workflow.jobs.prepare
  const [checkout, eligibilityConfig, setup, plan, app, apply] = job.steps
  assert(checkout && eligibilityConfig && setup && plan && app && apply)
  const eligible = "steps.eligible.outputs.sha != ''"
  const wantsWrite = "steps.proposal.outputs.write == 'true'"
  const jobCondition =
    "(github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main') || " +
    "(github.event.workflow_run.event == 'push' && github.event.workflow_run.head_branch == 'main' && " +
    "github.event.workflow_run.conclusion == 'success')"
  const { RELEASE_WRITE_TOKEN: writeToken, ...applyReadEnv } = apply.env
  const onlyApplyGetsWriteToken =
    writeToken === `\${{ steps.app.outputs.token }}` &&
    !JSON.stringify(workflow, (_key, value) =>
      value === apply.env ? applyReadEnv : value,
    ).includes('RELEASE_WRITE_TOKEN')
  const readPermissions = (actual: Record<string, string>, expected: string[]) =>
    Object.keys(actual).length === expected.length &&
    expected.every((key) => actual[key] === 'read')
  assert(
    job.if.replace(/\s+/g, ' ').trim() === jobCondition &&
      readPermissions(workflow.permissions, ['contents']) &&
      readPermissions(job.permissions, ['contents', 'actions', 'pull-requests']) &&
      /^actions\/checkout@[0-9a-f]{40}$/.test(checkout.uses ?? '') &&
      checkout.with['fetch-depth'] === 0 &&
      checkout.with['fetch-tags'] === true &&
      checkout.with['persist-credentials'] === false &&
      eligibilityConfig.id === 'eligible' &&
      eligibilityConfig.env.RELEASE_WRITE_TOKEN === undefined &&
      /^oven-sh\/setup-bun@[0-9a-f]{40}$/.test(setup.uses ?? '') &&
      setup.if === eligible &&
      plan.id === 'proposal' &&
      plan.if === eligible &&
      app.id === 'app' &&
      app.if === wantsWrite &&
      apply.if === wantsWrite &&
      /^actions\/create-github-app-token@[0-9a-f]{40}$/.test(app.uses ?? '') &&
      app.with['client-id'] === `\${{ vars.CI_APP_ID }}` &&
      app.with['private-key'] === `\${{ secrets.CI_APP_PRIVATE_KEY }}` &&
      app.with['permission-contents'] === 'write' &&
      app.with['permission-workflows'] === 'write' &&
      app.with['permission-pull-requests'] === 'write' &&
      onlyApplyGetsWriteToken &&
      job.steps.length === 6,
    'Product workflow must verify eligibility and plan read-only before minting the write token',
  )
  for (const [step, mode] of [
    [plan, 'plan'],
    [apply, 'apply'],
  ] as const) {
    assert(
      step.env.GH_TOKEN === `\${{ github.token }}` &&
        step.env.SHA === `\${{ steps.eligible.outputs.sha }}` &&
        step.env.ELIGIBLE_GATES === `\${{ steps.eligible.outputs.gates }}` &&
        step.env.RELEASE_BOT_USER_ID === `\${{ vars.HEAD_AUTH_BOT_USER_ID }}`,
      `Product ${mode} must use the eligible source and gates`,
    )
  }
  const gates = job.env.RELEASE_GATES
  assert.equal(gates, productPaths.join(' '))
  const mixed = `${productPaths[0]}\n\n\t${productPaths[1]}\v\f\r ${productPaths[2]}\n`
  const runStep = (requested = '', extra: NodeJS.ProcessEnv = {}) =>
    runEligibility(f, eligibility, requested, extra)
  const expectNoEligibilityOutput = () => assert(!exists(eligibleOutput))
  for (const [value, message] of [
    ['\n\t \v\f\r', '::error::RELEASE_GATES must list at least one workflow path'],
    [
      '.github/workflows/ci.yml workflows/secret-scan.yml',
      '::error::RELEASE_GATES requires .github/workflows/<name>.yml paths',
    ],
    [
      '.github/workflows/ci.yml .github/workflows/ci.yml',
      '::error::duplicate RELEASE_GATES path: .github/workflows/ci.yml',
    ],
  ] as const) {
    assert.notEqual(
      runStep('', { RELEASE_GATES: value }),
      0,
      'expected invalid workflow gate configuration to fail',
    )
    f.expect(message)
    expectNoEligibilityOutput()
  }
  assert.equal(runEligibility(f, kitEligibility(), '', { GH_TOKEN: '' }), 0, f.out)
  f.expect('Product tree; no Kit release preparation')
  expectNoEligibilityOutput()
  renameSync(f.pinFile, f.state('marker'))
  assert.equal(runStep('', { GH_TOKEN: '', RELEASE_GATES: gates }), 0, f.out)
  f.expect('not a Product tree')
  expectNoEligibilityOutput()
  renameSync(f.state('marker'), f.pinFile)
  // Default gates allow a plan; explicit Product CI requires green evidence in shell and CLI.
  f.ok(['--plan', '--product'], { GITHUB_OUTPUT: f.state('default-plan') })
  assert.equal(chomp(read(f.state('default-plan'))), 'write=true')
  assert.equal(runStep('', { RELEASE_GATES: gates }), 0, f.out)
  expectNoEligibilityOutput()
  f.apply(['--product', ...productGates])
  f.noProposal()
  const newest = [
    workflowRun(4, productPaths[2]!, f.source, 'push', 'failure'),
    workflowRun(5, productPaths[2]!, f.source, 'pull_request'),
    workflowRun(6, productPaths[2]!, f.bootstrap),
  ]
  const runs = [
    { workflow_runs: productPaths.map((path, i) => workflowRun(i + 1, path, f.source)) },
    { workflow_runs: newest },
  ]
  writeJson(f.state('runs'), runs)
  assert.equal(runStep('', { RELEASE_GATES: mixed }), 0, f.out)
  f.expect('Not all release gates are green')
  expectNoEligibilityOutput()
  f.apply(['--product', ...productGates])
  f.expect('required workflow gates are not all green')
  f.noProposal()
  newest[0]!.conclusion = 'success'
  writeJson(f.state('runs'), runs)
  const event = eventFixture(f, f.bootstrap)
  assert.equal(
    runStep('', {
      GITHUB_EVENT_NAME: 'workflow_run',
      GITHUB_EVENT_PATH: event,
      RELEASE_GATES: mixed,
    }),
    0,
    f.out,
  )
  const expectedEligibility = `sha=${f.source}\ngates=${gates}`
  assert.equal(chomp(read(eligibleOutput)), expectedEligibility)
  rmSync(eligibleOutput)
  const dispatch = {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_EVENT_PATH: event,
    RELEASE_GATES: gates,
  }
  assert.equal(runStep(f.bootstrap, dispatch), 0, f.out)
  f.expect('Requested source is not the current first-parent tip')
  expectNoEligibilityOutput()
  assert.equal(runStep(f.source, dispatch), 0, f.out)
  assert.equal(chomp(read(eligibleOutput)), expectedEligibility)

  // Run the checked-in steps, capturing argument boundaries and any extra Bun calls.
  const output = (key: string) =>
    chomp(
      read(eligibleOutput)
        .split('\n')
        .filter((line) => line.startsWith(`${key}=`))
        .map((line) => line.slice(key.length + 1))
        .join('\n'),
    )
  const bin = f.state('workflow-bin'),
    bun = join(bin, 'bun')
  mkdirSync(bin)
  executable(
    bun,
    "import { appendFileSync } from 'node:fs'; appendFileSync(process.env.BUN_ARGV, process.argv.slice(1).join('\\0') + '\\0')\n",
  )
  for (const [mode, step] of [
    ['plan', plan],
    ['apply', apply],
  ] as const) {
    const argv = f.state(`${mode}-argv`)
    assert.equal(
      runWorkflow(f, step.run, ['-e'], {
        PATH: `${bin}:${f.env.PATH}`,
        BUN_ARGV: argv,
        SHA: output('sha'),
        ELIGIBLE_GATES: output('gates'),
        GITHUB_EVENT_PATH: event,
      }),
      0,
      `Product workflow ${mode} step failed\n${f.out}`,
    )
    const expected = [
      bun,
      '--no-env-file',
      'scripts/kit/release-prepare.ts',
      '--product',
      `--${mode}`,
      '--sha',
      f.source,
      ...productGates,
      '',
    ].join('\0')
    assert.deepEqual(
      bytes(argv),
      Buffer.from(expected),
      `Product workflow ${mode} did not forward the exact release preparation arguments`,
    )
  }
  f.assertRefused('--gate requires a .github/workflows/<name>.yml path', [
    '--plan',
    '--product',
    '--gate',
    'workflows/ci.yml',
  ])
  f.assertRefused('duplicate --gate .github/workflows/ci.yml', [
    '--plan',
    '--product',
    ...productGates,
    '--gate',
    '.github/workflows/ci.yml',
  ])
  f.noProposal()
}

function runProductCases(tmp: string, kitEligibility: () => string) {
  const fixture = (name: string, legacy = false) => productFixture(tmp, name, legacy)
  const f = fixture('consumer')
  test('Product workflow is opt-in and gates the exact current main push with the newest runs for all three paths', () => {
    checkProductWorkflow(f, kitEligibility)
  })
  test('check and prepare preserve the Kit skip and require Product opt-in and grammar', () => {
    f.ok(['--check-changelog', '--product'])
    f.expect('CHANGELOG grammar OK')
    renameSync(f.notes, f.state('valid-product-changelog'))
    f.ok(['--check-changelog', '--product'])
    f.expect('Product CHANGELOG.md is absent; skipped')
    write(f.notes, `${changelogHeader}\n## kit/v0.1.0 — 2026-01-01\n`)
    f.ok(['--check-changelog'])
    f.assertRefused('expected canonical', ['--check-changelog', '--product'])
    renameSync(f.state('valid-product-changelog'), f.notes)
    f.apply([], { GH_TOKEN: '' })
    f.expect('Product tree; skipped')
    f.assertRefused('--product requires config/product/inheritance.json', [
      '--dry-run',
      '--product',
      '--sha',
      f.initialPin,
    ])
  })
  test('Product sections published by a merged Product tag never change, whatever the Kit tags', () => {
    const f = fixture('product-released-sections')
    const notCompared = 'no acme/vX.Y.Z tag is merged into HEAD; released sections not compared'
    f.ok(['--check-changelog'])
    f.expect('Product tree; Kit CHANGELOG.md not checked')
    f.ok(['--check-changelog', '--product'])
    f.expect(notCompared)
    const released = lines(
      '# Changelog',
      '',
      '## Unreleased',
      '',
      '## acme/v0.1.0 — 2026-01-02',
      '',
      '- **Product action:** Follow [the guide](guide.md).',
    )
    write(f.notes, released)
    f.commit('release acme/v0.1.0')
    f.git('tag', '-am', 'acme/v0.1.0', 'acme/v0.1.0')
    f.ok(['--check-changelog', '--product'])
    f.expect('released sections match their tags (1 compared)\n')
    write(f.notes, `${released}- Moved by a merge\n`)
    const moved = `${productChangelog} line 8: section acme/v0.1.0 differs from tag acme/v0.1.0; restore its tagged text and move new entries under ## Unreleased`
    f.assertRefused(moved, ['--check-changelog', '--product'])
    // Kit tags neither stand in for nor hide Product tags.
    for (const tag of f.git('tag', '-l', 'kit/*').split('\n')) f.git('tag', '-d', tag)
    f.assertRefused(moved, ['--check-changelog', '--product'])
    // A higher Product tag that publishes no section, such as one cut before the Product
    // CHANGELOG, does not hide the sections that an older tag publishes.
    f.git('tag', '-am', 'acme/v1.0.0', 'acme/v1.0.0', 'HEAD~1')
    f.assertRefused(moved, ['--check-changelog', '--product'])
    write(f.notes, released)
    f.git('tag', '-d', 'acme/v0.1.0')
    f.ok(['--check-changelog', '--product'])
    f.expect(
      'no merged acme/vX.Y.Z tag publishes a release section; released sections not compared',
    )
    f.git('tag', '-d', 'acme/v1.0.0')
    f.ok(['--check-changelog', '--product'])
    f.expect(notCompared)
    // A Product section released without its tag stays below a tagged one.
    write(
      f.notes,
      released.replace(
        '## acme/v0.1.0',
        '## acme/v0.2.0 — 2026-01-03\n\n- Second Product release.\n\n## acme/v0.1.0',
      ),
    )
    f.commit('release acme/v0.2.0')
    f.git('tag', '-am', 'acme/v0.2.0', 'acme/v0.2.0')
    f.ok(['--check-changelog', '--product'])
    f.expect('released sections match their tags (2 compared)\n')
    renameSync(f.notes, f.state('removed-product-changelog'))
    f.assertRefused(
      `${productChangelog} is absent, but tag acme/v0.2.0 publishes section acme/v0.2.0; restore it`,
      ['--check-changelog', '--product'],
    )
  })
  test('first Product release edits only Product notes and is byte-identical across midnight with no repeat writes', () => {
    f.firstBase()
    f.firstDate({ FIXTURE_CLOCK: beforeMidnight })
    const before = f.out
    f.firstDate({ FIXTURE_CLOCK: afterMidnight })
    assert.equal(f.out, before)
    f.expect(`Kit baseline: \`${f.initialPin}\``)
    f.expect(
      `[kit/v0.1.0 — 2026-01-01](https://github.com/fixture/acme/blob/${f.initialPin}/CHANGELOG.md#kitv010--2026-01-01)`,
    )
    f.expect(`[the guide](https://github.com/fixture/acme/blob/${f.source}/docs/product/guide.md)`)
    const tags = f.remote('show-ref', '--tags')
    f.firstApply(productGates, { FIXTURE_CLOCK: beforeMidnight })
    const prepared = f.head()
    assert.equal(f.remote('rev-list', '--parents', '-1', prepared), `${prepared} ${f.source}`)
    assert.equal(f.remote('show', '-s', '--format=%s', prepared), 'chore(release): acme/v0.1.0')
    const notes = f.remoteShow(`${prepared}:${productChangelog}`).toString()
    const rows = notes.split('\n')
    assert(rows.includes(`## acme/v0.1.0 — ${releaseDate}`))
    assert(rows.includes('- **Product action:** Follow [the guide](guide.md).'))
    assert(!notes.includes('### Kit update'), 'Kit update leaked into the Product changelog')
    assert.equal(f.remote('show-ref', '--tags'), tags)
    const { title, body } = f.pull()
    assert(
      title === 'chore(release): acme/v0.1.0' && body.includes('### Kit update\n\nKit baseline:'),
    )
    copyFileSync(f.state('pull'), f.state('pull-before'))
    f.apply(['--product', ...productGates], {
      GIT_TRACE2_EVENT: f.state('rerun-trace'),
      FIXTURE_CLOCK: afterMidnight,
    })
    const commands = chomp(read(f.state('rerun-trace')))
      .split('\n')
      .map((row) => JSON.parse(row))
      .filter((row) => row.event === 'cmd_name')
    assert(commands.length > 0 && commands.every((row) => row.name !== 'push'))
    assert.equal(f.head(), prepared)
    assert.equal(f.writes(), 'POST pulls')
    exactFile(f.state('pull'), f.state('pull-before'))
    assert.equal(json(f.state('comments')).length, 0)
  })
  let secondPin: string
  test('strict same-day release headings take collision suffixes after a linked Kit topic', () => {
    rmSync(f.state('runs'))
    const firstBase = f.publish('acme/v0.1.0')
    f.git('tag', '-d', 'acme/v0.1.0')
    f.assertRefused('Product base tag acme/v0.1.0 does not point to a commit', [
      '--apply',
      '--product',
    ])
    f.noProposal()
    f.git('tag', '-am', 'first Product release', 'acme/v0.1.0', firstBase)
    f.git('tag', 'acme/v0.0.9', f.bootstrap)
    // Prepend ascending versions to leave descending headings.
    for (const version of ['1.11.1', '11.1.1']) {
      const path = f.kitFile('CHANGELOG.md')
      const topic = version === '11.1.1' ? '### [kit/v11.1.1 — 2026-02-01](CHANGELOG.md)\n\n' : ''
      const action = version === '11.1.1' ? '- **Product action:** Switch the Kit adapter.\n\n' : ''
      const old = read(path).split('\n').slice(4).join('\n')
      write(
        path,
        `${changelogHeader}\n${topic}## kit/v${version} — 2026-02-01\n\n- Ordinary Kit note for ${version}.\n\n${action}${old}`,
      )
      f.kitGit('add', 'CHANGELOG.md')
      f.kitGit('commit', '-qm', `publish Kit ${version}`)
      f.kitGit('tag', `kit/v${version}`)
    }
    secondPin = f.upgrade()
    append(f.file('docs/product/guide.md'), 'additional Product functionality\n')
    f.commit('ship the Product improvement')
    const secondAction = '- **Product action:** Register the Product endpoint.'
    f.productEntries(`${secondAction}\n  Read [the guide](guide.md).`)
    f.firstApply()
    const prepared = f.head()
    const expected =
      `${changelogHeader}\n## acme/v0.2.0 — ${releaseDate}\n\n${secondAction}\n  Read [the guide](guide.md).\n` +
      f.localShow(`${firstBase}:${productChangelog}`).toString().split('\n').slice(3).join('\n')
    assert.deepEqual(
      f.remoteShow(`${prepared}:${productChangelog}`),
      Buffer.from(expected),
      'second Product release did not preserve the exact changelog bytes',
    )
    const actualActions = f
      .pull()
      .body.split('### Product actions\n\n')[1]
      ?.split('\n\n### Kit update\n')[0]
    assert.equal(
      actualActions,
      `${secondAction}\n  Read [the guide](https://github.com/fixture/acme/blob/${f.source}/docs/product/guide.md).`,
      'expected byte-identical Product actions apart from the pinned link',
    )
    f.out = lines(f.pull().body)
    f.expect('Proposed tag: `acme/v0.2.0`')
    f.expect(`Base tag: \`acme/v0.1.0\` (\`${firstBase}\`)`)
    f.noCount()
    f.expect('### Product actions')
    f.expect('- **Product action:** Register the Product endpoint.')
    const link = `https://github.com/fixture/acme/blob/${secondPin}/CHANGELOG.md`
    assert.equal(
      kitUpdate(f.out, true),
      lines(
        `Kit updated from \`${f.initialPin}\` to \`${secondPin}\`.`,
        `- [kit/v11.1.1 — 2026-02-01](${link}#kitv1111--2026-02-01-1)`,
        '  - **Product action:** Switch the Kit adapter.',
        `- [kit/v1.11.1 — 2026-02-01](${link}#kitv1111--2026-02-01-2)`,
        '  - No Product action',
      ),
    )
    f.ok(['--dry-run', '--product'], { GITHUB_REPOSITORY: undefined })
    f.expect('- kit/v11.1.1 — 2026-02-01')
    f.reject('https://github.com/')
  })
  test('Kit-only upgrade with no Product notes cannot generate a proposal', () => {
    f.publish('acme/v0.2.0')
    f.kitGit('commit', '-qm', 'unreleased Kit maintenance', '--allow-empty')
    f.upgrade()
    f.ok(['--plan', '--product'], { GITHUB_OUTPUT: f.state('no-plan') })
    assert(!exists(f.state('no-plan')))
    f.apply(['--product'])
    f.noProposal()
    f.ok(['--dry-run', '--product'])
    f.expect('No unreleased changes.')
  })
  let patchSource: string
  test('rewinding a Kit pin reports a non-forward move and a link pinned to the rewound snapshot', () => {
    f.productEntries('- Patch the Product endpoint.')
    patchSource = f.source
    assert.equal(
      f.invoke(['--dry-run', '--product']),
      0,
      'expected a Product patch after the Kit-only upgrade',
    )
    f.expect('Proposed tag: `acme/v0.2.1`')
    f.expect('no Kit release in range')
    f.pin(f.initialPin)
    f.commit('rewind the Kit pin without changing Product notes')
    f.moveFallback(secondPin, f.initialPin, 'not a forward update')
    f.noProposal()
  })
  test('Product component and inheritance pin fail closed at the selected SHA', () => {
    write(f.file('.dev/stack.yml'), 'release:\n  component: kit\n')
    f.commit('try reusing the Kit component')
    f.assertRefused('Product release.component must differ from the inherited Kit component', [
      '--dry-run',
      '--product',
    ])
    write(f.file('.dev/stack.yml'), 'release:\n  component: acme\n')
    f.kitGit('commit', '-qm', 'unmerged Kit tip', '--allow-empty')
    f.git('fetch', '-q', 'upstream')
    const unmerged = f.git('rev-parse', 'upstream/main')
    for (const bad of ['not-a-sha', unmerged]) {
      f.pin(bad)
      f.commit('try an invalid inheritance pin')
      f.assertRefused(
        'invalid Product inheritance pin: expected a commit that is an ancestor of the source SHA',
        ['--dry-run', '--product'],
      )
    }
    // The unpublished patch source is valid independently of the checkout.
    assert.equal(
      f.invoke(['--dry-run', '--product', '--sha', patchSource]),
      0,
      'expected the selected Product source to stay valid',
    )
    f.expect(`Source SHA: \`${patchSource}\``)
    f.expect('Proposed tag: `acme/v0.2.1`')
    f.noProposal()
  })
  test('a cutover to unrelated Kit history reports a non-forward move despite identical Kit files', () => {
    const f = fixture('product-lineage-cutover')
    f.kitGit('commit', '-qm', 'old Kit maintenance one', '--allow-empty')
    f.kitGit('commit', '-qm', 'old Kit maintenance two', '--allow-empty')
    const old = f.upgrade()
    f.firstBase()
    f.expect(`Kit baseline: \`${old}\``)
    f.firstApply()
    f.publish('acme/v0.1.0')
    const tree = f.git('rev-parse', `${old}^{tree}`)
    const root = f.git('commit-tree', tree, '-m', 'seed independent Kit history')
    const next = f.git('commit-tree', tree, '-p', root, '-m', 'independent Kit update')
    f.git(
      'merge',
      '-q',
      '-s',
      'ours',
      '--allow-unrelated-histories',
      '--no-ff',
      '--no-commit',
      next,
    )
    f.pin(next)
    f.commit('merge unrelated Kit and record the new pin')
    f.productEntries('- Keep shipping after the Kit lineage changes.')
    f.moveFallback(old, next, 'not a forward update')
    f.noProposal()
  })
  test('a forward move across different valid Kit components reports the change without listing releases', () => {
    const f = fixture('kit-component-change')
    // Both snapshots are valid for their own component.
    f.ok(['--check-changelog'], {}, f.kit)
    f.firstApply()
    f.publish('acme/v0.1.0')
    write(f.kitFile('.dev/stack.yml'), 'release:\n  component: next-kit\n')
    write(
      f.kitFile('CHANGELOG.md'),
      `${changelogHeader}\n## next-kit/v0.1.0 — 2026-01-01\n\n- **Product action:** New component action.\n`,
    )
    f.ok(['--check-changelog'], {}, f.kit)
    f.kitGit('commit', '-qam', 'change the Kit component without breaking the changelog grammar')
    const next = f.upgrade('-X', 'ours')
    f.productEntries('- Keep preparing Product notes after the Kit component changes.')
    f.moveFallback(f.initialPin, next, 'Kit component changed')
    f.noProposal()
  })
  test('invalid UTF-8 in a Kit snapshot falls back to the pinned changelog link', () => {
    const f = fixture('latin1-kit-changelog')
    f.firstApply()
    f.publish('acme/v0.1.0')
    append(f.kitFile('CHANGELOG.md'), Buffer.from('\n\n- \xc9tape Kit.\n', 'latin1'))
    f.kitGit('commit', '-qam', 'record Kit notes containing a Latin-1 byte')
    const next = f.upgrade()
    f.productEntries('- Keep preparing Product notes when Kit notes are not UTF-8.')
    f.moveFallback(f.initialPin, next, `Kit changelog at \`${next}\` predates the strict grammar`)
    f.noProposal()
  })
  test('legacy Kit Markdown at either pin yields only a plain notice and a pinned changelog link', () => {
    for (const endpoint of ['old', 'new']) {
      const f = fixture(`legacy-${endpoint}`, endpoint === 'old')
      const path = f.kitFile('CHANGELOG.md')
      if (endpoint === 'old') {
        f.ok(['--dry-run', '--product'])
        f.expect(
          `Kit baseline: \`${f.initialPin}\`; Kit changelog at \`${f.initialPin}\` predates the strict grammar.`,
        )
        f.expect(
          `[Kit CHANGELOG](https://github.com/fixture/acme/blob/${f.initialPin}/CHANGELOG.md)`,
        )
        f.reject('- [kit/v')
        f.reject('- kit/v')
        f.reject('Do not import this legacy Kit action.')
      }
      f.firstApply()
      f.publish('acme/v0.1.0')
      if (endpoint === 'old') write(path, f.localShow(`${f.base}:CHANGELOG.md`, f.kit))
      else insertLegacyKitExamples(path, true)
      f.kitGit('commit', '-qam', `upgrade Kit with the legacy changelog at the ${endpoint} pin`)
      const next = f.upgrade()
      f.productEntries('- Keep preparing Product notes when the Kit changelog is legacy.')
      const reason = `Kit changelog at \`${endpoint === 'new' ? next : f.initialPin}\` predates the strict grammar`
      f.moveFallback(f.initialPin, next, reason)
      if (endpoint === 'new') {
        // Bypass only the Kit snapshot restriction, preserving parsed offsets.
        mutant(
          f,
          tmp,
          'kit-snapshot-html',
          'section = releaseSection(text, component)',
          'section = releaseSection(text.replace(/<pre>[\\s\\S]*?<\\/pre>/g, (block) => block.replace(/[^\\n]/g, "x")), component)',
        )
        killed(
          f,
          'kit-snapshot-html',
          'expected only the exact Kit fallback and pinned changelog link',
          () => f.moveFallback(f.initialPin, next, reason),
        )
        f.expect(
          `- [kit/v2.0.0 — 2026-02-01](https://github.com/fixture/acme/blob/${next}/CHANGELOG.md#kitv200--2026-02-01)`,
        )
        f.expect('Do not import this legacy Kit action.')
        f.script = releaseScript
      }
      f.noProposal()
    }
  })
  test('without a release heading neither unrelated Product tags nor Kit tags define the base; collisions and a Kit namesake at the newest heading fail closed', () => {
    const f = fixture('inherited-product-tags')
    f.git('tag', '-am', 'inherited tag with the Product component', 'acme/v9.0.0', f.initialPin)
    f.git('switch', '-qc', 'unrelated-release', f.bootstrap)
    f.git('commit', '-qm', 'unrelated Product release', '--allow-empty')
    f.git('tag', '-am', 'unrelated marker-bearing Product tag', 'acme/v8.0.0')
    f.git('switch', '-q', 'main')
    f.git('tag', 'acme/v7.0.0', f.bootstrap)
    f.firstBase()
    f.expect('Proposed tag: `acme/v0.1.0`')
    f.git('tag', 'acme/v0.1.0', f.initialPin)
    const collision = f.state('collision-plan')
    f.assertRefused(
      'tag acme/v0.1.0 already exists; will not prepare or move it',
      ['--plan', '--product'],
      { GITHUB_OUTPUT: collision },
    )
    assert(!exists(collision))
    append(f.notes, '\n## acme/v9.0.0 — 2026-01-02\n\n- Heading with an inherited namesake tag.\n')
    f.commit('record a Product heading with a tag from Kit')
    const unpublished = f.state('unpublished-plan')
    f.assertRefused(
      'Product base tag acme/v9.0.0 does not point to a Product commit',
      ['--plan', '--product'],
      { GITHUB_OUTPUT: unpublished },
    )
    assert(!exists(unpublished))
    f.noProposal()
  })
  const rewritten = fixture('rewritten-product-release')
  let olderRelease: string, taggedRelease: string
  test('a missing, non-commit, or rewritten-away newest Product tag cannot fall back to an older release', () => {
    const f = rewritten
    append(
      f.notes,
      '\n## acme/v0.1.0 — 2026-01-01\n\n- The older Product release is still reachable.\n',
    )
    f.commit('record the older Product release')
    olderRelease = f.source
    f.git('tag', '-am', 'older Product release', 'acme/v0.1.0')
    f.git('switch', '-qc', 'release-topic')
    const rows = read(f.notes).split('\n')
    rows.splice(
      6,
      0,
      '',
      '## acme/v0.1.1 — 2026-01-02',
      '',
      '- The latest release survives in the changelog.',
    )
    const replay = rows.join('\n')
    write(f.notes, replay)
    f.git('commit', '-qam', 'publish the latest Product release on the old lineage')
    taggedRelease = f.git('rev-parse', 'HEAD')
    f.git('switch', '-q', 'main')
    write(f.notes, replay)
    f.commit('replay the changelog on a rewritten main without the tagged commit')
    const bad = 'Product base tag acme/v0.1.1 does not point to a commit'
    f.assertRefused(bad, ['--dry-run', '--product'])
    f.git('tag', 'acme/v0.1.1', f.git('rev-parse', `${f.source}:${productChangelog}`))
    f.assertRefused(bad, ['--dry-run', '--product'])
    f.git('tag', '-d', 'acme/v0.1.1')
    f.git('tag', '-am', 'latest Product release', 'acme/v0.1.1', taggedRelease)
    const diagnostic = 'Product base tag acme/v0.1.1 is not an ancestor of the source SHA'
    f.assertRefused(diagnostic, ['--dry-run', '--product'])
    const plan = f.state('rewritten-plan')
    f.assertRefused(diagnostic, ['--plan', '--product'], { GITHUB_OUTPUT: plan })
    assert(!exists(plan))
    f.assertRefused(diagnostic, ['--apply', '--product'])
    f.noProposal()
    mutant(
      f,
      tmp,
      'product-ancestral-tag-fallback',
      'if (!isAncestor(commit, sha))',
      'if (!isAncestor(commit, sha)) return baseAt(sha, tag.slice(0, tag.lastIndexOf("/v")))\n  if (false)',
    )
    killed(f, 'product-ancestral-tag-fallback', `expected refusal: ${diagnostic}`, () =>
      f.assertRefused(diagnostic, ['--dry-run', '--product']),
    )
    f.expect(`Base tag: \`acme/v0.1.0\` (\`${olderRelease}\`)`)
    f.expect('Proposed tag: `acme/v0.2.0`')
    f.script = releaseScript
  })
  test('the exact newest Product heading selects a merged side-branch tag even with a higher reachable tag', () => {
    const f = rewritten
    f.git('merge', '-q', '--no-ff', '--no-commit', 'release-topic')
    f.commit('integrate the tagged lineage without putting it on first parent')
    f.git('tag', 'acme/v9.0.0', olderRelease)
    f.ok(['--dry-run', '--product'])
    f.expect(`Base tag: \`acme/v0.1.1\` (\`${taggedRelease}\`)`)
    f.expect('Proposed tag: `acme/v0.2.0`')
    f.noCount()
    f.noProposal()
  })
  const headingError = `Product base tag acme/v0.1.0 target ${productChangelog} must have ## acme/v0.1.0 — 2026-01-01 as its newest released heading`
  test('a Product base tag on a pre-release ancestor fails dry-run, plan and apply without writes', () => {
    const f = fixture('mistagged-product-release')
    f.git('tag', 'acme/v0.1.0', f.bootstrap)
    append(f.notes, '\n## acme/v0.1.0 — 2026-01-01\n\n- Released Product notes.\n')
    f.commit('record a release whose tag points at a pre-release Product ancestor')
    for (const mode of ['--dry-run', '--plan', '--apply']) {
      const output = f.state('mistagged-plan')
      f.assertRefused(headingError, [mode, '--product'], { GITHUB_OUTPUT: output })
      f.reject('Proposed tag:')
      assert(!exists(output))
      f.noProposal()
    }
    mutant(
      f,
      tmp,
      'unchecked-product-base-heading',
      'assertProductBaseHeading(commit, component, heading)',
      '',
    )
    killed(f, 'unchecked-product-base-heading', `expected refusal: ${headingError}`, () =>
      f.assertRefused(headingError, ['--dry-run', '--product']),
    )
    f.expect('Proposed tag: `acme/v0.2.0`')
  })
  test('matching the Product release version alone does not allow a changed heading', () => {
    const f = fixture('changed-product-heading')
    append(f.notes, '\n## acme/v0.1.0 — 2026-01-02\n\n- Released Product notes.\n')
    f.commit('record the tagged heading with its original date')
    f.git('tag', 'acme/v0.1.0')
    write(
      f.notes,
      lines(
        '# Changelog',
        '',
        '## Unreleased',
        '',
        '- Pending Product notes.',
        '',
        '## acme/v0.1.0 — 2026-01-01',
        '',
        '- Released Product notes.',
      ),
    )
    f.commit('change the date of the released heading')
    f.assertRefused(headingError, ['--dry-run', '--product'])
    f.noProposal()
  })
  test('Product path validation refuses symlinks, including parent directories, and bad tracked trees before writes', () => {
    const checkSymlink = (path: string) => {
      const f = fixture(`unsafe-product-${path.replaceAll('/', '-')}`)
      renameSync(f.file(path), f.state('real-path'))
      symlinkSync(f.state('real-path'), f.file(path))
      f.assertRefused(
        `${path} is not a ${path === productChangelog ? 'regular file' : 'real directory'}`,
        ['--check-changelog', '--product'],
      )
      f.commit(`track a symlink at ${path}`)
      const output = f.state('unsafe-plan')
      f.assertRefused(`${productChangelog} is not a regular file`, ['--plan', '--product'], {
        GITHUB_OUTPUT: output,
      })
      assert(!exists(output))
      f.noProposal()
      return f
    }
    for (const path of ['docs', 'docs/product']) checkSymlink(path)
    const f = checkSymlink(productChangelog)
    // A dangling leaf is not absence of an optional changelog.
    rmSync(f.notes)
    symlinkSync(f.state('missing-path'), f.notes)
    f.assertRefused(`${productChangelog} is not a regular file`, ['--check-changelog', '--product'])
    rmSync(f.notes)
    mkdirSync(f.notes)
    copyFileSync(f.state('real-path'), join(f.notes, 'notes.md'))
    f.commit('track a directory instead of the Product changelog file')
    const output = f.state('unsafe-plan')
    f.assertRefused(`${productChangelog} is not a regular file`, ['--plan', '--product'], {
      GITHUB_OUTPUT: output,
    })
    assert(!exists(output))
    f.noProposal()
  })
  test('a current pin pointing at a Product commit is refused; restoring the genuine pin needs no Kit update', () => {
    const f = fixture('repaired-pin')
    f.firstApply()
    f.publish('acme/v0.1.0')
    f.productEntries('- Ship the Product fix.')
    f.ok(['--dry-run', '--product'])
    f.reject('### Kit update')
    f.pin(f.bootstrap)
    f.commit('mistakenly record an existing Product commit as the Kit pin')
    f.assertRefused('Product inheritance pin must point at an inherited Kit or mirror tip', [
      '--dry-run',
      '--product',
    ])
    f.pin(f.initialPin)
    f.commit('restore the genuine Kit pin')
    f.ok(['--dry-run', '--product'])
    f.expect('Proposed tag: `acme/v0.1.1`')
    f.reject('### Kit update')
    f.noProposal()
  })
}

function runMutations(tmp: string) {
  const f = productFixture(tmp, 'mutant-product')
  mutant(
    f,
    tmp,
    'product-path',
    `\${mode},\${blob},\${proposal.path}`,
    `\${mode},\${blob},CHANGELOG.md`,
  )
  killed(f, 'product-path', `expected Product proposal to use only ${productChangelog}`, () =>
    f.firstApply(),
  )
  mutant(
    f,
    tmp,
    'runtime-date',
    'return new Date(Number(seconds) * 1_000).toISOString().slice(0, 10)',
    'return new Date().toISOString().slice(0, 10)',
  )
  killed(f, 'runtime-date', `missing output: ## acme/v0.1.0 — ${releaseDate}`, () =>
    f.firstDate({ FIXTURE_CLOCK: afterMidnight }),
  )
  mutant(
    f,
    tmp,
    'product-base',
    'productBaseAt(sha, component, section.headings[0])',
    'baseAt(sha, product?.kitComponent ?? component)',
  )
  killed(f, 'product-base', 'expected Product proposal without a Kit base', () => f.firstBase())

  function kitMutation(
    name: string,
    notes: string[],
    needle: string,
    replacement: string,
    expected: string,
    check: (f: Fixture) => void,
  ) {
    const f = makeFixture(tmp, `mutant-${name}`)
    f.origin()
    f.entries(...notes)
    mutant(f, tmp, name, needle, replacement)
    killed(f, name, expected, () => check(f))
  }
  const slice = '.map((action) => text.slice(action.start, action.end))'
  const grammar = 'expected invalid CHANGELOG grammar to stop preparation'
  const actionBytes =
    'expected byte-identical Product action bullets apart from pinned destinations'
  kitMutation(
    'always-minor',
    ['- Patch only'],
    'actions.length > 0 ?',
    'true ?',
    'missing output: chore(release): kit/v0.1.1',
    (f) => f.dryRunPatch(),
  )
  {
    const f = makeFixture(tmp, 'mutant-rewrite-tagged')
    f.origin()
    f.entries('- Patch only')
    mutant(
      f,
      tmp,
      'rewrite-tagged',
      `\${section.body}\${section.rest}`,
      `\${section.body}\${section.rest.trimEnd()}`,
    )
    f.apply()
    killed(f, 'rewrite-tagged', 'expected byte-identical tagged sections and notes', () =>
      f.preserved('v0.1.1'),
    )
  }
  {
    const f = makeFixture(tmp, 'mutant-ignore-maintainer')
    f.origin()
    f.entries('- Patch only')
    mutant(
      f,
      tmp,
      'ignore-maintainer',
      'head && hasMaintainerCommit(head, sha, bot)',
      'head && false',
    )
    f.apply()
    const human = addMaintainer(f, 'maintainer correction')
    f.commit('advance main past the edited proposal')
    f.apply()
    killed(f, 'ignore-maintainer', 'expected maintainer head to stay unchanged', () =>
      f.maintainerPreserved(human),
    )
  }
  kitMutation(
    'allow-closing-notes',
    ['- Closes fixture/kit#7'],
    'if (closingReference)',
    'if (false && closingReference)',
    'expected issue-closing notes to be rejected',
    (f) => f.closingRejected(),
  )
  kitMutation(
    'skip-grammar',
    ['> A forbidden quote', '- Omitted pending note'],
    'const kind = lineKind(content, previous, number)',
    'const kind = content.startsWith("#") ? "heading" : "plain"',
    grammar,
    (f) => f.grammarRejected(7, 'HTML, blockquotes and tables'),
  )
  for (const [name, action, replacement] of [
    [
      'first-line-only',
      ['- **Product action:** Set the header.', '  Restart the client.', '  Verify the response.'],
      '.map((action) => text.slice(action.start, action.end).split(newline)[0])',
    ],
    [
      'strip-marker',
      ['- **Product action:** [migration](#guide)', '  "title"'],
      '.map((action) => "- " + text.slice(action.start + actionPrefix.length, action.end))',
    ],
  ] as const) {
    const f = makeFixture(tmp, `mutant-${name}`)
    f.origin()
    f.entries(...action)
    write(f.state('action'), action.join('\n'))
    mutant(f, tmp, name, slice, replacement)
    f.apply()
    killed(f, name, actionBytes, () => f.fullAction())
  }
  kitMutation(
    'duplicate-unreleased',
    ['- First change', '## Unreleased', '- **Product action:** Another change.'],
    "if (unreleased) grammarError(number, 'duplicate ## Unreleased heading')",
    'if (unreleased) return unreleased',
    grammar,
    (f) => f.grammarRejected(8, 'duplicate ## Unreleased'),
  )
  kitMutation(
    'noncanonical-release',
    ['- First change', '## `kit/v0.1.1` — 2026-01-02'],
    `const prefix = \`## \${component}/v\``,
    `content = content.replaceAll(String.fromCharCode(96), ""); const prefix = \`## \${component}/v\``,
    grammar,
    (f) => f.grammarRejected(8, 'expected canonical'),
  )
  const literal = '- Keep ``literal ` [example](docs/example.md)``.'
  kitMutation(
    'skip-link-rewrite',
    ['- Read [the guide](docs/guide.md#first).'],
    'if (!root) return text',
    'if (true) return text',
    'missing output: - Read [the guide](https://',
    (f) => {
      f.ok(['--dry-run'])
      f.expect(
        `- Read [the guide](https://github.com/fixture/kit/blob/${f.source}/docs/guide.md#first).`,
      )
    },
  )
  kitMutation(
    'rewrite-code-spans',
    [literal],
    'tokens.lastIndex = codeSpanEnd(line, marker, tokens.lastIndex, number)',
    'if (root) break; tokens.lastIndex = codeSpanEnd(line, marker, tokens.lastIndex, number)',
    `missing output: ${literal}`,
    (f) => {
      f.ok(['--dry-run'])
      f.expect(literal)
    },
  )
  kitMutation(
    'drop-angle-rule',
    ['- Keep <span title="[fake](docs/fake.md)">literal</span>.'],
    "if (marker === '<')",
    "if (marker === '<') return",
    'doc gate accepted HTML outside inline code',
    (f) => {
      f.refuse(['--check-changelog'], 'doc gate accepted HTML outside inline code')
      f.expect(
        'CHANGELOG.md line 7: < is not allowed outside inline code; write `a < b` or `<component>`',
      )
    },
  )
  kitMutation(
    'drop-empty-segment-rule',
    ['- [Kit docs](docs/kit//README.md)'],
    "if (path.split('/').includes(''))",
    'if (false)',
    grammar,
    (f) => f.grammarRejected(7, 'without doubled or trailing slashes'),
  )
  const drift = 'doc gate accepted a changed released section'
  kitMutation(
    'accept-released-drift',
    ['- Pending change'],
    'if (actual.text === expected.text) return',
    'return',
    drift,
    (f) => {
      append(f.file('CHANGELOG.md'), '\n\n- Moved by a merge')
      f.refuse(['--check-changelog'], drift)
    },
  )
  const released = (f: Fixture) => {
    const path = f.file('CHANGELOG.md')
    write(
      path,
      `${changelogHeader}\n## kit/v0.2.0 — 2026-01-02\n\n- Minor release\n\n${read(f.state('old'))}`,
    )
    f.commit('release kit/v0.2.0')
    f.git('tag', '-am', 'kit/v0.2.0', 'kit/v0.2.0')
    return path
  }
  const rewritten = 'doc gate accepted a section rewritten after its own tag'
  kitMutation(
    'prefer-newest-copy',
    ['- Pending change'],
    'if (name === tag || !published.has(name))',
    'if (true)',
    rewritten,
    (f) => {
      const path = released(f)
      write(
        path,
        read(path).replace(
          '## kit/v0.2.0',
          '## kit/v0.2.1 — 2026-01-03\n\n- Patch release\n\n## kit/v0.2.0',
        ),
      )
      write(path, read(path).replace('- Minor release', '- Rewritten release'))
      f.commit('release kit/v0.2.1 with a rewritten section')
      f.git('tag', '-am', 'kit/v0.2.1', 'kit/v0.2.1')
      f.refuse(['--check-changelog'], rewritten)
    },
  )
  const below = 'doc gate accepted an untagged section below a released one'
  kitMutation(
    'accept-section-below-released',
    ['- Pending change'],
    'else if (above)',
    'else if (false)',
    below,
    (f) => {
      const path = released(f)
      write(
        path,
        read(path).replace(
          '## kit/v0.1.0',
          '## kit/v0.1.5 — 2026-01-02\n\n- Inserted\n\n## kit/v0.1.0',
        ),
      )
      f.refuse(['--check-changelog'], below)
    },
  )
  {
    const f = makeFixture(tmp, 'mutant-no-post-push-wait')
    f.origin()
    const r = refreshFixture(f)
    r.sequence('- open', `${r.previous} open`, '- open')
    mutant(
      f,
      tmp,
      'no-post-push-wait',
      'const current = this.waitForPullHead(pull, head)',
      `const current = this.api<Pull>(\`pulls/\${pull.number}\`); if (current.head.sha !== head) throw new Error("proposal changed")`,
    )
    killed(f, 'no-post-push-wait', 'expected the lagging proposal refresh to succeed', r.refresh)
  }
  {
    const f = makeFixture(tmp, 'mutant-accept-third-head')
    f.origin()
    const r = refreshFixture(f)
    r.sequence('- open', `${r.previous} open`, `${f.base} open`, '- open')
    mutant(f, tmp, 'accept-third-head', '(sha !== previous.head.sha && sha !== target)', 'false')
    killed(f, 'accept-third-head', 'expected an unsafe or unsynced proposal refresh to stop', () =>
      r.refused('proposal changed; rerun release preparation', 3),
    )
  }
  {
    const f = makeFixture(tmp, 'mutant-accept-retargeted')
    f.origin()
    const r = refreshFixture(f)
    r.sequence('- open staging')
    mutant(
      f,
      tmp,
      'accept-retargeted',
      "current.base?.ref !== 'main' || current.base.repo?.full_name !== this.repo",
      'false',
    )
    killed(
      f,
      'accept-retargeted',
      'expected an unsafe or unsynced proposal refresh to stop',
      r.retargetRefused,
    )
  }
}

function main() {
  suite = createSuite('release-prepare self-test')
  const tmp = tempDir('release-prepare-')
  try {
    const bin = join(tmp, 'bin')
    mkdirSync(bin)
    executable(
      join(bin, 'gh'),
      `import { fakeGh } from ${JSON.stringify(import.meta.path)}; process.exitCode = fakeGh(process.argv.slice(2))\n`,
    )
    // Move only the process clock; an explicit source committer Date stays real.
    write(
      join(tmp, 'clock.js'),
      `const instant = Date.parse(process.env.FIXTURE_CLOCK);
      globalThis.Date = new Proxy(Date, {
        construct(target, args, newTarget) {
          return Reflect.construct(target, args.length ? args : [instant], newTarget);
        },
      });\n`,
    )
    let step: string | undefined
    const kitEligibility = () =>
      (step ??= eligibilityStep(
        readWorkflow(join(kitRoot, '.github/workflows/release-prepare.yml')),
      ))
    runKitCases(tmp, kitEligibility)
    runProductCases(tmp, kitEligibility)
    runMutations(tmp)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    suite.finish()
  }
}

if (import.meta.main) main()
