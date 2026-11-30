import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fail, requireCommand } from './check_lib.ts'
import { loadKitApps } from './lib/kit-apps.ts'

const root = resolve(import.meta.dirname, '../..')
const [task, ...args] = process.argv.slice(2)
const { carried, omitted } = loadKitApps(root)

if (task === 'build:kit') {
  const filters: string[] = []
  for (const app of ['example-api', 'example-web', 'starter-api', 'starter-web']) {
    if (carried.includes(app)) filters.push(`--filter=@kit/${app}`)
    else if (omitted.includes(app)) console.log(`${task}: skipped build for omitted Kit App ${app}`)
  }
  if (filters.length === 0) console.log(`${task}: no carried Kit App build targets`)
  else {
    const result = spawnSync('turbo', ['run', 'build', ...filters, ...args], {
      cwd: root,
      stdio: 'inherit',
    })
    requireCommand('turbo', result)
  }
} else if (task === 'smoke:mcp') {
  if (omitted.includes('mcp-example'))
    console.log(`${task}: skipped stdio smoke for omitted Kit App mcp-example`)
  else {
    const result = spawnSync(
      process.execPath,
      ['run', '--filter', '@kit/mcp-example', 'smoke:stdio', ...args],
      {
        cwd: root,
        stdio: 'inherit',
      },
    )
    requireCommand(task, result)
  }
} else fail(`Unknown Kit App task: ${task ?? '(missing)'}`)
