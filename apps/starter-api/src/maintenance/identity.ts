import { resolveVisualIdentity } from '@kit/ui/visual-identity'

/** The maintenance Worker and its gallery preview render with this identity and artwork. */
export const maintenanceIdentity = resolveVisualIdentity({
  overrides: { displayName: 'Service en ligne' },
})

/** Local icon or logo paths mapped to trusted, self-contained SVG from the Worker source. */
export const maintenanceMarks: Readonly<Record<string, string>> = {}
