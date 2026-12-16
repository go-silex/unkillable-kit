import {
  type DisplayPreferencePolicy,
  type DisplayPreferences,
  type ExplicitPreferences,
  resolveDisplayPreferences,
} from './display-preference-resolution'

export type { DisplayPreferencePolicy } from './display-preference-resolution'

function preferredLanguages(header: string | null): string[] | undefined {
  if (!header) return undefined
  const preferences: { language: string; weight: number }[] = []
  for (const range of header.split(',')) {
    const match =
      /^([a-z]{1,8}(?:-[a-z0-9]{1,8})*)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(
        range.trim(),
      )
    if (!match) continue
    const weight = match[2] === undefined ? 1 : Number(match[2])
    if (weight > 0) preferences.push({ language: match[1]!, weight })
  }
  return preferences.sort((a, b) => b.weight - a.weight).map(({ language }) => language)
}

/** Resolve an HTTP document without looking up a session or installing request middleware. */
export function resolveRequestDisplayPreferences<L extends string>(
  request: Request,
  policy: DisplayPreferencePolicy<L>,
  cookies?: { read: (header: string | null) => ExplicitPreferences },
): DisplayPreferences<L> {
  const explicit = cookies?.read(request.headers.get('Cookie'))
  const hint = request.headers.get('Sec-CH-Prefers-Color-Scheme')
  return resolveDisplayPreferences(policy, {
    explicit,
    systemDark: hint === '"dark"' ? true : hint === '"light"' ? false : undefined,
    languages: preferredLanguages(request.headers.get('Accept-Language')),
  })
}
