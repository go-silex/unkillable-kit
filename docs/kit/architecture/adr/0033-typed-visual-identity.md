---
title: 'ADR-0033 — Typed visual identity across rendering surfaces'
status: accepted
normative: true
date: 2026-12-16
axial: false
related:
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0022-minimal-starter-apps.md
  - packages/ui/README.md
  - 'go-silex/unkillable-kit#791'
summary: 'One typed visual identity resolves to standalone data and CSS at build time'
---

# ADR-0033 — Typed visual identity across rendering surfaces

## Context

The neutral UI roles lived only in CSS. A standalone renderer would have to copy them or load the web styling and runtime. Products own their visual identity, and a named visual context such as a handout is independent of whether it renders in light or dark mode.

## Decision

1. `@kit/ui/visual-identity` owns the neutral identity and resolves typed partial input into plain data for both color modes. Its import graph must not load React, the DOM, styles, external services or Product code.
2. Resolve each property in order: Kit neutral → normalized Skin → normalized Document identity → local overrides. Within a layer, the selected Visual Context overrides that layer's ordinary values. Keep the winning source per property. A missing property inherits; an explicit choice is validated, not repaired.
3. The CSS projection is static and deterministic. The Kit's two UI stylesheets consume the same generated neutral tokens. They keep their existing public paths, `.dark` behavior and font distinction: the base uses system fonts; the styled entry point adds Geist. The projection neither loads assets nor requires UI components.
4. Check opaque semantic text/background pairs at 4.5:1. Preserve the inherited light muted pair for unchanged neutral output only. Reject an unreadable explicit pair with its roles, mode, sources and a correction. The check is not a substitute for application-level accessibility testing.
5. Product-owned code can compose the typed interface or continue to override CSS in Product paths. External format adapters, asset loading, runtime theme services and migrations of consumer styles are outside this decision.

## Alternatives rejected

- Per-App palettes repeat the same roles and do not provide standalone data.
- A theme server adds network and runtime state to a build-time decision.
- The React entry point couples non-web renderers to a component runtime they do not need.
