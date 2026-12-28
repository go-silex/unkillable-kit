import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hermeticGitEnv } from './hermetic-git'
import { chomp, run } from './self-test'

export const readToken = ['read', 'token'].join('-')
export const writeToken = ['write', 'token'].join('-')
export const defaultGates = ['.github/workflows/ci.yml', '.github/workflows/secret-scan.yml']
export const lines = (...values: string[]) => `${values.join('\n')}\n`
export const read = (path: string) => readFileSync(path, 'utf8')
export const json = (path: string) => JSON.parse(read(path))
export const writeJson = (path: string, value: unknown) =>
  writeFileSync(path, `${JSON.stringify(value)}\n`)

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
  if (GH_TOKEN !== (method === 'GET' ? readToken : writeToken)) return method === 'GET' ? 92 : 93
  if (method !== 'GET') appendFileSync(state('writes'), lines(`${method} ${path}`))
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
            {
              workflow_runs: defaultGates.map((gate, index) => ({
                id: index + 1,
                path: gate,
                head_sha: sha,
                head_branch: 'main',
                event: 'push',
                conclusion: 'success',
              })),
            },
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
        writeFileSync(state('pull-reads'), lines(String(count)))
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
