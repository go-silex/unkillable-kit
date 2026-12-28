/** Request and bucket fixtures shared by the Better Auth throttle tests. */

import { expect } from 'vitest'
import type { KitRepoDb } from '../repos/db-type'
import { rateLimitBuckets } from '../tenancy-schema'

const BASE = 'http://localhost:8787/api/auth'

export function req(
  method: string,
  path: string,
  init: { body?: string; type?: string } = {},
): Request {
  const headers = new Headers()
  if (init.type !== undefined) headers.set('content-type', init.type)
  return new Request(`${BASE}${path}`, { method, headers, body: init.body })
}

export const emailPost = (path: string, email: unknown) =>
  req('POST', path, { type: 'application/json', body: JSON.stringify({ email }) })

export async function counts(db: KitRepoDb): Promise<Record<string, number>> {
  const rows = await db.select().from(rateLimitBuckets)
  return Object.fromEntries(rows.map((r) => [r.bucketKey, r.count]))
}

export const rejectsWith = (p: Promise<unknown>, code: string, status: number) =>
  expect(p).rejects.toMatchObject({ code, status })
