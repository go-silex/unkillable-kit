# Unkillable Kit

[![CI](https://github.com/go-silex/unkillable-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/go-silex/unkillable-kit/actions/workflows/ci.yml?query=branch%3Amain)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](docs/kit/licenses/MIT.txt)
[![Latest release](https://img.shields.io/github/v/release/go-silex/unkillable-kit?label=release)](https://github.com/go-silex/unkillable-kit/releases/latest)

A composable capability kit for SaaS on Cloudflare, with Organization isolation built in. It ships authentication, Organizations and roles, tasks and comments, notifications, governed flows and MCP tools as `@kit/*` Packages. Independent Products compose them in their own Apps and pull Kit upgrades without editing Kit-owned files.

![The example web App: task board of a demo Organization](docs/kit/assets/example-web-tasks.png)

## Quickstart

Install Bun 1.4.5 (see `packageManager` in `package.json`) and Node.js 26
(see `.node-version`; Wrangler runs on Node). Local development needs no Cloudflare account.

From the repository root:

```bash
bun install
cp apps/example-api/.dev.vars.example apps/example-api/.dev.vars
bun run db:migrate
bun run db:seed
bun run dev
```

The local API health endpoint is `http://127.0.0.1:8787/health`; the web app is served at `http://127.0.0.1:5173`. Sign in with `staff@kit.local` / `demo-password-change-me`. `.dev.vars` is gitignored and must contain only local values.

Locally, email uses the log transport: password-reset, magic-link and invitation emails are written to the API's terminal output instead of an inbox. Their tokens are redacted, so those links cannot be followed locally; sign in with a demo password instead.

Workers AI is unavailable locally. To opt in to remote Workers AI, run
`bun run --filter @kit/example-api dev:ai` instead of root `bun run dev`, and start the
web App separately. This requires a Cloudflare login and a configured AI Gateway.

### Demo users

The seed sources of truth are `apps/example-api/src/seed/demo-data.ts` and `apps/example-api/src/seed/tenancy-data.ts`.

| User               | Password                    | Role                    |
| ------------------ | --------------------------- | ----------------------- |
| `staff@kit.local`  | `demo-password-change-me`   | staff, multi-org        |
| `demo@kit.local`   | `demo-password-change-me`   | demo admin              |
| `demo-b@kit.local` | `demo-password-b-change-me` | user for IDOR scenarios |
| `super@kit.local`  | `demo-password-change-me`   | platform super-admin    |

Browser authentication uses Better Auth cookies; machine clients use Bearer `sk_` keys.

For individual app startup, MCP smoke, email behavior and the complete quality gate, follow the machine map in [`.dev/stack.yml`](.dev/stack.yml) and the [testing strategy](docs/kit/testing.md). The root `package.json` remains the source of truth for executable commands.

## What the Kit provides

| Capability                     | Packages                                                    |
| ------------------------------ | ----------------------------------------------------------- |
| Identity and access            | `@kit/auth`: sessions, `sk_` API keys, Organizations, roles |
| Work items                     | `@kit/tasks`, `@kit/comments`                               |
| Notifications and messaging    | `@kit/notifications`, `@kit/email`, `@kit/slack`            |
| Governed execution             | `@kit/flows`: plans, grants, permits and durable runs       |
| Agents and inference           | `@kit/mcp`, `@kit/infer`                                    |
| Data, files and telemetry      | `@kit/db`, `@kit/storage`, `@kit/otel`                      |
| User interface                 | `@kit/ui`, `@kit/i18n`, `@kit/api-client`, `@kit/changelog` |
| Shared contracts and utilities | `@kit/core`, `@kit/types`, `@kit/production-alerts`         |

Each Package except `@kit/production-alerts` states its entry points, composition rules and limits in its own `README.md`; production alerts are documented in [observability](docs/kit/observability.md#production-alerts). Packages marked incubating may still change shape.

Stack: TypeScript, Bun workspaces and Turborepo; Hono on Cloudflare Workers with D1, R2, Queues and Workflows; React with TanStack Router, Query and Form, Tailwind and shadcn on Base UI; Better Auth; FastMCP.

## Architecture

```mermaid
flowchart LR
  subgraph product["Product repository"]
    papi["Product API App<br/>Hono Worker"]
    pweb["Product web App<br/>React SPA"]
    pmcp["Product MCP App"]
  end
  subgraph kit["Kit, inherited as fetch-only upstream"]
    pkgs["@kit/* Packages"]
    examples["Example Apps<br/>example-api, example-web, mcp-example"]
  end
  subgraph cloudflare["Cloudflare"]
    workers["Workers"]
    d1[("D1")]
    r2[("R2")]
    queues["Queues and Workflows"]
    ai["Workers AI and AI Gateway"]
  end
  papi --> pkgs
  pweb --> pkgs
  pmcp --> pkgs
  examples --> pkgs
  pkgs --> workers
  pkgs --> d1
  pkgs --> r2
  pkgs --> queues
  pkgs --> ai
```

Packages never import Apps, and Product domain never enters a Package or an Example App. Example Apps exercise the Packages against real interfaces; they are not starting copies for a Product.

## Build a Product on the Kit

1. Create an empty repository for the Product that allows merge commits only, so upgrades keep the Kit's history. Do not use the GitHub Fork button: the Product stays independent of the Kit's fork network.
2. Before running the generator, install the GitHub CLI and authenticate it with access to that repository (`gh auth status`). The generator rewrites the remotes before it sets the `gh` default repository; if it stops after that step, follow the [day-0 checklist](docs/kit/playbooks/start-product.md#day-0-checklist) instead of rerunning it in the same clone.
3. Clone the Kit into a fresh directory and run the day-0 generator. It records the inherited Kit tip, turns the Kit remote into a fetch-only `upstream`, adds your repository as `origin`, copies `apps/starter-api` to `apps/<product>-api` (`--web` also copies the web starter, `--mcp` adds an MCP App) and runs the Kit and Product gates. It never pushes.

   ```bash
   git clone https://github.com/go-silex/unkillable-kit.git <product>
   cd <product>
   bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/create-product.ts <product> --origin <org>/<product> --accept-parent-origin --commit
   ```

4. Add your domain only in Product-owned paths such as `apps/<product>-*`. `bun run zero-edit` checks that Kit-owned paths still match the inherited Kit tip.
5. Pull later Kit upgrades with `bun run kit-upgrade`. The first upgrade that introduces `kit_only` runs the incoming Kit checkout's `scripts/kit/kit-upgrade.ts`, as the [consumer contract](docs/kit/product-consumer-contract.md#kit-only-maintenance-tools) describes. Do not delete those files by hand. The script merges the new Kit tip into a clean Product clone, never pushes, and runs `zero-edit` after the merge.

Read the [start-a-product playbook](docs/kit/playbooks/start-product.md) for the full day-0 checklist, the [theme recipe](docs/kit/ui-kit.md#product-theme-recipe) for Product identity, and the [consumer contract](docs/kit/product-consumer-contract.md) for path ownership, exceptions and upgrades.

## Repository shape

| Area                  | Role                                               |
| --------------------- | -------------------------------------------------- |
| `packages/*`          | Reusable `@kit/*` capabilities                     |
| `apps/example-api`    | Hono, D1 and R2 composition of the Packages        |
| `apps/example-web`    | TanStack and `@kit/ui` composition of the Packages |
| `apps/mcp-example`    | MCP catalogue and transport                        |
| `apps/example-alerts` | Scheduled production-alert Worker                  |
| `apps/starter-*`      | Minimal Apps the day-0 generator copies            |
| `docs/kit`            | Standards, architecture, processes and playbooks   |

## Documentation and governance

| Goal                                                         | Home                                                                                                                              |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Learn the vocabulary this repository uses                    | [`GLOSSARY.md`](GLOSSARY.md)                                                                                                      |
| Understand documentation authority and find any kit document | [`docs/kit/README.md`](docs/kit/README.md)                                                                                        |
| Understand stack and architecture                            | [`docs/kit/standards/stack.md`](docs/kit/standards/stack.md) · [`docs/kit/architecture/index.md`](docs/kit/architecture/index.md) |
| Test or verify a change                                      | [`docs/kit/testing.md`](docs/kit/testing.md)                                                                                      |
| Configure environments and deploy                            | [`docs/kit/environments.md`](docs/kit/environments.md) · [`docs/kit/deploy-cloudflare.md`](docs/kit/deploy-cloudflare.md)         |
| Contribute, or report a defect or vulnerability              | [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`SECURITY.md`](SECURITY.md)                                                               |
| Develop safely with agents                                   | [`docs/kit/processes/dev-process.md`](docs/kit/processes/dev-process.md) · [`AGENTS.md`](AGENTS.md)                               |

## Quality and security

Use the root `package.json` script `validate:full` as the kit gate; its internal steps are intentionally not duplicated here. Security-sensitive auth, Organization isolation, storage, archive, MCP, migration and deployment changes require targeted proof plus independent review.

Never commit secrets. Never push to a consumer repository's `upstream`. Report vulnerabilities by email as described in [SECURITY.md](SECURITY.md), not in a public issue.

## License

Kit-owned code is licensed under the [MIT License](docs/kit/licenses/MIT.txt), copyright UnkillableCompanies. A Product inherits that notice unchanged with the Kit material. It neither licenses a Product's own material nor describes any separate agreement that covers a Product. See [third-party notices](docs/kit/third-party-notices.md) for identified third-party material and its terms.
