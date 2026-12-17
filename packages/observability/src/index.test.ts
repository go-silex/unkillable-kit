import { describe, expect, it } from 'vitest'
import { classifyError, exceptionFingerprint, isErrorType, isLocationId } from './index'

describe('classifyError', () => {
  it('maps built-in constructors and ignores names chosen by code', () => {
    class CustomError extends TypeError {}
    const renamed = Object.assign(new Error('fixture'), { name: 'customer-9f3a@example.test' })
    expect(classifyError(new TypeError('x'))).toBe('TypeError')
    expect(classifyError(new CustomError('x'))).toBe('TypeError')
    expect(classifyError(new RangeError('x'))).toBe('RangeError')
    expect(classifyError(new ReferenceError('x'))).toBe('ReferenceError')
    expect(classifyError(new SyntaxError('x'))).toBe('SyntaxError')
    expect(classifyError(new EvalError('x'))).toBe('EvalError')
    expect(classifyError(new URIError('x'))).toBe('URIError')
    expect(classifyError(new AggregateError([], 'x'))).toBe('AggregateError')
    expect(classifyError(new DOMException('x', 'AbortError'))).toBe('DOMException')
    expect(classifyError(renamed)).toBe('Error')
    expect(classifyError('a string reason')).toBe('NonError')
    expect(classifyError({ message: 'looks like an error' })).toBe('NonError')
    expect(classifyError(undefined)).toBe('NonError')
  })

  it('recognizes only taxonomy members', () => {
    expect(isErrorType('TypeError')).toBe(true)
    expect(isErrorType('typeerror')).toBe(false)
    expect(isErrorType(1)).toBe(false)
  })
})

describe('isLocationId', () => {
  it('accepts code identifiers and rejects paths, URLs and free text', () => {
    expect(isLocationId('web.route-error')).toBe(true)
    expect(isLocationId('api_jobs.ping')).toBe(true)
    for (const value of [
      '/api/tasks/123',
      'https://example.test/a',
      'Web.Route',
      'route error',
      'a..b',
      `a${'.b'.repeat(8)}`,
      'x'.repeat(65),
      '',
      42,
    ]) {
      expect(isLocationId(value), String(value)).toBe(false)
    }
  })
})

describe('exceptionFingerprint', () => {
  const base = {
    serviceName: 'example-api',
    runtime: 'server',
    errorType: 'TypeError',
    location: null,
  } as const

  it('is 32 lowercase hex characters and deterministic', async () => {
    const first = await exceptionFingerprint(base)
    expect(first).toMatch(/^[0-9a-f]{32}$/)
    expect(await exceptionFingerprint({ ...base })).toBe(first)
  })

  it('changes with each signature component', async () => {
    const first = await exceptionFingerprint(base)
    const variants = await Promise.all([
      exceptionFingerprint({ ...base, serviceName: 'example-web' }),
      exceptionFingerprint({ ...base, runtime: 'browser' }),
      exceptionFingerprint({ ...base, errorType: 'RangeError' }),
      exceptionFingerprint({ ...base, location: 'web.route-error' }),
    ])
    expect(new Set([first, ...variants]).size).toBe(5)
  })
})
