import { maintenanceIdentity, maintenanceMarks } from './maintenance/identity'
import { createMaintenancePage } from './maintenance/page'

// Read-only previews for the Kit surface gallery (scripts/kit/gallery). They call the page
// renderer only: no Worker, environment, route or maintenance state is involved.
const page = createMaintenancePage(maintenanceIdentity, maintenanceMarks)
const hour = 3_600_000
const timings = [
  ['unscheduled', 'Without an estimate', () => null],
  ['scheduled', 'Estimated return ahead', () => new Date(Date.now() + 3 * hour).toISOString()],
  ['overdue', 'Estimate passed: extended', () => new Date(Date.now() - hour).toISOString()],
] as const

export const galleryPreviews = timings.map(([id, title, returnAt]) => ({
  id: `maintenance-${id}`,
  group: 'Maintenance',
  title,
  source: 'src/maintenance/page.ts',
  note: 'The page the maintenance Worker returns; the preview never sets MAINTENANCE_MODE.',
  render: ({ locale, mode }: { locale: 'en' | 'fr'; mode: 'light' | 'dark' }) => ({
    html: page({
      name: undefined,
      reason: undefined,
      locale,
      colorScheme: mode,
      returnAt: returnAt(),
      nonce: 'gallery-preview',
    }),
    identity: maintenanceIdentity,
  }),
}))
