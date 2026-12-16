import type * as z from 'zod'
import { ForgeTransportError, failure } from './errors'
import {
  checkDelays,
  groupSegments,
  isDotSegment,
  parseOrigin,
  subjectSegment,
  tokenPattern,
  validKeyString,
} from './keys'
import {
  groupPageSchema,
  memberPageSchema,
  replaceGroupMembersResultSchema,
  replaceMemberGroupsResultSchema,
  subjectPageSchema,
  upsertGroupResultSchema,
  upsertMemberResultSchema,
} from './schemas'
import type {
  ForgeDirectoryClient,
  ForgeDirectoryClientOptions,
  ForgeFetch,
  ForgeListGroupsOptions,
  ForgeListMembersOptions,
  ForgePageOptions,
} from './types'

// The base lib is ES2022: no `Promise.withResolvers`.
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
/**
 * Typed client for one directory source of the Forge Directory Sync API
 * (`/api/directory/:provider` on the manage origin). Server-side only: it holds the
 * source's bearer token.
 */
export function createForgeDirectoryClient(
  options: ForgeDirectoryClientOptions,
): ForgeDirectoryClient {
  const origin = parseOrigin(options.manageOrigin)
  const { providerId, token } = options
  if (!validKeyString(providerId, 64) || providerId.length > 64 || isDotSegment(providerId))
    throw new TypeError('providerId must be a provider ID of 1 to 64 characters')
  if (typeof token !== 'string' || token.length < 32 || !tokenPattern.test(token))
    throw new TypeError('token must be a bearer token of at least 32 characters')
  const fetchImpl: ForgeFetch = options.fetch ?? ((input, init) => fetch(input, init))
  const delays = checkDelays(options.retryDelaysMs ?? [200, 1000])
  const sleep = options.sleep ?? wait
  const maxPages = options.maxPages ?? 1000
  if (!Number.isSafeInteger(maxPages) || maxPages < 1)
    throw new TypeError('maxPages must be a positive integer')

  const base = `${origin}/api/directory/${encodeURIComponent(providerId)}`
  const authorization = `Bearer ${token}`

  /**
   * One request: `null` when no response arrived, else its status and body text, `null` when
   * the body could not be read. Rejections are dropped on purpose: a transport diagnostic may
   * echo the Authorization header.
   */
  async function exchange(init: RequestInit, url: string) {
    let response: Response
    try {
      response = await fetchImpl(url, init)
    } catch {
      return null
    }
    const { status } = response
    try {
      return { status, text: await response.text() }
    } catch {
      return { status, text: null }
    }
  }

  /** Every operation is a `GET` or a set-state `PUT`, so each is idempotent and retryable. */
  async function send(method: 'GET' | 'PUT', path: string, body: unknown) {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: authorization,
    }
    if (method === 'PUT') headers['Content-Type'] = 'application/json'
    // Forge never redirects this API: never follow a redirect with the bearer token.
    const init: RequestInit = { method, headers, redirect: 'manual' }
    if (method === 'PUT') init.body = JSON.stringify(body)
    for (let attempt = 0; ; attempt++) {
      const outcome = await exchange(init, `${base}${path}`)
      // Retry no response, a 5xx, or a 2xx whose body broke; never a received 3xx or 4xx.
      const transient =
        outcome === null ||
        (outcome.status >= 500 && outcome.status <= 599) ||
        (outcome.text === null && outcome.status >= 200 && outcome.status <= 299)
      if (!transient || attempt >= delays.length) return outcome
      await sleep(delays[attempt])
    }
  }

  async function call<T>(
    operation: string,
    method: 'GET' | 'PUT',
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
  ): Promise<T> {
    const response = await send(method, path, body)
    if (response === null) throw new ForgeTransportError(operation, null, 'network_error', null)
    const { status, text } = response
    if (text === null && status >= 200 && status <= 299)
      throw new ForgeTransportError(operation, status, 'network_error', null)
    let json: unknown
    try {
      json = JSON.parse(text ?? '')
    } catch {
      // `undefined` matches no schema: reported below as an invalid or unexpected response.
    }
    if (status < 200 || status > 299) throw failure(operation, status, json)
    const parsed = schema.safeParse(json)
    if (parsed.success) return parsed.data
    throw new ForgeTransportError(operation, status, 'invalid_response', null)
  }

  function query(values: Record<string, string | number | undefined>): string {
    const params = new URLSearchParams()
    for (const [name, value] of Object.entries(values))
      if (value !== undefined) params.set(name, String(value))
    const text = params.toString()
    return text ? `?${text}` : ''
  }

  async function* walk<P extends { nextCursor: string | null }, I>(
    operation: string,
    page: (cursor: string | undefined) => Promise<P>,
    items: (page: P) => I[],
  ): AsyncGenerator<I> {
    const seen = new Set<string>()
    let cursor: string | undefined
    for (let read = 0; ; read++) {
      if (read >= maxPages) throw new ForgeTransportError(operation, null, 'pagination_limit', null)
      const result = await page(cursor)
      yield* items(result)
      if (result.nextCursor === null) return
      if (seen.has(result.nextCursor))
        throw new ForgeTransportError(operation, null, 'cursor_loop', null)
      seen.add(result.nextCursor)
      cursor = result.nextCursor
    }
  }

  const listMembersOp = 'GET /members'
  const listGroupsOp = 'GET /groups'
  const listGroupMembersOp = 'GET /groups/:externalType/:externalId/members'

  function listMembers(options: ForgeListMembersOptions = {}) {
    const { status, cursor, limit } = options
    return call(
      listMembersOp,
      'GET',
      `/members${query({ status, cursor, limit })}`,
      memberPageSchema,
    )
  }

  function listGroups(options: ForgeListGroupsOptions = {}) {
    const { status, externalType, cursor, limit } = options
    return call(
      listGroupsOp,
      'GET',
      `/groups${query({ status, externalType, cursor, limit })}`,
      groupPageSchema,
    )
  }

  function listGroupMembers(
    externalType: string,
    externalId: string,
    options: ForgePageOptions = {},
  ) {
    const segments = groupSegments(listGroupMembersOp, externalType, externalId)
    const { cursor, limit } = options
    return call(
      listGroupMembersOp,
      'GET',
      `/groups/${segments}/members${query({ cursor, limit })}`,
      subjectPageSchema,
    )
  }

  return {
    listMembers,
    listAllMembers: (options = {}) =>
      walk(
        listMembersOp,
        (cursor) => listMembers({ ...options, cursor }),
        (page) => page.members,
      ),
    upsertMember(subject, input) {
      const operation = 'PUT /members/:subject'
      const path = `/members/${subjectSegment(operation, subject)}`
      const { name, email, affiliation, status } = input
      const body =
        email === undefined ? { name, affiliation, status } : { name, email, affiliation, status }
      return call(operation, 'PUT', path, upsertMemberResultSchema, body)
    },
    listGroups,
    listAllGroups: (options = {}) =>
      walk(
        listGroupsOp,
        (cursor) => listGroups({ ...options, cursor }),
        (page) => page.groups,
      ),
    listGroupMembers,
    listAllGroupMembers: (externalType, externalId, options = {}) => {
      groupSegments(listGroupMembersOp, externalType, externalId)
      return walk(
        listGroupMembersOp,
        (cursor) => listGroupMembers(externalType, externalId, { ...options, cursor }),
        (page) => page.subjects,
      )
    },
    upsertGroup(externalType, externalId, input) {
      const operation = 'PUT /groups/:externalType/:externalId'
      const path = `/groups/${groupSegments(operation, externalType, externalId)}`
      const { name, kind, affiliation, slugHint, status } = input
      const body: Record<string, unknown> = { name, affiliation, status }
      if (kind !== undefined) body.kind = kind
      if (slugHint !== undefined) body.slugHint = slugHint
      return call(operation, 'PUT', path, upsertGroupResultSchema, body)
    },
    replaceGroupMembers(externalType, externalId, subjects) {
      const operation = 'PUT /groups/:externalType/:externalId/members'
      const path = `/groups/${groupSegments(operation, externalType, externalId)}/members`
      return call(operation, 'PUT', path, replaceGroupMembersResultSchema, {
        subjects: [...subjects],
      })
    },
    replaceMemberGroups(subject, groups) {
      const operation = 'PUT /members/:subject/groups'
      const path = `/members/${subjectSegment(operation, subject)}/groups`
      const body = {
        groups: groups.map(({ externalType, externalId }) => ({ externalType, externalId })),
      }
      return call(operation, 'PUT', path, replaceMemberGroupsResultSchema, body)
    },
  }
}
