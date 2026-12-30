# Testing

## Phased tooling

| Phase                    | Add                                                                                           | Gate?                                                    |
| ------------------------ | --------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| **Now**                  | This doc · local `validate:full` (step list = root `package.json`) · existing Vitest + floors | Yes — local + CI guardrail                               |
| **B6 / Kit browser E2E** | Playwright Chromium against both Example Apps on Kit pushes to `main` and on manual dispatch. | No pull-request gate during observation                  |
| **Later**                | `test:critical` filter alias for CP-\*                                                        | Convenience, not replacement for full pre-push           |
| **Later**                | Mutation on `packages/auth`                                                                   | Nightly/manual signal only until &lt;5 min and low noise |

Before enabling PR checks, link ten consecutive `main` pushes where `Chromium journeys`
passed on the first attempt (go-silex/unkillable-kit#641). A green quickstart with Chromium
skipped does not count.

[Product journeys](ops-model.md#product-browser-journeys) are opt-in. They exercise Product
Apps and do not count towards the Kit streak. The Kit workflow that runs the Chromium streak is a `kit_only` file and is absent from a Product.

---
