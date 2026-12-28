/**
 * One-time identity tickets for MCP authorize resume.
 * Hashed at rest (SHA-256). Not an MCP access token, not a BA cookie, not HMAC session.
 */
import { hashApiKey } from '@kit/auth'

const TICKET_TTL_MS = 120_000

type TicketIdentity = {
  userId: string
  email?: string
  credentialGeneration: number
}

type TicketRecord = TicketIdentity & { expiresAt: number }

const tickets = new Map<string, TicketRecord>()

function randomTicketPlaintext() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const body = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `mct_${body}`
}

export async function mintIdentityTicket(identity: TicketIdentity) {
  const plaintext = randomTicketPlaintext()
  const hash = await hashApiKey(plaintext)
  tickets.set(hash, { ...identity, expiresAt: Date.now() + TICKET_TTL_MS })
  return plaintext
}

export async function redeemIdentityTicket(plaintext: string): Promise<TicketIdentity | null> {
  const hash = await hashApiKey(plaintext)
  const row = tickets.get(hash)
  tickets.delete(hash)
  if (!row) return null
  if (row.expiresAt <= Date.now()) return null
  return row
}

/** Test isolation only. */
export function resetIdentityTickets() {
  tickets.clear()
}
