# Testing

## Phased tooling

| Phase                    | Add                                                                                                                    | Gate?                                                    |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| **Now**                  | This doc · local `validate:full` (step list = root `package.json`) · existing Vitest + floors                          | Yes — local + CI guardrail                               |
| **B6 / Kit browser E2E** | Playwright Chromium against both Example Apps; phase 1 observes pushes to `main` and manual dispatch, only in Kit mode | No pull-request gate during observation                  |
| **Later**                | `test:critical` filter alias for CP-\*                                                                                 | Convenience, not replacement for full pre-push           |
| **Later**                | Mutation on `packages/auth`                                                                                            | Nightly/manual signal only until &lt;5 min and low noise |

---
