import { render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { describe, expect, it } from 'vitest'
import { createMe, createMeOrg } from '../test/factories'
import { OrgProvider, useOrgContext } from './org-context'

function Probe() {
  const { activeOrgId } = useOrgContext()
  const seen = useRef<string[]>([])
  seen.current.push(activeOrgId ?? 'null')
  return (
    <div>
      <span data-testid="count">{useOrgContext().orgs.length}</span>
      <span data-testid="active">{activeOrgId ?? 'null'}</span>
      <span data-testid="seen">{seen.current.join(',')}</span>
    </div>
  )
}

const meWithOrgs = createMe({
  orgs: [createMeOrg({ id: 'org_a', role: 'owner' }), createMeOrg({ id: 'org_b' })],
})

describe('OrgProvider / useOrgContext', () => {
  it('throws outside provider', () => {
    expect(() => render(<Probe />)).toThrow(/OrgProvider/)
  })

  it('selects first org when storage empty', () => {
    render(
      <OrgProvider me={meWithOrgs}>
        <Probe />
      </OrgProvider>,
    )
    expect(screen.getByTestId('count').textContent).toBe('2')
    expect(screen.getByTestId('active').textContent).toBe('org_a')
  })

  it('keeps valid stored org id', () => {
    localStorage.setItem('kit.activeOrgId', 'org_b')
    render(
      <OrgProvider me={meWithOrgs}>
        <Probe />
      </OrgProvider>,
    )
    expect(screen.getByTestId('active').textContent).toBe('org_b')
  })

  it('never exposes a stale stored org id, including on the first render', () => {
    localStorage.setItem('kit.activeOrgId', 'org_gone')
    render(
      <OrgProvider me={meWithOrgs}>
        <Probe />
      </OrgProvider>,
    )
    expect(screen.getByTestId('seen').textContent).toBe('org_a')
  })
})
