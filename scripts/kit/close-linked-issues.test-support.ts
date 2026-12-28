// Runs the shipped `close-linked-issues.yml` github-script against a fake client: no network.
// Registered by `test-release-prepare.ts`, whose release notes policy mirrors this workflow.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

type Script = (github: unknown, context: unknown, core: unknown) => Promise<void>
type Workflow = { jobs: { 'close-linked-issues': { steps: [{ with: { script: string } }] } } }
const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
  ...parameters: string[]
) => Script

const own = { owner: 'go-silex', repo: 'unkillable-kit' }
const closing = (issue_number: number) => ({ ...own, issue_number, state: 'closed' })

function shippedScript(root: string): Script {
  const source = readFileSync(join(root, '.github/workflows/close-linked-issues.yml'), 'utf8')
  const workflow = Bun.YAML.parse(source) as Workflow
  const { script } = workflow.jobs['close-linked-issues'].steps[0].with
  return new AsyncFunction('github', 'context', 'core', script)
}

export function closeLinkedIssuesCases(root: string): Array<[string, () => Promise<void>]> {
  const script = shippedScript(root)
  const updatesFor = async (body: string) => {
    const updates: unknown[] = []
    await script(
      { rest: { issues: { update: async (request: unknown) => updates.push(request) } } },
      { repo: own, payload: { pull_request: { body } } },
      { info: () => undefined, warning: (message: string) => assert.fail(message) },
    )
    return updates
  }
  return [
    [
      'linked issues: a closing verb inside another word or spelled with a look-alike closes nothing',
      async () => {
        for (const body of [
          'unresolved #12', // qualified-refs:ignore
          'hotfix #3', // qualified-refs:ignore
          'Unfixed: go-silex/unkillable-kit#4',
          'disclosed #5', // qualified-refs:ignore
          'pr\u00e9fixes go-silex/unkillable-kit#6',
          'pre\u0301fixes go-silex/unkillable-kit#7',
          'clo\u017fes go-silex/unkillable-kit#8',
        ]) {
          assert.deepEqual(await updatesFor(body), [], body)
        }
      },
    ],
    [
      'linked issues: every closing verb closes, in any case, with an optional colon',
      async () => {
        const body = [
          'close #1, Closes: #2, CLOSED #3, fix #4, Fixes: #5, Fixed #6, resolve #7, Resolves #8, RESOLVED: #9', // qualified-refs:ignore
          'CLOSE #10, CLOSES #11, FIX #12, FIXES #13, FIXED #14, RESOLVE #15, RESOLVES #16', // qualified-refs:ignore
        ].join('\n')
        assert.deepEqual(
          await updatesFor(body),
          Array.from({ length: 16 }, (_, index) => closing(index + 1)),
        )
      },
    ],
    [
      'linked issues: a mixed body closes each own issue once and skips foreign repositories',
      async () => {
        const body = [
          'unresolved #12 and hotfix #3 stay open, as does a mention of #13.', // qualified-refs:ignore
          'Closes #21', // qualified-refs:ignore
          '(fixes go-silex/unkillable-kit#22)',
          'Resolved: Go-Silex/Unkillable-Kit#21',
          'Fixes go-silex/other#23',
        ].join('\n')
        assert.deepEqual(await updatesFor(body), [closing(21), closing(22)])
      },
    ],
  ]
}
