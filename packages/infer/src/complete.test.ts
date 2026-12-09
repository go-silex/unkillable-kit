import { describe, expect, it, vi } from 'vitest'
import type { InferenceBinding, InferenceRunInputs, InferenceRunOptions } from './codes'
import { complete } from './index'

const CANARY = 'canary-secret-value'

const config = {
  gatewayId: 'gateway-1',
  profiles: [
    { name: 'low', collectLog: true },
    { name: 'quiet', collectLog: false },
  ],
}

function answer(text: string, tokens: number, extra?: Record<string, unknown>) {
  return {
    choices: [{ message: { content: text } }],
    usage: { total_tokens: tokens },
    ...extra,
  }
}

function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers })
}

function binding(response: Response | (() => Promise<Response> | Response)): InferenceBinding & {
  calls: { model: string; inputs: InferenceRunInputs; options: InferenceRunOptions }[]
} {
  const calls: { model: string; inputs: InferenceRunInputs; options: InferenceRunOptions }[] = []
  return {
    calls,
    run: async (model, inputs, options) => {
      calls.push({ model, inputs, options })
      return typeof response === 'function' ? await response() : response
    },
  }
}

function silence() {
  const lines: string[] = []
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const
  const spies = methods.map((method) =>
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(' '))
    }),
  )
  return {
    lines,
    restore: () => {
      for (const spy of spies) spy.mockRestore()
    },
  }
}

describe('complete', () => {
  it('returns the gateway text and total_tokens, and does not add token fields itself', async () => {
    const port = binding(
      jsonResponse(200, {
        ...answer('hello', 9),
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 9 },
      }),
    )
    const result = await complete(port, config, { profile: 'low', prompt: 'hi', maxTokens: 20 })
    expect(result).toEqual({ text: 'hello', tokens: 9, fallback: false })
    expect(port.calls).toEqual([
      {
        model: 'dynamic/low',
        inputs: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 20 },
        options: { gateway: { id: 'gateway-1', collectLog: true }, returnRawResponse: true },
      },
    ])
  })

  it('reports fallback only from cf-aig-step, not from the provider header', async () => {
    const fellBack = binding(
      jsonResponse(200, answer('via fallback', 4), {
        'cf-aig-step': '1',
        'cf-aig-provider': 'openai',
      }),
    )
    await expect(complete(fellBack, config, { profile: 'low', prompt: 'hi' })).resolves.toEqual({
      text: 'via fallback',
      tokens: 4,
      fallback: true,
    })
    expect(fellBack.calls).toHaveLength(1)

    const primary = binding(
      jsonResponse(200, answer('primary', 2), { 'cf-aig-step': '0', 'cf-aig-provider': 'openai' }),
    )
    await expect(
      complete(primary, config, { profile: 'low', prompt: 'hi' }),
    ).resolves.toMatchObject({
      fallback: false,
    })
  })

  it('maps a budget refusal and does not call another provider', async () => {
    const port = binding(jsonResponse(429, { error: CANARY }))
    const logs = silence()
    await expect(complete(port, config, { profile: 'low', prompt: 'hi' })).rejects.toMatchObject({
      name: 'InferError',
      code: 'BUDGET_REFUSED',
      message: 'BUDGET_REFUSED',
    })
    expect(port.calls).toHaveLength(1)
    expect(logs.lines.join('\n')).not.toContain(CANARY)
    logs.restore()
  })

  it('maps an HTTP timeout and a timeout thrown by the binding', async () => {
    const http = binding(() => jsonResponse(504, { error: CANARY }))
    await expect(complete(http, config, { profile: 'low', prompt: 'hi' })).rejects.toMatchObject({
      code: 'TIMEOUT',
      message: 'TIMEOUT',
    })

    const thrown = binding(() => {
      const err = new Error(CANARY)
      err.name = 'TimeoutError'
      throw err
    })
    const error = await complete(thrown, config, { profile: 'low', prompt: 'hi' }).then(
      () => null,
      (err: unknown) => err,
    )
    expect(error).toMatchObject({ code: 'TIMEOUT', message: 'TIMEOUT' })
    expect(String(error)).not.toContain(CANARY)
  })

  it('maps route exhaustion and does not call another provider', async () => {
    const port = binding(() => jsonResponse(500, { error: CANARY }))
    const logs = silence()
    await expect(complete(port, config, { profile: 'low', prompt: 'hi' })).rejects.toMatchObject({
      code: 'GATEWAY_EXHAUSTED',
      message: 'GATEWAY_EXHAUSTED',
    })
    expect(port.calls).toHaveLength(1)
    expect(logs.lines.join('\n')).not.toContain(CANARY)
    logs.restore()
  })

  it('rejects a 200 that is not a chat completion with integer total_tokens', async () => {
    const cases = [
      jsonResponse(200, { choices: [] }),
      jsonResponse(200, { nope: true }),
      jsonResponse(200, {
        choices: [{ message: { content: 'x' } }],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      }),
      jsonResponse(200, {
        choices: [{ message: { content: 'x' } }],
        usage: { total_tokens: 1.5 },
      }),
      new Response('not-json', { status: 200 }),
    ]
    for (const response of cases) {
      await expect(
        complete(binding(response), config, { profile: 'low', prompt: 'hi' }),
      ).rejects.toMatchObject({ code: 'MALFORMED_ANSWER' })
    }
  })

  it('does not copy a secret from the body, headers or prompt into the result or logs', async () => {
    const logs = silence()
    const port = binding(
      jsonResponse(200, answer('ok', 3, { api_key: CANARY }), {
        authorization: `Bearer ${CANARY}`,
        'cf-aig-step': '0',
      }),
    )
    const result = await complete(port, config, { profile: 'quiet', prompt: `prompt ${CANARY}` })
    expect(result).toEqual({ text: 'ok', tokens: 3, fallback: false })
    expect(JSON.stringify(result)).not.toContain(CANARY)
    expect(logs.lines.join('\n')).not.toContain(CANARY)
    expect(port.calls[0]?.options.gateway).toEqual({ id: 'gateway-1', collectLog: false })
    expect(JSON.stringify(port.calls[0]?.options)).not.toContain('openai')
    expect(JSON.stringify(port.calls[0]?.options)).not.toContain('anthropic')
    logs.restore()
  })

  it('refuses an unknown profile before any gateway call', async () => {
    const port = binding(jsonResponse(200, answer('no', 1)))
    await expect(complete(port, config, { profile: 'other', prompt: 'hi' })).rejects.toMatchObject({
      code: 'PROFILE_UNKNOWN',
    })
    await expect(
      complete(port, config, { profile: 'low/extra', prompt: 'hi' }),
    ).rejects.toMatchObject({
      code: 'PROFILE_UNKNOWN',
    })
    expect(port.calls).toHaveLength(0)
  })

  it('refuses a duplicated profile list before any gateway call', async () => {
    const port = binding(jsonResponse(200, answer('no', 1)))
    await expect(
      complete(
        port,
        {
          gatewayId: 'gateway-1',
          profiles: [
            { name: 'low', collectLog: true },
            { name: 'low', collectLog: false },
          ],
        },
        { profile: 'low', prompt: 'hi' },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID', message: 'CONFIG_INVALID' })
    expect(port.calls).toHaveLength(0)
  })

  it('refuses a bad gateway id without echoing it', async () => {
    const port = binding(jsonResponse(200, answer('no', 1)))
    await expect(
      complete(
        port,
        { gatewayId: `bad ${CANARY}`, profiles: config.profiles },
        { profile: 'low', prompt: 'hi' },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID', message: 'CONFIG_INVALID' })
    expect(port.calls).toHaveLength(0)
  })
})
