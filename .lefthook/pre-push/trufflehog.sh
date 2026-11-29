#!/usr/bin/env bash
exec bun --no-env-file --config=config/kit/bunfig.gates.toml scripts/kit/trufflehog-check.ts
