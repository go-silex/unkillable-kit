/** Literal project path accepted by both `bun check` gates. */
export function literalProjectPath(operand: string | undefined): operand is string {
  return operand !== undefined && /^(?!-)[A-Za-z0-9_./-]+$/.test(operand)
}

/**
 * Flags after `bun check`: `--no-script`, `--no-pretty`, and one `-p` / `--project` operand.
 * Undefined rejects an unknown flag, a missing operand, a second project, or a non-literal path.
 * Callers keep their own default path and whether `--no-script` is required.
 */
export function parseBunCheckFlags(
  flags: readonly string[],
): { project?: string; noScript: boolean } | undefined {
  let project: string | undefined
  let noScript = false
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]
    if (flag === '--no-script') {
      noScript = true
      continue
    }
    if (flag === '--no-pretty') continue
    const operand =
      flag === '-p' || flag === '--project'
        ? flags[++i]
        : flag?.startsWith('--project=')
          ? flag.slice('--project='.length)
          : undefined
    if (project !== undefined || !literalProjectPath(operand)) return undefined
    project = operand
  }
  return { project, noScript }
}
