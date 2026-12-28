import assert from 'node:assert/strict'
import type { SelfTestSuite } from './self-test'

interface BanlistResult {
  code: number
  stdout: string
  stderr: string
}
// Writes `script` as the `rg` of a fresh checkout and returns the banlist run that launches it.
type RgShim = (name: string, script: string) => () => BanlistResult

export function banlistSearchCases(suite: SelfTestSuite, shim: RgShim) {
  const noisyMiss = shim(
    'noisy-miss',
    `case " $* " in
  *" share-mcp packages "*)
    printf 'stdout context\\n'
    printf 'warning: incomplete search\\n  detail\\n\\n' >&2
    ;;
esac
exit 1`,
  )
  suite.test('banlist refuses an rg no-match status with stderr and retains diagnostics', () => {
    const result = noisyMiss()
    assert.equal(result.code, 1, result.stderr)
    assert.equal(result.stdout, 'stdout context\n')
    assert.match(
      result.stderr,
      /rg failed \(exit 1\) for \/share-mcp\/: warning: incomplete search\n {2}detail\n\ncheck-banned-strings: FAILED\n$/,
    )
  })

  // Each shim below answers the first search only; the later searches are clean misses.
  const transient = shim(
    'transient-failure',
    `[ -e failed-once ] && exit 1
: > failed-once
printf 'transient read error\\n' >&2
exit 2`,
  )
  suite.test('banlist refuses an rg failure that the later searches do not reproduce', () => {
    const result = transient()
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(
      result.stderr,
      /rg failed \(exit 2\) for .*share-mcp\/: transient read error\ncheck-banned-strings: FAILED\n$/,
    )
  })

  const vanished = shim(
    'vanished-match',
    `[ -e matched-once ] && exit 1
: > matched-once
echo 'packages/leak.ts:1:shlink'`,
  )
  suite.test('banlist refuses a match that the later searches do not reproduce', () => {
    const result = vanished()
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.equal(result.stdout, '')
    assert.match(
      result.stderr,
      /a match under packages did not recur; run again\ncheck-banned-strings: FAILED\n$/,
    )
  })

  const allowed = shim(
    'allowed-hit-with-warning',
    `case " $* " in
  *" /api/me "*)
    printf 'warning: incomplete /api/me search\\n' >&2
    printf 'apps/example-web/src/lib/auth.ts\\0001:/api/me'
    ;;
  *) exit 1 ;;
esac`,
  )
  suite.test('banlist refuses a warning beside an allowed unterminated /api/me hit', () => {
    const result = allowed()
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.equal(result.stdout, '')
    assert.match(
      result.stderr,
      /rg failed \(exit 0\) for \/\/api\/me\/: warning: incomplete \/api\/me search\ncheck-banned-strings: FAILED\n$/,
    )
  })

  const ignored = `apps/example-web/src/page.ts\\0001:// /api/me ${'x'.repeat(1024)}`
  const largeCapture = shim(
    'large-capture',
    `case " $* " in
  *" /api/me "*)
    printf 'apps/example-web/src/first.ts\\0001:first /api/me\\n'
    n=0
    while [ "$n" -lt 1024 ]; do
      printf '${ignored}\\n'
      n=$((n + 1))
    done
    printf 'second /api/me\\n' >&2
    printf 'apps/example-web/src/third.ts\\0001:third /api/me\\n'
    ;;
  *) exit 1 ;;
esac`,
  )
  suite.test('banlist filters only hits and retains both search streams beyond 1 MiB', () => {
    const result = largeCapture()
    assert.equal(result.code, 1, result.stderr)
    assert.equal(
      result.stdout,
      'apps/example-web/src/first.ts:1:first /api/me\napps/example-web/src/third.ts:1:third /api/me\n',
    )
    assert.match(result.stderr, /rg failed \(exit 0\) for \/\/api\/me\/: second \/api\/me\n/)
    assert.match(result.stderr, /BANLIST HIT: \/api\/me /)
  })
}
