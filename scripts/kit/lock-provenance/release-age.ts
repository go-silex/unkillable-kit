import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { validateReleaseAgeExcludes } from '../check-release-age-excludes'
import { readText } from './input'
import { object } from './metadata'

export function parseReleaseAge(text: string | undefined, productExcludes: ReadonlySet<string>) {
  try {
    const config = text === undefined ? undefined : object(Bun.TOML.parse(text))
    const install = object(config?.install)
    if (config?.install !== undefined && !install) throw new Error()
    const seconds = install?.minimumReleaseAge ?? 0
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) throw new Error()
    const excludes = validateReleaseAgeExcludes(install?.minimumReleaseAgeExcludes)
    for (const id of productExcludes) excludes.add(id)
    return { seconds, excludes }
  } catch {
    throw new Error(
      'bunfig.toml release age cannot be read; fix [install].minimumReleaseAge and minimumReleaseAgeExcludes',
    )
  }
}

export function releaseAge(root: string, productExcludes: ReadonlySet<string>) {
  const text = lstatSync(join(root, 'bunfig.toml'), { throwIfNoEntry: false })
    ? readText(root, 'bunfig.toml')
    : undefined
  return parseReleaseAge(text, productExcludes)
}

export function ageSelection(
  head: ReturnType<typeof parseReleaseAge>,
  base: ReturnType<typeof parseReleaseAge> | undefined,
  knownIds: ReadonlySet<string>,
) {
  const recheckAll = !base || head.seconds > base.seconds
  return (id: string) =>
    head.seconds > 0 &&
    !head.excludes.has(id) &&
    (recheckAll || !knownIds.has(id) || base?.excludes.has(id) === true)
}
