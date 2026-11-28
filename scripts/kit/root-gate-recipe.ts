import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The Bun flags of a gate launch: Bun loads no cwd `.env` and reads the empty gates config
 * instead of the tree's `bunfig.toml`, so neither file can set a variable, run a preload or
 * change how a script runs. The runner and its dispatch of each task use them, because every task
 * inherits their environment: otherwise either file could re-point a gate scanner through its
 * `*_ROOT` override (go-silex/unkillable-kit#242).
 */
export const gateFlags = ['--no-env-file', '--config=config/kit/bunfig.gates.toml']

/** The launch every lane recipe (`validate:full`, `validate:tooling`) starts with. */
export const rootGateLaunch = `bun ${gateFlags.join(' ')} run scripts/kit/root-gate.ts`

/**
 * The environment of a task. Bun reads `BUN_OPTIONS` in every runtime, so `--no-env-file` there
 * keeps a cwd `.env` out of every Bun runtime that the task starts with its inherited environment,
 * whatever the launch. `ROOT_GATE_INVOKER_BUN_OPTIONS` keeps the invoker's own value, for a script
 * that must resolve something exactly as the invoker's own Bun would (`check-lock-ranges.ts`).
 */
export function gateEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const invoker = env.ROOT_GATE_INVOKER_BUN_OPTIONS ?? env.BUN_OPTIONS ?? ''
  return {
    ...env,
    ROOT_GATE_INVOKER_BUN_OPTIONS: invoker,
    BUN_OPTIONS: [invoker, '--no-env-file'].filter(Boolean).join(' '),
  }
}

/**
 * Why the runner refuses the root `bunfig.toml` of `root`, if it does. The file may set install
 * policy only. Bun applies its other sections (`preload`, `define`, `[run]`, `[test]`…) to every
 * Bun launch in the tree that does not use the gates config, and the gate flags cannot reach the
 * launch that starts the runner. So the runner refuses such a file before any task runs.
 */
export function bunfigRefusal(root: string): string | undefined {
  const path = join(root, 'bunfig.toml')
  if (!existsSync(path)) return undefined
  let sections: string[]
  try {
    sections = Object.keys(Bun.TOML.parse(readFileSync(path, 'utf8')) as object)
  } catch {
    return 'root bunfig.toml cannot be read as TOML'
  }
  const extra = sections.filter((section) => section !== 'install')
  if (extra.length === 0) return undefined
  return `root bunfig.toml may set [install] only; found: ${extra.join(', ')}`
}

/** The tasks of a lane recipe: the words after the runner script, whatever launch precedes it. */
export function recipeTasks(source: string): string[] {
  const words = source.split(' ')
  const runner = words.indexOf('scripts/kit/root-gate.ts')
  return runner === -1 ? [] : words.slice(runner + 1)
}
