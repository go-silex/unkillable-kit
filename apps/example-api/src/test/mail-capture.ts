import { baVerification } from '@kit/auth/schema'
import { expect, onTestFinished, vi } from 'vitest'
import type { KitDb } from '../lib/db-type'
import * as emailPort from '../lib/email-port'

export function captureMail() {
  const messages: Array<{ to: string; subject: string; text: string }> = []
  const resolve = emailPort.resolveEmailPort
  const spy = vi.spyOn(emailPort, 'resolveEmailPort').mockImplementation((bindings) => {
    const port = resolve(bindings)
    return {
      send: async (message) => {
        messages.push({ to: message.to, subject: message.subject, text: message.text })
        return port.send(message)
      },
    }
  })
  onTestFinished(() => spy.mockRestore())
  return {
    get count() {
      return messages.length
    },
    message(to: string) {
      const message = [...messages].reverse().find((item) => item.to === to)
      expect(message, `mail delivered to ${to}`).toBeDefined()
      return message!
    },
    link(to: string, label: 'Reset link' | 'Sign-in link' | 'Set your password'): URL {
      const prefixes = {
        'Reset link': ['Reset link: ', 'Lien de réinitialisation : '],
        'Sign-in link': ['Sign-in link: ', 'Lien de connexion : '],
        'Set your password': ['Set your password: ', 'Créer votre mot de passe : '],
      }[label]
      const message = [...messages]
        .reverse()
        .find(
          (item) =>
            item.to === to &&
            item.text
              .split('\n')
              .some((line) => prefixes.some((prefix) => line.startsWith(prefix))),
        )
      const line = message?.text
        .split('\n')
        .find((item) => prefixes.some((prefix) => item.startsWith(prefix)))
      expect(Boolean(line), `${label} delivered`).toBe(true)
      const prefix = prefixes.find((item) => line!.startsWith(item))!
      return new URL(line!.slice(prefix.length))
    },
  }
}

export async function expectTokenAbsentFromVerification(db: KitDb, token: string) {
  const rows = await db.select().from(baVerification)
  expect(rows.length).toBeGreaterThan(0)
  expect(
    rows.every((row) => !JSON.stringify(row).includes(token)),
    'verification rows contain no raw token',
  ).toBe(true)
}

export function resetTokenFromLink(link: URL): string {
  const token = link.searchParams.get('token')
  expect(Boolean(token), 'reset token delivered').toBe(true)
  return token!
}
