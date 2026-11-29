#!/usr/bin/env node
// biome-ignore format: Older Kit upgrades call this after merging the new tree; remove in go-silex/unkillable-kit#308.
process.exit(require('node:child_process').spawnSync('bun', ['--no-env-file', `--config=${__dirname}/../../config/kit/bunfig.gates.toml`, `${__dirname}/configure-product-dependabot.ts`, ...process.argv.slice(2)], { stdio: 'inherit' }).status ?? 1)
