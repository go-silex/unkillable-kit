/**
 * SSoT for kit demo fixtures (local seed + ensureDemoUsers + docs).
 * No product/share domain — examples only.
 */
import type { DemoItemRow } from '../repos/items'

type KitRole = 'admin' | 'user'

export type SeedUser = {
  id: string
  email: string
  /** Plaintext for local/demo only — never store as-is. */
  password: string
  role: KitRole
}

export type SeedNote = {
  id: string
  subject: string
  title: string
  body: string
}

export const SEED_USERS: readonly SeedUser[] = [
  {
    id: 'user_demo',
    email: 'demo@kit.local',
    password: 'demo-password-change-me',
    role: 'admin',
  },
  {
    id: 'user_b',
    email: 'demo-b@kit.local',
    password: 'demo-password-b-change-me',
    role: 'user',
  },
] as const

export const SEED_NOTES: readonly SeedNote[] = [
  {
    id: 'note_seed_staff',
    subject: 'user_staff',
    title: 'Team meeting',
    body: 'Share progress, discuss upcoming priorities and celebrate the team’s wins.',
  },
  {
    id: 'note_seed_welcome',
    subject: 'user_demo',
    title: 'Welcome to the kit',
    body: 'Keep your ideas, meeting notes and next steps together here.',
  },
  {
    id: 'note_seed_admin',
    subject: 'user_demo',
    title: 'Planning ahead',
    body: 'Review priorities with the team and agree on the next milestone.',
  },
  {
    id: 'note_seed_user_b',
    subject: 'user_b',
    title: 'User B note',
    body: 'A personal space for ideas and reminders.',
  },
] as const

export type SeedItem = Pick<DemoItemRow, 'id' | 'subject' | 'code' | 'label' | 'description'>

export const SEED_ITEMS: readonly SeedItem[] = [
  {
    id: 'item_seed_catalog_a',
    subject: 'user_demo',
    code: 'demo-sku',
    label: 'Demo catalog item',
    description: 'An example item in your catalog.',
  },
  {
    id: 'item_seed_catalog_b',
    subject: 'user_demo',
    code: 'demo-sku-2',
    label: 'Second catalog row',
    description: 'Another item in your catalog.',
  },
  {
    id: 'item_seed_user_b',
    subject: 'user_b',
    code: 'user-b-sku',
    label: 'User B item',
    description: 'An item in your personal catalog.',
  },
] as const

export const DEMO_EMAIL = SEED_USERS[0]!.email
export const DEMO_PASSWORD = SEED_USERS[0]!.password
export const DEMO_EMAIL_B = SEED_USERS[1]!.email
