import type { KitD1Database } from '@kit/db'
import * as tasksRepo from '@kit/tasks/repos'
import type { KitDb as Db } from '../../lib/db-type'

const board = 'main'
const catalog = [
  { label: 'Todo', position: 0, isDefault: true, isTerminal: false },
  { label: 'Doing', position: 1, isDefault: false, isTerminal: false },
  { label: 'Done', position: 2, isDefault: false, isTerminal: true },
] as const

export async function ensureDefaultBoard(db: Db, orgId: string): Promise<void> {
  const existing = await tasksRepo.listStages(db, orgId, board)
  if (
    existing.filter((stage) => stage.isDefault).length === 1 &&
    catalog.every((expected) => {
      const matches = existing.filter((stage) => stage.label === expected.label)
      return (
        matches.length === 1 &&
        matches[0]?.position === expected.position &&
        matches[0]?.isDefault === expected.isDefault &&
        matches[0]?.isTerminal === expected.isTerminal
      )
    })
  )
    return

  // D1 serializes each batch as a transaction. Survivor selection must happen
  // inside it, not against the potentially stale read above.
  const client = (db as Db & { $client: KitD1Database }).$client
  const now = Date.now()
  const statements = catalog.flatMap((stage) => [
    client
      .prepare(`INSERT INTO kit_task_stages
      (id, org_id, board_key, label, position, is_default, is_terminal, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS
        (SELECT 1 FROM kit_task_stages WHERE org_id = ? AND board_key = ? AND label = ?)`)
      .bind(
        crypto.randomUUID(),
        orgId,
        board,
        stage.label,
        stage.position,
        Number(stage.isDefault),
        Number(stage.isTerminal),
        now,
        now,
        orgId,
        board,
        stage.label,
      ),
    client
      .prepare(`UPDATE kit_tasks SET stage_id = (SELECT id FROM kit_task_stages
        WHERE org_id = ? AND board_key = ? AND label = ? ORDER BY id LIMIT 1)
      WHERE org_id = ? AND stage_id IN (SELECT id FROM kit_task_stages
        WHERE org_id = ? AND board_key = ? AND label = ?)
        AND stage_id <> (SELECT id FROM kit_task_stages
          WHERE org_id = ? AND board_key = ? AND label = ? ORDER BY id LIMIT 1)`)
      .bind(orgId, board, stage.label, orgId, orgId, board, stage.label, orgId, board, stage.label),
    client
      .prepare(`DELETE FROM kit_task_stages
      WHERE org_id = ? AND board_key = ? AND label = ? AND id <> (SELECT id FROM kit_task_stages
        WHERE org_id = ? AND board_key = ? AND label = ? ORDER BY id LIMIT 1)`)
      .bind(orgId, board, stage.label, orgId, board, stage.label),
    client
      .prepare(`UPDATE kit_task_stages SET position = ?, is_default = ?, is_terminal = ?
      WHERE org_id = ? AND board_key = ? AND label = ?`)
      .bind(
        stage.position,
        Number(stage.isDefault),
        Number(stage.isTerminal),
        orgId,
        board,
        stage.label,
      ),
  ])
  statements.push(
    client
      .prepare(`UPDATE kit_task_stages SET is_default = 0
    WHERE org_id = ? AND board_key = ? AND label NOT IN ('Todo', 'Doing', 'Done') AND is_default <> 0`)
      .bind(orgId, board),
  )
  if (!client.batch) throw new Error('D1 batch is required')
  await client.batch(statements)
}
