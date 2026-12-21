import { InferError } from '@kit/infer'
import { describe, expect, it } from 'vitest'
import { gatewayInferPort, parseInferProfiles } from './gateway-infer'

const CANARY = 'canary-secret-value'

function port(status: number, body: unknown, headers?: Record<string, string>) {
  const calls: string[] = []
  const infer = gatewayInferPort(
    { AI_GATEWAY_ID: 'gateway-1', AI_INFER_PROFILES: 'low,quiet:nolog' },
    {
      run: async (model) => {
        calls.push(model)
        return new Response(JSON.stringify(body), { status, headers })
      },
    },
  )
  return { infer, calls }
}

describe('gatewayInferPort', () => {
  it('adapts a successful gateway answer to the infer port', async () => {
    const { infer, calls } = port(200, {
      choices: [{ message: { content: 'ok' } }],
      usage: { total_tokens: 5 },
    })
    await expect(
      infer({ taskId: 't1', prompt: 'hi', model: 'low', max_tokens: 12 }),
    ).resolves.toEqual({
      text: 'ok',
      tokens: 5,
    })
    expect(calls).toEqual(['dynamic/low'])
  })

  it('keeps the port result to text and tokens when the gateway reports a finish reason', async () => {
    for (const finish_reason of ['stop', 'length']) {
      const { infer } = port(200, {
        choices: [{ message: { content: '{}' }, finish_reason }],
        usage: { total_tokens: 5 },
      })
      await expect(infer({ taskId: 't1', prompt: 'hi', model: 'low' })).resolves.toStrictEqual({
        text: '{}',
        tokens: 5,
      })
    }
  })

  it('uses a fake binding and keeps a budget refusal off the port result', async () => {
    const { infer, calls } = port(429, { error: CANARY })
    await expect(infer({ taskId: 't1', prompt: 'hi', model: 'low' })).rejects.toMatchObject({
      code: 'BUDGET_REFUSED',
      message: 'BUDGET_REFUSED',
    })
    expect(calls).toEqual(['dynamic/low'])
  })

  it('fails closed when the binding is missing', async () => {
    const infer = gatewayInferPort({})
    await expect(infer({ taskId: 't1', prompt: 'hi', model: 'low' })).rejects.toBeInstanceOf(
      InferError,
    )
    await expect(infer({ taskId: 't1', prompt: 'hi', model: 'low' })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    })
  })

  it('rejects a malformed profile list instead of dropping a name', () => {
    expect(parseInferProfiles('low,quiet:nolog')).toEqual([
      { name: 'low', collectLog: true },
      { name: 'quiet', collectLog: false },
    ])
    expect(parseInferProfiles('low,low')).toBeNull()
    expect(parseInferProfiles('low/extra')).toBeNull()
    expect(parseInferProfiles(undefined)).toEqual([])
  })
})
