import { setOrganizationRepresentationApp } from '@kit/auth/repos/organization-representation'
import { expect } from 'vitest'
import { EXAMPLE_APP_ID } from '../middleware/authorization'
import { TENANCY_PASSWORD } from '../seed/tenancy-data'
import { mintApiKey } from '../services/auth'
import { bearerHeaders, loginCookie, sessionHeaders } from './api-fixture'
import { createRouteFixture } from './d1-route-fixture'

const TEAM_ID = 'org_team'
const team = `/api/orgs/${TEAM_ID}`
const inviteeEmail = 'solo@kit.local'

export async function measureOrganizations(record: Set<string>) {
  const { app, env, db, probe } = await createRouteFixture(record)
  const owner = sessionHeaders(
    await loginCookie(app, env, 'team-owner@kit.local', TENANCY_PASSWORD),
  )
  const invitee = sessionHeaders(await loginCookie(app, env, inviteeEmail, TENANCY_PASSWORD))
  const { key } = await mintApiKey(db, 'user_team_owner', {
    organizationId: TEAM_ID,
    scopes: ['read', 'admin'],
  })
  const apiKey = { headers: bearerHeaders(key, TEAM_ID), variant: 'api-key' }

  await probe('GET /api/orgs', 3, { headers: owner })
  await probe('GET /api/orgs', 3, apiKey)
  // Session, slug lookup, two rate-limit operations, one atomic bootstrap batch.
  await probe('POST /api/orgs', 5, {
    headers: owner,
    body: { name: 'Budget Organization', slug: 'budget-organization' },
    status: 201,
    exact: true,
  })
  // Organization detail: one Kit batch, then one Product read.
  await probe('GET /api/orgs/:orgId', 2, { path: team, headers: owner, exact: true })
  await probe('GET /api/orgs/:orgId', 2, {
    path: team,
    headers: bearerHeaders(key),
    variant: 'api-key',
    exact: true,
  })
  await probe('GET /api/orgs/:orgId/members', 2, { path: `${team}/members`, headers: owner })
  await probe('GET /api/orgs/:orgId/members', 2, { ...apiKey, path: `${team}/members` })

  // Provision a new recipient on the measured create path; acceptance uses an existing login.
  const createInvite = await probe('POST /api/orgs/:orgId/invitations', 18, {
    path: `${team}/invitations`,
    headers: owner,
    body: { email: 'budget-invitee@kit.local', role: 'member' },
    status: 201,
  })
  const { invitation } = (await createInvite.json()) as { invitation: { id: string } }
  const listInvites = await probe('GET /api/orgs/:orgId/invitations', 2, {
    path: `${team}/invitations?status=pending`,
    headers: owner,
  })
  expect(await listInvites.json()).toMatchObject({
    invitations: [{ id: invitation.id, status: 'pending' }],
  })
  const listKeyInvites = await probe('GET /api/orgs/:orgId/invitations', 2, {
    ...apiKey,
    path: `${team}/invitations?status=pending`,
  })
  expect(await listKeyInvites.json()).toMatchObject({
    invitations: [{ id: invitation.id, status: 'pending' }],
  })
  await probe('DELETE /api/orgs/:orgId/invitations/:invitationId', 3, {
    path: `${team}/invitations/${invitation.id}`,
    headers: owner,
  })

  const inviteExistingUser = await app.request(
    `${team}/invitations`,
    {
      method: 'POST',
      headers: owner,
      body: JSON.stringify({ email: inviteeEmail, role: 'member' }),
    },
    env,
  )
  expect(inviteExistingUser.status).toBe(201)
  const { invitation: pending } = (await inviteExistingUser.json()) as {
    invitation: { id: string }
  }
  const accept = await probe('POST /api/invitations/:invitationId/accept', 11, {
    path: `/api/invitations/${pending.id}/accept`,
    headers: invitee,
  })
  expect(await accept.json()).toMatchObject({
    membership: { organizationId: TEAM_ID, role: 'member' },
  })

  await probe('GET /api/orgs/:orgId/roles', 6, { path: `${team}/roles`, headers: owner })
  await probe('GET /api/orgs/:orgId/roles', 6, { ...apiKey, path: `${team}/roles` })
  const createRole = await probe('POST /api/orgs/:orgId/roles', 13, {
    path: `${team}/roles`,
    headers: owner,
    body: { key: 'analyst', name: 'Analyst', grants: [{ moduleId: 'demo', access: 'read' }] },
    status: 201,
  })
  const { role } = (await createRole.json()) as { role: { id: string } }
  const patchGrant = await probe('PATCH /api/orgs/:orgId/roles/:roleId/grants/:moduleId', 13, {
    path: `${team}/roles/${role.id}/grants/demo`,
    headers: owner,
    body: { access: 'write' },
  })
  expect(await patchGrant.json()).toMatchObject({
    role: { id: role.id, grants: expect.arrayContaining([{ moduleId: 'demo', access: 'write' }]) },
  })
  await probe('DELETE /api/orgs/:orgId/roles/:roleId', 6, {
    path: `${team}/roles/${role.id}`,
    headers: owner,
  })

  await probe('GET /api/orgs/:orgId/modules', 3, { path: `${team}/modules`, headers: owner })
  await probe('GET /api/orgs/:orgId/modules', 3, { ...apiKey, path: `${team}/modules` })
  await probe('PATCH /api/orgs/:orgId/modules/:moduleId', 8, {
    path: `${team}/modules/demo`,
    headers: owner,
    body: { enabled: false },
  })
  const enableDemo = await probe('PATCH /api/orgs/:orgId/modules/:moduleId', 8, {
    ...apiKey,
    path: `${team}/modules/demo`,
    body: { enabled: true },
  })
  expect(await enableDemo.json()).toMatchObject({ modules: { demo: { effective: true } } })

  // The persisted App configuration is absent in the default Example fixture.
  await probe('POST /api/organization-representation/confirm', 1, {
    headers: owner,
    body: { organizationId: TEAM_ID, subjectUserId: 'user_solo', mode: 'read' },
    status: 403,
    exact: true,
  })
  await probe('POST /api/organization-representation/start', 1, {
    headers: owner,
    body: {
      organizationId: TEAM_ID,
      subjectUserId: 'user_solo',
      mode: 'read',
      confirmationId: 'absent',
    },
    status: 403,
    exact: true,
  })

  const eligibilityRoute = 'GET /api/organization-representation/eligibility'
  const eligibilityPath = `/api/organization-representation/eligibility?organizationId=${TEAM_ID}`
  await probe(eligibilityRoute, 1, {
    path: eligibilityPath,
    headers: owner,
    status: 403,
    exact: true,
  })

  await setOrganizationRepresentationApp(db, EXAMPLE_APP_ID, { enabled: true })
  // Both screens add only their scoped SELECT after the personal session snapshot.
  const eligibility = await probe(eligibilityRoute, 2, {
    path: eligibilityPath,
    headers: owner,
    exact: true,
  })
  expect(await eligibility.json()).toMatchObject({
    subjects: expect.arrayContaining([{ id: 'user_solo', name: 'Solo Client' }]),
  })

  const tuple = { organizationId: TEAM_ID, subjectUserId: 'user_solo', mode: 'read' }
  const confirmed = await probe('POST /api/organization-representation/confirm', 2, {
    headers: owner,
    body: tuple,
    exact: true,
  })
  const { confirmationId } = (await confirmed.json()) as { confirmationId: string }
  await probe('POST /api/organization-representation/start', 2, {
    headers: owner,
    body: { ...tuple, confirmationId },
    exact: true,
  })
  const journal = await probe('GET /api/me/representation-journal', 2, {
    headers: invitee,
    exact: true,
  })
  expect(await journal.json()).toMatchObject({
    items: [{ actorName: 'Team Owner', startedAt: expect.any(Number) }],
    nextCursor: null,
  })

  await probe('GET /api/platform/modules', 2)
  await probe('PATCH /api/platform/modules/:moduleId', 5, {
    path: '/api/platform/modules/demo',
    body: { available: false },
  })
  await probe('GET /api/modules', 2)
  await probe('PATCH /api/modules/:id', 5, { path: '/api/modules/demo', body: { enabled: true } })
}
