import { createForgeDirectoryClient, ForgeConflictError } from '@kit/forge'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'

// Composition proof: an App drives @kit/forge through an injected fetch, as it would through a
// service binding, against a synthetic stand-in for the Forge directory router.
const bearer = 'example-'.repeat(5)

function syntheticForge() {
  const members = new Map<string, { name: string; affiliation: 'internal' | 'external' }>()
  const groups = new Map<string, string[]>()
  const app = new Hono().basePath('/api/directory/example')
  app.use(async (c, next) => {
    if (c.req.header('Authorization') !== `Bearer ${bearer}`)
      return c.json({ error: { code: 'unauthorized', message: 'Missing token' } }, 401)
    await next()
  })
  app.get('/members', (c) => {
    const rows = [...members].map(([subject, m], index) => ({
      memberId: `m_${index}`,
      subject,
      name: m.name,
      email: null,
      affiliation: m.affiliation,
      status: 'active',
      role: 'member',
    }))
    const page = c.req.query('cursor') === 'next' ? rows.slice(1) : rows.slice(0, 1)
    return c.json({ members: page, nextCursor: c.req.query('cursor') ? null : 'next' })
  })
  app.put('/members/:subject', async (c) => {
    const subject = c.req.param('subject')
    const { name, affiliation, status } = await c.req.json<{
      name: string
      affiliation: 'internal' | 'external'
      status: string
    }>()
    const created = !members.has(subject)
    // The stand-in treats every member as the last active administrator.
    if (status === 'removed')
      return c.json({ error: { code: 'last_admin_protected', message: 'Refused' } }, 409)
    members.set(subject, { name, affiliation })
    const result = {
      memberId: subject,
      subject,
      name,
      affiliation,
      status: 'active',
      role: 'member',
    }
    return c.json({ ...result, created }, created ? 201 : 200)
  })
  app.put('/groups/:type/:id/members', async (c) => {
    const { subjects } = await c.req.json<{ subjects: string[] }>()
    const key = `${c.req.param('type')}/${c.req.param('id')}`
    const removed = (groups.get(key) ?? []).filter((s) => !subjects.includes(s)).length
    groups.set(key, subjects)
    return c.json({
      groupId: key,
      slug: 'team-a',
      added: subjects.length,
      removed,
      total: subjects.length,
    })
  })
  return app
}

describe('@kit/forge composed by an App', () => {
  it('provisions members, walks the inventory and replaces a group set', async () => {
    const forge = syntheticForge()
    const client = createForgeDirectoryClient({
      manageOrigin: 'https://manage.example.test',
      providerId: 'example',
      token: bearer,
      fetch: async (input, init) => forge.request(input, init),
      retryDelaysMs: [],
    })

    await expect(
      client.upsertMember('user/1', { name: 'Ada', affiliation: 'internal', status: 'active' }),
    ).resolves.toMatchObject({ subject: 'user/1', created: true })
    await client.upsertMember('user 2', { name: 'Lin', affiliation: 'internal', status: 'active' })

    const subjects: string[] = []
    for await (const member of client.listAllMembers()) subjects.push(member.subject)
    expect(subjects).toEqual(['user/1', 'user 2'])

    await expect(client.replaceGroupMembers('team', 'a', subjects)).resolves.toMatchObject({
      total: 2,
    })
    const refused = client.upsertMember('user/1', {
      name: 'Ada',
      affiliation: 'internal',
      status: 'removed',
    })
    await expect(refused).rejects.toBeInstanceOf(ForgeConflictError)
    await expect(refused).rejects.toMatchObject({ code: 'last_admin_protected' })
  })
})
