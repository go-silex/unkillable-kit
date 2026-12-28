/** Repeated `action@SHA` comments. Nested `tooling:` is not the job; checkout is repeated across jobs and steps. */
export function pinRepeats(checkout: string): [string, string, string, string, number][] {
  const pin = `actions/checkout@${checkout}`
  const fault = 'SHA pin needs a trailing version comment'
  const ok =
    'check-actions-pin: OK (6 pinned ref(s), 3 action(s), 1 local ref(s), 2 workflow file(s), 0 uncached Bun setup(s) in writer jobs)'
  const out: [string, string, string, string, number][] = []
  for (const [dir, title, comments, line, expected] of [
    [
      'repeat-ok',
      'repeated action@SHA, each comment valid',
      [' # v7.0.1', ' # v7.0.2', ' # v7'],
      0,
      0,
    ],
    [
      'repeat-first',
      'repeated action@SHA, missing comment on the first copy',
      ['', ' # v7.0.1', ' # v7.0.1'],
      7,
      1,
    ],
    [
      'repeat-cross',
      'repeated action@SHA, missing comment in the later job',
      [' # v7.0.1', '', ' # v7.0.1'],
      10,
      1,
    ],
    [
      'repeat-second',
      'repeated action@SHA, wrong comment on the second step',
      [' # v7.0.1', ' # v7.0.1', ' # not-a-version'],
      11,
      1,
    ],
  ] as const) {
    out.push([
      dir,
      title,
      `jobs:
  plan:
    outputs:
      tooling: \${{ steps.tooling.outputs.run }}
    steps:
      - uses: ${pin}${comments[0]}
  tooling:
    steps:
      - uses: ${pin}${comments[1]}
      - uses: ${pin}${comments[2]}
      - uses: acme/ci@${checkout} # v1.0.0
`,
      expected === 0 ? ok : `.github/workflows/pin-case.yml:${line}: ${fault}`,
      expected,
    ])
  }
  out.push(
    [
      'repeat-name-decoy',
      'step name with the pin and a version comment is not the missing uses',
      `jobs:
  verify:
    steps:
      - uses: ${pin} # v7.0.1
      - name: ${pin} # v7.0.1
      - uses: ${pin}
`,
      `.github/workflows/pin-case.yml:7: ${fault}`,
      1,
    ],
    [
      'repeat-run-decoy',
      'run command with the pin and a version comment is not the missing uses',
      `jobs:
  verify:
    steps:
      - uses: ${pin} # v7.0.1
      - run: echo ${pin} # v7.0.1
      - uses: ${pin}
`,
      `.github/workflows/pin-case.yml:7: ${fault}`,
      1,
    ],
    [
      'repeat-between',
      'name and run citing the pin without a comment sit between two annotated uses',
      `jobs:
  verify:
    steps:
      - uses: ${pin} # v7.0.1
      - name: ${pin}
      - run: echo ${pin}
      - uses: ${pin} # v7.0.2
`,
      'check-actions-pin: OK (4 pinned ref(s), 2 action(s), 1 local ref(s), 2 workflow file(s), 0 uncached Bun setup(s) in writer jobs)',
      0,
    ],
  )
  return out
}
