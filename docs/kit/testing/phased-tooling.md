# Testing

## Phased tooling

| Phase                    | Add                                                                                           | Gate?                                                    |
| ------------------------ | --------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| **Now**                  | This doc · local `validate:full` (step list = root `package.json`) · existing Vitest + floors | Yes — local + CI guardrail                               |
| **B6 / Kit browser E2E** | Playwright Chromium against both Example Apps in Kit CI.                                      | Ready PRs in the workflow's paths, via merge-on-green    |
| **Later**                | `test:critical` filter alias for CP-\*                                                        | Convenience, not replacement for full pre-push           |
| **Later**                | Mutation on `packages/auth`                                                                   | Nightly/manual signal only until &lt;5 min and low noise |

[Kit browser E2E](https://github.com/go-silex/unkillable-kit/blob/main/.github/workflows/e2e.yml)
runs `Chromium journeys` on Ready pull requests to `main` that match its `pull_request` path
filter. Kit pushes to `main` and manual dispatch also run `Clean quickstart`. A draft starts no
runner, and a pull request outside the paths has no browser check to wait for.

`merge-on-green` holds a pull request while a listed browser check is pending or failing. It does
not require that check to exist, so an evaluation that runs before GitHub lists it does not wait
for it. A successful run [wakes the gate](ops-model.md#merge-wakeup-contract) without admitting
the pull request.

The pull-request trigger followed ten consecutive `main` pushes where `Chromium journeys` passed
on the first attempt
([record](https://github.com/go-silex/unkillable-kit/pull/1132#issuecomment-8224999922),
go-silex/unkillable-kit#641).

[Product journeys](ops-model.md#product-browser-journeys) are opt-in and exercise Product Apps.
The Kit workflow is a `kit_only` file and is absent from a Product.

---
