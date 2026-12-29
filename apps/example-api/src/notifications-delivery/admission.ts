import { type DeliveryRef, deliveryRefSchema } from '@kit/notifications'
import {
  type DeliveryAdmissionObservation,
  listDeliveryAdmissionCandidates,
  loadPendingAdmissionStates,
  type RecordDeliveryAdmissionObservationInput,
  recordDeliveryAdmissionObservation,
  recordDeliveryAdmissionObservations,
} from '@kit/notifications/repos'
import type { Env } from '../env'
import type { KitDb } from '../lib/db-type'
import { deliveryWorkflowId } from '../services/notifications/delivery-identity'
import type { NotificationRuntimePorts } from '../services/notifications/service'
import { createAdmissionHelpers, type Observation } from './admission-helpers'

const present: Record<string, true> = {
  queued: true,
  running: true,
  waiting: true,
  paused: true,
  waitingForPause: true,
  rollingBack: true,
  complete: true,
  errored: true,
  terminated: true,
}

// Bound the number of simultaneous native creates as well as the size of each D1 batch.
const handoffSize = 10
type PendingState = {
  channel: string
  workflowId: string
  admissionStatus: string
  admissionDeadlineAt: number
}

function supported(ref: DeliveryRef, channel: string) {
  return channel === 'slack' || (ref.kind === 'user' && channel === 'email')
}

async function persistProofs(
  db: KitDb,
  proofs: RecordDeliveryAdmissionObservationInput[],
  interrupted: DeliveryRef[],
) {
  if (!proofs.length) return
  try {
    await recordDeliveryAdmissionObservations(db, proofs)
  } catch {
    // A single rejected receipt rolls back the batch. Isolate the writes, never repeat create().
    if (proofs.length === 1) {
      interrupted.push(proofs[0]!.ref)
      return
    }
    for (const proof of proofs) {
      try {
        await recordDeliveryAdmissionObservation(db, proof)
      } catch {
        interrupted.push(proof.ref)
      }
    }
  }
}

function incident(ref: DeliveryRef, code: string): void {
  console.error(
    JSON.stringify({ level: 'error', msg: code, orgId: ref.orgId, kind: ref.kind, id: ref.id }),
  )
}

export function createNotificationDeliveryRuntime(
  db: KitDb,
  env: Pick<Env, 'NOTIFICATION_DELIVERY'>,
  now: () => number = Date.now,
): NotificationRuntimePorts & {
  reconcileDeliveryAdmissions(input: { orgId: string; now: number; limit: number }): Promise<void>
} {
  async function observe(workflowId: string): Promise<Observation | null> {
    try {
      const instance = await env.NOTIFICATION_DELIVERY.get(workflowId)
      const status = await instance.status()
      return Object.hasOwn(present, status.status) ? status : null
    } catch {
      return null
    }
  }

  async function mark(
    ref: DeliveryRef,
    workflowId: string,
    kind: DeliveryAdmissionObservation['kind'],
  ) {
    return recordDeliveryAdmissionObservation(db, {
      ref,
      workflowId,
      observedAt: now(),
      observation: kind === 'admitted' ? { kind, proof: 'instance_present' } : { kind },
    })
  }

  const { project, createIfEligible } = createAdmissionHelpers(
    db,
    env,
    now,
    mark,
    observe,
    incident,
  )

  async function readAndVisit(
    refs: DeliveryRef[],
    interrupted: DeliveryRef[],
    visit: (refs: DeliveryRef[], pending: ReadonlyMap<string, PendingState>) => Promise<void>,
  ) {
    const read = (group: DeliveryRef[]) => {
      const { orgId, kind } = group[0]!
      return loadPendingAdmissionStates(db, { orgId, kind, ids: group.map((ref) => ref.id) })
    }
    let pending: ReadonlyMap<string, PendingState>
    try {
      pending = await read(refs)
    } catch {
      if (refs.length === 1) {
        interrupted.push(refs[0]!)
        return
      }
      for (const ref of refs) {
        let single: ReadonlyMap<string, PendingState>
        try {
          single = await read([ref])
        } catch {
          interrupted.push(ref)
          continue
        }
        await visit([ref], single)
      }
      return
    }
    await visit(refs, pending)
  }

  async function expirePending(ref: DeliveryRef, row: PendingState) {
    if (row.admissionStatus !== 'admitted') await mark(ref, row.workflowId, 'expired')
    return false
  }

  async function observeOne(ref: DeliveryRef, row: PendingState, identity: string) {
    const { workflowId, admissionDeadlineAt } = row
    if (workflowId !== identity) {
      incident(ref, 'delivery_identity_mismatch')
      return false
    }
    if (row.admissionStatus === 'expired') return false
    if (!supported(ref, row.channel)) {
      await mark(ref, workflowId, now() >= admissionDeadlineAt ? 'expired' : 'unknown')
      incident(ref, 'delivery_channel_not_enabled')
      return false
    }
    if (now() >= admissionDeadlineAt) return expirePending(ref, row)
    const status = await observe(workflowId)
    if (status) await project(ref, workflowId, status)
    return !status
  }

  async function admitPage(refs: DeliveryRef[], interrupted: DeliveryRef[]) {
    const identities = new Map<string, string>()
    await Promise.all(
      refs.map(async (ref) => {
        try {
          identities.set(ref.id, await deliveryWorkflowId(ref))
        } catch {
          interrupted.push(ref)
        }
      }),
    )
    const eligible = refs.filter((ref) => identities.has(ref.id))
    if (!eligible.length) return

    const candidates: DeliveryRef[] = []
    await readAndVisit(eligible, interrupted, async (group, pending) => {
      await Promise.all(
        group.map(async (ref) => {
          const row = pending.get(ref.id)
          if (!row) return
          try {
            if (await observeOne(ref, row, identities.get(ref.id)!)) candidates.push(ref)
          } catch {
            interrupted.push(ref)
          }
        }),
      )
    })
    if (!candidates.length) return

    // A slow lookup may have raced a resolution or another observer. Re-read all candidates
    // together, then check the server clock immediately before each native create.
    const proofs: RecordDeliveryAdmissionObservationInput[] = []
    async function createOne(ref: DeliveryRef, row: PendingState) {
      if (row.admissionStatus === 'expired') return
      if (row.workflowId !== identities.get(ref.id) || !supported(ref, row.channel)) {
        interrupted.push(ref)
        return
      }
      try {
        const proof = await createIfEligible(ref, row.workflowId, row)
        if (proof) proofs.push(proof)
      } catch {
        interrupted.push(ref)
      }
    }
    await readAndVisit(candidates, interrupted, async (group, current) => {
      await Promise.all(
        group.map((ref) => {
          const row = current.get(ref.id)
          return row ? createOne(ref, row) : undefined
        }),
      )
    })
    await persistProofs(db, proofs, interrupted)
  }

  async function admitDeliveries(refs: readonly DeliveryRef[]) {
    const interrupted: DeliveryRef[] = []
    const page: DeliveryRef[] = []
    for (const input of refs) {
      const parsed = deliveryRefSchema.safeParse(input)
      if (!parsed.success) {
        interrupted.push(input)
        continue
      }
      const { orgId, kind } = parsed.data
      const first = page[0]
      if (first && (page.length === handoffSize || orgId !== first.orgId || kind !== first.kind)) {
        await admitPage(page, interrupted)
        page.length = 0
      }
      page.push(parsed.data)
    }
    if (page.length) await admitPage(page, interrupted)
    return interrupted
  }

  return {
    admitDeliveries,
    reportFailure({ ref, code }) {
      incident(ref, code)
    },
    async reconcileDeliveryAdmissions(input) {
      const page = await listDeliveryAdmissionCandidates(
        db,
        { orgId: input.orgId },
        { now: input.now, limit: input.limit },
      )
      for (const candidate of page.items) {
        const interrupted = await admitDeliveries([candidate.ref])
        if (interrupted.length) incident(candidate.ref, 'delivery_admission_interrupted')
      }
    },
  }
}
