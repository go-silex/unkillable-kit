#!/usr/bin/env bun
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '../..')
const fixture = mkdtempSync(join(tmpdir(), 'kit-production-alerts-'))
const relativeConfig = 'config/product/production-alerts.json'
const config = join(fixture, relativeConfig)
const settings = {
  targets: {
    workers: [{ name: 'example-worker', label: 'Example Worker' }],
    databases: [{ id: '00000000-0000-0000-0000-000000000001', label: 'Example Database' }],
  },
  thresholds: { http5xx: 2 },
}
const bindings = {
  PRODUCTION_ALERTS_CF_ACCOUNT_ID: 'a'.repeat(32),
  PRODUCTION_ALERTS_CF_TOKEN: ['fixture', 'analytics'].join(':'),
}
const legacyBindings = {
  ...bindings,
  GITHUB_EVENT_NAME: 'schedule',
  SLACK_FLINT_BOT_TOKEN: ['fixture', 'slack'].join(':'),
  SLACK_CHANNEL_BUGS_ALERT: 'C123456789',
  PRODUCTION_ALERTS_HEARTBEAT_URL: 'https://monitor.example.test/synthetic-inbox',
}

function command(
  entry: 'production-alerts' | 'production-alerts-config',
  args: string[] = [],
  env: NodeJS.ProcessEnv = bindings,
) {
  const result = spawnSync(
    process.execPath,
    [
      '--no-env-file',
      '--config=config/kit/bunfig.gates.toml',
      '--no-install',
      '--preload',
      './provider.ts',
      `scripts/kit/${entry}.ts`,
      ...args,
    ],
    { cwd: fixture, env, encoding: 'utf8', timeout: 3_000 },
  )
  if (result.error) throw result.error
  assert.equal(result.signal, null)
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

try {
  for (const path of [
    'package.json',
    'config/kit/bunfig.gates.toml',
    'scripts/kit/production-alerts.ts',
    'scripts/kit/production-alerts-config.ts',
    'packages/production-alerts/src',
  ]) {
    const target = join(fixture, path)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(join(root, path), target, { recursive: true })
  }
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(
    join(fixture, 'provider.ts'),
    `
    globalThis.fetch = async (input, init) => {
      const url = new URL(input)
      console.error('observed request ' + url.origin)
      if (url.origin !== 'https://api.cloudflare.com') throw new Error('Unexpected write')
      const { query } = JSON.parse(init.body)
      const data = query.includes('invocationType') ? [{ scriptName: 'example-worker', count: '2' }] : []
      return Response.json({ data, rows: data.length })
    }
  `,
  )
  assert.deepEqual(command('production-alerts-config'), {
    status: 1,
    stdout: '',
    stderr: `Missing ${relativeConfig} while production alerts are enabled\n`,
  })

  writeFileSync(config, `${JSON.stringify(settings, null, 2)}\n`)
  assert.deepEqual(command('production-alerts-config'), {
    status: 0,
    stdout: `${JSON.stringify(settings)}\n`,
    stderr: '',
  })
  assert.deepEqual(command('production-alerts-config', ['--unused']), {
    status: 1,
    stdout: '',
    stderr: 'Production alerts config takes no arguments\n',
  })
  for (const env of [legacyBindings, { ...bindings, GITHUB_EVENT_NAME: 'workflow_dispatch' }]) {
    assert.deepEqual(
      command('production-alerts', [], env),
      {
        status: 0,
        stdout:
          'Production alerts: 1 signal(s) from 2 configured target(s); dry run; no Slack post.\n',
        stderr: 'observed request https://api.cloudflare.com\n'.repeat(4),
      },
      env.GITHUB_EVENT_NAME,
    )
  }

  writeFileSync(config, JSON.stringify({ ...settings, thresholds: { http5xx: 0 } }))
  const invalidThreshold = 'thresholds.http5xx must be an integer from 1 to 1000000\n'
  assert.deepEqual(command('production-alerts-config'), {
    status: 1,
    stdout: '',
    stderr: invalidThreshold,
  })
  assert.deepEqual(command('production-alerts'), {
    status: 1,
    stdout: '',
    stderr: `::error title=Production alerts::${invalidThreshold}`,
  })

  writeFileSync(config, 'synthetic-invalid-data-not-for-logs')
  assert.deepEqual(command('production-alerts-config'), {
    status: 1,
    stdout: '',
    stderr: `Invalid JSON in ${relativeConfig}\n`,
  })
  writeFileSync(config, ' '.repeat(16_385))
  const invalidFile = `${relativeConfig} must be a readable regular file of at most 16 KiB\n`
  assert.deepEqual(command('production-alerts-config'), {
    status: 1,
    stdout: '',
    stderr: invalidFile,
  })

  const otherFile = join(fixture, 'valid-but-indirected.json')
  writeFileSync(otherFile, JSON.stringify(settings))
  rmSync(config)
  symlinkSync(otherFile, config)
  assert.deepEqual(command('production-alerts-config'), {
    status: 1,
    stdout: '',
    stderr: invalidFile,
  })
  console.log('Production alerts sparse CLI and config adapter checks passed')
} finally {
  rmSync(fixture, { recursive: true, force: true })
}
