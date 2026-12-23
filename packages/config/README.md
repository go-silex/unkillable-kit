# Shared tooling configuration

This directory contains shared tooling assets, not a code package.

- `tsconfig.base.json`: shared TypeScript compiler configuration.
- `tsconfig.worker.json`: shared TypeScript compiler configuration for non-browser Worker packages (`ES2022` without `DOM`, `@cloudflare/workers-types`, `noEmit: true`).
- `vitest-coverage.mts`: shared Vitest coverage configuration.
- `vitest-workers.mts`: shared CI worker count for Vitest configs.
- `vitest-dom.mts`: shared Testing Library async wait settings for DOM test setup.
- `vite-web-identity.mts`: shared Vite plugin projecting App-owned Visual Identity into HTML, CSS and `/theme-boot.js`.
