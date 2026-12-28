import { expect, it, vi } from 'vitest'
import type { Env } from '../env'

const jobs = vi.hoisted(() => ({ maintenance: vi.fn(), alerts: vi.fn() }))

vi.mock(import('../notifications-delivery/maintenance'), () => ({
  runNotificationMaintenance: jobs.maintenance,
}))
vi.mock(import('@kit/production-alerts/application'), () => ({
  scheduledApplicationAlerts: jobs.alerts,
}))

import worker from '../index'

const maint = new Error('maintenance-reason-marker')
const alert = new Error('alerts-reason-marker')
const env = {} as Env
const controller = { cron: '*/5 * * * *', scheduledTime: 1, noRetry() {} } as ScheduledController

it.each([
  [jobs.maintenance, maint, jobs.alerts],
  [jobs.alerts, alert, jobs.maintenance],
] as const)('rethrows one rejection and runs the other job', async (failing, reason, other) => {
  jobs.maintenance.mockReset()
  jobs.alerts.mockReset()
  failing.mockRejectedValue(reason)
  other.mockResolvedValue(undefined)
  await expect(worker.scheduled(controller, env, {} as ExecutionContext)).rejects.toBe(reason)
  expect(other).toHaveBeenCalledOnce()
})

it('keeps both rejection reasons outside the public message', async () => {
  jobs.maintenance.mockRejectedValue(maint)
  jobs.alerts.mockRejectedValue(alert)
  const error = await worker
    .scheduled(controller, env, {} as ExecutionContext)
    .catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(AggregateError)
  expect((error as AggregateError).errors).toEqual(expect.arrayContaining([maint, alert]))
  expect((error as AggregateError).message).not.toContain('reason-marker')
})
