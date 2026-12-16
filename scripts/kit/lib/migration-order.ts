/** Match Wrangler D1's numeric first segment, then code-unit filename ordering. */
export function compareMigrationNames(a: string, b: string): number {
  const aNum = Number.parseInt(a.split('_')[0] ?? '', 10)
  const bNum = Number.parseInt(b.split('_')[0] ?? '', 10)
  const aFinite = Number.isFinite(aNum)
  const bFinite = Number.isFinite(bNum)
  if (aFinite && bFinite && aNum !== bNum) return aNum - bNum
  if (aFinite !== bFinite) return aFinite ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}
