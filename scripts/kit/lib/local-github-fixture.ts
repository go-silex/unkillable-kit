import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function localGitHubFixture(bin: string, remote: string): NodeJS.ProcessEnv {
  mkdirSync(bin, { recursive: true })
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
prefix=
if [ "$1" = --no-replace-objects ]; then prefix=--no-replace-objects; shift; fi
if [ "$FIXTURE_GITHUB" = 1 ] && [ "$1" = remote ] && [ "$2" = get-url ]; then
  echo "\${FIXTURE_URL:-https://github.com/fixture/product.git}"
  exit
fi
if [ "$FIXTURE_GITHUB" = 1 ] && [ "$1" = ls-remote ] && [ "$2" = --get-url ] && [ "$3" = "\${FIXTURE_URL:-https://github.com/fixture/product.git}" ]; then
  echo "$3"
  exit
fi
if [ "$FIXTURE_GITHUB" = 1 ] && [ "$1" = ls-remote ] && [ "$3" = "\${FIXTURE_URL:-https://github.com/fixture/product.git}" ]; then
  shift 3
  exec "$FIXTURE_GIT" \${prefix:+"$prefix"} ls-remote --heads "$FIXTURE_REMOTE" "$@"
fi
exec "$FIXTURE_GIT" \${prefix:+"$prefix"} "$@"
`,
  )
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
[ "$1" = api ] && [ "$2" = --hostname ] && [ "$3" = github.com ] || exit 1
[ -z "\${GH_HOST+x}" ] && [ -z "\${GH_ENTERPRISE_TOKEN+x}" ] || exit 1
[ "$FIXTURE_REJECT_GH" != 1 ] || exit 1
case "$6" in
  repos/fixture/product) printf '%s' "$FIXTURE_REPO_JSON" ;;
  repos/fixture/product/pulls) printf '%s' "$FIXTURE_PR_JSON" ;;
  *) exit 1 ;;
esac
`,
  )
  chmodSync(join(bin, 'git'), 0o755)
  chmodSync(join(bin, 'gh'), 0o755)
  return {
    PATH: `${bin}:${process.env.PATH}`,
    FIXTURE_GIT: realGit,
    FIXTURE_REMOTE: remote,
    FIXTURE_GITHUB: '1',
    FIXTURE_REPO_JSON: JSON.stringify({
      fork: false,
      full_name: 'fixture/product',
      html_url: 'https://github.com/fixture/product',
      url: 'https://api.github.com/repos/fixture/product',
    }),
  }
}
