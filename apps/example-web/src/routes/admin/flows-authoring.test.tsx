import { act, fireEvent, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { beforeEach, expect, it, vi } from 'vitest'
import { apiFetch, StalePrincipalError } from '../../lib/api'
import type { FlowPlanResponse } from '../../lib/flows'
import { en } from '../../messages/en'
import { createTestQueryClient } from '../../test/query-client'
import { renderWithAppProviders } from '../../test/render'
import { FlowsAuthoringCard } from './flows-authoring'

vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return { ...actual, apiFetch: vi.fn() }
})

beforeEach(() => {
  localStorage.setItem('kit.locale', 'en')
  vi.mocked(apiFetch).mockReset()
})

it('does not claim that a plan check saved anything when its response is withheld', async () => {
  const error = vi.spyOn(toast, 'error')
  vi.mocked(apiFetch).mockRejectedValue(new StalePrincipalError(true))
  const view = renderWithAppProviders(<FlowsAuthoringCard orgId="a" />)
  fireEvent.click(view.getByRole('button', { name: en.flowsCheck }))
  await waitFor(() => expect(error).toHaveBeenCalledTimes(1))
  const description = String(error.mock.calls[0]?.[1]?.description)
  expect(description).toBe(en.errCompletedSessionChanged)
  expect(description).not.toMatch(/saved/i)
})

it('keeps the submitted Organization and YAML across a view switch', async () => {
  let resolve!: (value: FlowPlanResponse) => void
  const promise = new Promise<FlowPlanResponse>((done) => {
    resolve = done
  })
  vi.mocked(apiFetch).mockReturnValue(promise)
  const qc = createTestQueryClient()
  const invalidate = vi.spyOn(qc, 'invalidateQueries')
  const view = renderWithAppProviders(<FlowsAuthoringCard key="a" orgId="a" />, { queryClient: qc })
  const field = view.getByRole('textbox')
  fireEvent.change(field, { target: { value: 'plan: A' } })
  fireEvent.click(view.getByRole('button', { name: /save plan/i }))
  view.rerender(<FlowsAuthoringCard key="b" orgId="b" />)
  expect((view.getByRole('textbox') as HTMLTextAreaElement).value).not.toBe('plan: A')
  await waitFor(() => expect(apiFetch).toHaveBeenCalled())
  expect(vi.mocked(apiFetch).mock.calls[0]?.[1]).toMatchObject({
    headers: { 'X-Org-Id': 'a' },
    body: expect.stringContaining('plan: A'),
  })
  await act(async () => {
    resolve({
      plan: { id: 'plan_a', orgId: 'a', planKey: 'A', version: 1, enabled: true, digest: 'digest' },
      requestId: 'r',
    })
  })
  await waitFor(() =>
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['flows', 'plans', 'a'] }),
  )
})
