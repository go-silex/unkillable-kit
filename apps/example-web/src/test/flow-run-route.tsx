import { createRootRoute, createRoute, Outlet, RouterProvider } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import type { MeResponse } from '../lib/auth'
import { OrgProvider } from '../lib/org-context'
import { AdminFlowRunPage } from '../routes/admin/flow-run'
import { createTestQueryClient } from './query-client'
import { createTestRouter, renderWithAppProviders } from './render'

/** Mounts the admin flow run page at its route, under the org provider. */
export function renderAdminFlowRun(me: MeResponse, runId: string, orgControls?: ReactNode) {
  const queryClient = createTestQueryClient()
  const root = createRootRoute({
    component: () => (
      <OrgProvider me={me}>
        <Outlet />
        {orgControls}
      </OrgProvider>
    ),
  })
  const detail = createRoute({
    getParentRoute: () => root,
    path: '/admin/flows/runs/$runId',
    component: () => <AdminFlowRunPage runId={runId} />,
  })
  const router = createTestRouter(
    root.addChildren([detail]),
    `/admin/flows/runs/${runId}`,
    queryClient,
  )
  renderWithAppProviders(<RouterProvider router={router} />, { queryClient })
}
