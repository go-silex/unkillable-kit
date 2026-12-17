import type { Incident, IncidentTransition } from '../incident-types'
import type { ReleaseComparison, ReleaseMeasurement } from '../regression-types'
import type { ApplicationTarget } from './config'

/**
 * Every message is built from trusted configuration labels, validated tokens (Organization,
 * service, environment, fingerprint, error type, runtime, release), counts and UTC times. No
 * telemetry text (message, stack, URL, path, user data) is ever read, so none can appear.
 * Exporter-supplied tokens (error types, fingerprints, releases) are shown as inline code: their
 * patterns exclude backticks, so Slack applies no formatting to them.
 */
const MAX_TRANSITION_LINES = 10
/** Below the 4,000-character receipt limit; a digest stops adding transitions before it. */
export const MAX_TEXT_LENGTH = 3_500
/** Releases listed per exception incident; the rest are counted. */
const MAX_RELEASES_SHOWN = 3

const KIND = {
  opened: '🔴 Ouvert',
  reopened: '🔁 Rouvert',
  recovered: '✅ Rétabli',
  continued: 'En cours',
} as const
const MEASUREMENT: Record<ReleaseMeasurement, string> = {
  http5xxRate: 'taux de réponses HTTP 5xx',
  failureRate: "taux d'échecs d'exécution",
  meanWallMs: "durée d'exécution moyenne",
}

function scopeLine(target: ApplicationTarget): string {
  return `org ${target.orgId} · service ${target.service} · env ${target.environment}`
}

function signal(transition: IncidentTransition, incident: Incident | undefined): string {
  if (transition.signal === 'http5xx') return 'réponses HTTP 5xx'
  if (transition.signal === 'failures') return "échecs d'exécution"
  const types = incident?.exceptions?.errorTypes.map(code).join(', ') || 'exception'
  return `${types} (empreinte ${code(transition.fingerprint ?? '')})`
}

function code(token: string): string {
  return `\`${token}\``
}

function counts(transition: IncidentTransition): string {
  const { count, invocations } = transition.evidence
  const measured = count === null ? 'non mesuré' : String(count)
  return invocations === null ? measured : `${measured} sur ${invocations} invocations`
}

function exceptionDetail(incident: Incident | undefined): string | undefined {
  const evidence = incident?.exceptions
  if (!evidence) return undefined
  const shown = evidence.releases.slice(0, MAX_RELEASES_SHOWN)
  const releases = shown.map((item) => `${code(item.release)} (${item.count})`).join(', ')
  const hidden = evidence.releases.length - shown.length
  const more = hidden > 0 ? ` et ${hidden} autres` : ''
  return `  ${evidence.count} occurrences ${evidence.runtimes.join('/')} du ${evidence.firstObservedAt} au ${evidence.lastObservedAt} · versions ${releases}${more}${evidence.truncated ? ' …' : ''}`
}

/** One message per scope and evaluation with its notifying transitions, oldest first. */
export function renderIncidents(
  target: ApplicationTarget,
  transitions: readonly IncidentTransition[],
  incidents: ReadonlyMap<string, Incident>,
): string {
  let text = `*Incidents applicatifs — ${target.application} ${target.environmentLabel}*\n${scopeLine(target)}`
  let shown = 0
  for (const transition of transitions.slice(0, MAX_TRANSITION_LINES)) {
    const incident = incidents.get(transition.incidentId)
    const episode = transition.episode > 1 ? ` (épisode ${transition.episode})` : ''
    const detail = transition.kind === 'recovered' ? undefined : exceptionDetail(incident)
    const entry = `\n• ${KIND[transition.kind]}${episode} : ${signal(transition, incident)} — ${counts(transition)} · fenêtre ${transition.window.start} → ${transition.window.end} (UTC)${detail ? `\n${detail}` : ''}`
    if (shown > 0 && text.length + entry.length > MAX_TEXT_LENGTH) break
    text += entry
    shown++
  }
  const more = transitions.length - shown
  return more > 0 ? `${text}\n… et ${more} autres transitions` : text
}

function percent(value: number | null, measurement: ReleaseMeasurement): string {
  if (value === null) return 'non mesuré'
  return measurement === 'meanWallMs'
    ? `${Math.round(value)} ms`
    : `${(value * 100).toFixed(2).replace('.', ',')} %`
}

/** A release comparison whose status is `regression`. */
export function renderRegression(
  target: ApplicationTarget,
  comparison: Exclude<ReleaseComparison, { status: 'invalid' }>,
): string {
  const { releases, windows } = comparison
  const lines = [
    `*📉 Régression après changement de version — ${target.application} ${target.environmentLabel}*`,
    scopeLine(target),
    `Version ${code(releases.baseline)} → ${code(releases.candidate)} · référence ${windows.baseline.start} → ${windows.baseline.end} · comparée ${windows.candidate.start} → ${windows.candidate.end} (UTC)`,
  ]
  for (const result of comparison.measurements) {
    if (result.outcome !== 'regressed') continue
    lines.push(
      `• ${MEASUREMENT[result.measurement]} : ${percent(result.baseline.value, result.measurement)} → ${percent(result.candidate.value, result.measurement)} (${result.baseline.invocations} puis ${result.candidate.invocations} invocations)`,
    )
  }
  lines.push('Corrélation, pas un diagnostic : confirmer la cause avant d’agir.')
  return lines.join('\n')
}

/** The exact degraded-monitoring warning of go-silex/unkillable-kit#844. */
export function renderDegraded(target: ApplicationTarget): string {
  return `⚠️ Monitoring dégradé — limite d'incidents atteinte sur ${target.application} ${target.environmentLabel}. Certaines nouvelles erreurs ne génèrent plus d'alertes individuelles.`
}

export function renderRestored(target: ApplicationTarget): string {
  return `✅ Monitoring rétabli — capacité d'incidents normale sur ${target.application} ${target.environmentLabel}. Les nouvelles erreurs génèrent de nouveau des alertes individuelles ; celles survenues pendant la saturation ont pu ne pas en générer.`
}
