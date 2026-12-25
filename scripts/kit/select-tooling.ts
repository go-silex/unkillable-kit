import { decide, select } from './root-gate-tooling-selection'

// Hosted entry: `ci.yml` asks whether the pull request or push needs the tooling lane. The
// pre-push hook calls `decidePush` in `root-gate-push-selection.ts`.
process.exitCode = decide(() => select(process.argv.slice(2)), console.error)
