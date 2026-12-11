import { expect, it, onTestFinished, vi } from 'vitest'
import { DEMO_EMAIL } from '../services/auth'
import { createSeededDemoApi, sessionHeaders } from './api-fixture'
import { businessSessionCookie } from './business-session.test-support'

it('deletes the note and emits allowlisted diagnostics when attachment cleanup fails', async () => {
  const { app, env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
  const headers = sessionHeaders(await businessSessionCookie(env, DEMO_EMAIL))
  const create = await app.request(
    '/api/notes',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Moon garden', attachmentText: 'Water the moonflowers' }),
    },
    env,
  )
  expect(create.status).toBe(201)
  const { note } = (await create.json()) as { note: { id: string } }
  const path = `/api/notes/${note.id}`

  const deleteAttachment = vi
    .spyOn(env.BUCKET, 'delete')
    .mockRejectedValueOnce(new Error('Moon garden attachment cleanup unavailable'))
  const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(() => {
    deleteAttachment.mockRestore()
    diagnostic.mockRestore()
  })

  const response = await app.request(path, { method: 'DELETE', headers }, env)
  expect(response.status).toBe(200)
  expect(await response.json()).toStrictEqual({
    ok: true,
    requestId: expect.stringMatching(/^req_/),
  })
  expect(diagnostic.mock.calls.map(([record]) => JSON.parse(record))).toStrictEqual([
    { level: 'warn', msg: 'r2_delete_after_note_failed', noteId: note.id },
  ])

  const missing = await app.request(path, { headers }, env)
  expect(missing.status).toBe(404)
  expect(await missing.json()).toMatchObject({ error: { code: 'NOT_FOUND' } })
})
