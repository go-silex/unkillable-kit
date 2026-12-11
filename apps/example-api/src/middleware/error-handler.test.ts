import { AppError } from '@kit/core'
import { StorageError } from '@kit/storage'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { describe, expect, it, vi } from 'vitest'
import { DEMO_EMAIL } from '../seed/demo-data'
import { createSeededDemoApi } from '../test/api-fixture'
import { businessSessionCookie } from '../test/business-session.test-support'
import type { AppEnv } from '../types'
import { mapHttpException, mapStorageError, onError } from './error-handler'
import { requestIdMiddleware } from './request-id'

const ORIGIN = 'http://localhost:5173'

async function loginDemo() {
  const { app, env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
  const cookie = await businessSessionCookie(env, DEMO_EMAIL)
  return { app, env, cookie }
}

describe('mapStorageError', () => {
  it('maps PATH_TRAVERSAL to validation 400 with safe message', () => {
    const mapped = mapStorageError(new StorageError('PATH_TRAVERSAL', 'path traversal rejected'))
    expect(mapped).toBeInstanceOf(AppError)
    expect(mapped?.code).toBe('VALIDATION_ERROR')
    expect(mapped?.status).toBe(400)
    expect(mapped?.message).toBe('Invalid storage path')
  })

  it('maps OUTSIDE_PREFIX to validation 400 with safe message', () => {
    const mapped = mapStorageError(new StorageError('OUTSIDE_PREFIX', 'key outside base prefix'))
    expect(mapped).toBeInstanceOf(AppError)
    expect(mapped?.code).toBe('VALIDATION_ERROR')
    expect(mapped?.status).toBe(400)
    expect(mapped?.message).toBe('Invalid storage path')
  })

  it('maps IO to scrubbed internal 500', () => {
    const mapped = mapStorageError(new StorageError('IO', 'provider leaked stack here'))
    expect(mapped).toBeInstanceOf(AppError)
    expect(mapped?.code).toBe('INTERNAL_ERROR')
    expect(mapped?.status).toBe(500)
    expect(mapped?.message).not.toContain('provider')
  })

  it('returns null for non-StorageError', () => {
    expect(mapStorageError(new Error('plain'))).toBeNull()
    expect(mapStorageError(AppError.notFound())).toBeNull()
    expect(mapStorageError(null)).toBeNull()
  })
})

describe('mapHttpException', () => {
  it('maps 400 HTTPException to VALIDATION_ERROR with Invalid JSON', () => {
    const mapped = mapHttpException(
      new HTTPException(400, { message: 'Malformed JSON in request body' }),
    )
    expect(mapped).toBeInstanceOf(AppError)
    expect(mapped?.code).toBe('VALIDATION_ERROR')
    expect(mapped?.status).toBe(400)
    expect(mapped?.message).toBe('Invalid JSON')
  })

  it('returns null for non-400 HTTPException (fail closed)', () => {
    expect(mapHttpException(new HTTPException(401, { message: 'nope' }))).toBeNull()
    expect(mapHttpException(new HTTPException(403, { message: 'nope' }))).toBeNull()
    expect(mapHttpException(new HTTPException(500))).toBeNull()
  })

  it('returns null for non-HTTPException', () => {
    expect(mapHttpException(new Error('plain'))).toBeNull()
    expect(mapHttpException(AppError.validation('x'))).toBeNull()
  })
})

describe('onError — malformed JSON body', () => {
  it('POST /api/notes with truncated JSON returns 400 VALIDATION_ERROR', async () => {
    const { app, env, cookie } = await loginDemo()
    const res = await app.request(
      '/api/notes',
      {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          Origin: ORIGIN,
        },
        body: '{"title":',
      },
      env,
    )
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('POST /api/notes with empty JSON body returns 400 VALIDATION_ERROR', async () => {
    const { app, env, cookie } = await loginDemo()
    const res = await app.request(
      '/api/notes',
      {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          Origin: ORIGIN,
        },
        body: '',
      },
      env,
    )
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })
})

describe('onError diagnostic contract', () => {
  const fixture = 'diagnostic-fixture-bbc41a72'

  it.each([
    {
      kind: 'unexpected error',
      makeError: (cause: Error) => new Error(fixture, { cause }),
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'Internal error',
    },
    {
      kind: 'storage IO error',
      makeError: (cause: Error) => Object.assign(new StorageError('IO', fixture), { cause }),
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'Internal error',
    },
    {
      kind: 'query error',
      makeError: (cause: Error) => new DrizzleQueryError('select ?', [fixture], cause),
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'Internal error',
    },
    {
      kind: 'storage validation error',
      makeError: (cause: Error) =>
        Object.assign(new StorageError('OUTSIDE_PREFIX', fixture), { cause }),
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid storage path',
    },
    {
      kind: 'authored validation error',
      makeError: (cause: Error) => Object.assign(AppError.validation('Invalid input'), { cause }),
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid input',
    },
  ])('logs only allowlisted diagnostic fields for $kind', async (scenario) => {
    const app = new Hono<AppEnv>()
    const requestId = 'req_diagnostics_contract'
    app.use('*', requestIdMiddleware)
    app.onError(onError)
    app.get('/', () => {
      const cause = new Error(fixture, { cause: new Error(fixture) })
      const error = scenario.makeError(cause)
      error.stack = fixture
      throw error
    })

    const spies = (['error', 'warn', 'log', 'info', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    )
    try {
      const res = await app.request(
        '/',
        { headers: { 'x-request-id': requestId } },
        { ENVIRONMENT: 'test' },
      )
      expect(res.status).toBe(scenario.status)
      expect(res.headers.get('x-request-id')).toBe(requestId)
      const body = await res.text()
      expect(body.includes(fixture)).toBe(false)
      expect(JSON.parse(body)).toEqual({
        error: { code: scenario.code, message: scenario.message },
        requestId,
      })

      const level = scenario.status >= 500 ? 'error' : 'warn'
      const calls = spies.flatMap((spy) => spy.mock.calls)
      expect(calls.map((args) => args.length)).toEqual([1])
      const [line] = calls[0] ?? []
      if (typeof line !== 'string') throw new Error('Expected a structured diagnostic line')
      expect(line.includes(fixture)).toBe(false)
      expect(JSON.parse(line)).toEqual({
        time: expect.any(String),
        level,
        msg: 'http_request_failed',
        service: 'example-api',
        requestId,
        code: scenario.code,
        status: scenario.status,
      })
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})
