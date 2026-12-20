---
title: "Kit documentation"
description: "Index of the Kit contracts, runbooks and decision records."
---

# Kit documentation

Markdown here holds only what code cannot express: entrypoints and non-lintable rules, external contracts and operator runbooks, and architecture decision records. Code, types, tests, `package.json` and `biome.json` are the source of truth for everything else.

## Entrypoints and rules

- [`AGENTS.md`](../../AGENTS.md) and [agent invariants](./agent-invariants.md) — agent constitution.
- [`CONTRIBUTING.md`](../../CONTRIBUTING.md) — contribution and public-safe publication; disclosure: [`SECURITY.md`](../../SECURITY.md).
- [Issue tracker](../agents/issue-tracker.md) — labels, tiers and issue relations.
- [Glossary](../../GLOSSARY.md) — core Kit terms.

## Contracts and runbooks

- [Product consumer contract](./product-consumer-contract.md) — create, compose and upgrade a Product on the Kit.
- [Cloudflare deploy](./deploy-cloudflare.md) — environments, secrets, bindings, deploy and verification.
- [Testing and gates](./testing.md) — gates, coverage, test ownership, CI app and merge.
- [API contract](./api-contract.md) — the published `example-api` OpenAPI document.
- [Third-party notices](./third-party-notices.md).

## Decisions

- [Architecture index](./architecture/index.md) — the only list of ADRs and their status.

## Templates

- [Product CI](./templates/product-ci.example.yml), [validation script](./templates/product-validate.example.sh), [release prepare](./templates/product-release-prepare.example.yml), [Dependabot](./templates/product-dependabot.example.yml) and [schema manifest](./templates/kit-schema-manifest.example.json).
