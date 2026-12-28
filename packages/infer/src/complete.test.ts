import { describe, expect, it, vi } from 'vitest'
import type { InferenceBinding, InferenceRunInputs, InferenceRunOptions } from './codes'
import { complete, configuredProfile } from './index'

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

/** First read returns `chunk` when given; the next read fails. A start() error would drop the chunk. */
function failingBody(reason: unknown, chunk?: Uint8Array): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        if (chunk) controller.enqueue(chunk)
      },
      pull(controller) {
        controller.error(reason)
      },
    }),
    { status: 200 },
  )
}

/** Prefix ending on the lead byte of é, and the remainder. The cut is inside the character. */
function splitInsideE(text: string): { head: Uint8Array; tail: Uint8Array } {
  const bytes = new TextEncoder().encode(text)
  const lead = bytes.indexOf(0xc3)
  if (lead < 0 || bytes[lead + 1] !== 0xa9) throw new Error('expected é')
  return { head: bytes.subarray(0, lead + 1), tail: bytes.subarray(lead + 1) }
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

  it('tells a reported stop from a token limit for the same text and tokens', async () => {
    const stopped = binding(
      jsonResponse(200, {
        choices: [{ message: { content: '{}' }, finish_reason: 'stop' }],
        usage: { total_tokens: 7 },
      }),
    )
    const limited = binding(
      jsonResponse(200, {
        choices: [{ message: { content: '{}' }, finish_reason: 'length' }],
        usage: { total_tokens: 7 },
      }),
    )
    await expect(complete(stopped, config, { profile: 'low', prompt: 'hi' })).resolves.toEqual({
      text: '{}',
      tokens: 7,
      fallback: false,
      finish: 'stop',
    })
    await expect(complete(limited, config, { profile: 'low', prompt: 'hi' })).resolves.toEqual({
      text: '{}',
      tokens: 7,
      fallback: false,
      finish: 'length',
    })
    expect(stopped.calls).toHaveLength(1)
    expect(limited.calls).toHaveLength(1)
  })

  it('omits the signal for a missing, null, malformed or unrecognized first reason and keeps the answer', async () => {
    const reasons: unknown[] = [
      undefined,
      null,
      7,
      true,
      ['stop'],
      { value: 'stop' },
      '',
      'STOP',
      ' stop',
      'content_filter',
      'tool_calls',
      CANARY,
    ]
    for (const reason of reasons) {
      const choice =
        reason === undefined
          ? { message: { content: '{}' } }
          : { message: { content: '{}' }, finish_reason: reason }
      const result = await complete(
        binding(jsonResponse(200, { choices: [choice], usage: { total_tokens: 7 } })),
        config,
        { profile: 'low', prompt: 'hi' },
      )
      expect(result).toStrictEqual({ text: '{}', tokens: 7, fallback: false })
      expect(JSON.stringify(result)).not.toContain(CANARY)
    }
  })

  it('reads only the first choice and does not infer a stop from fallback, usage or a later choice', async () => {
    const later = binding(
      jsonResponse(
        200,
        {
          choices: [
            { message: { content: 'first' } },
            { message: { content: 'second' }, finish_reason: 'stop' },
          ],
          usage: { total_tokens: 3 },
        },
        { 'cf-aig-step': '1' },
      ),
    )
    await expect(complete(later, config, { profile: 'low', prompt: 'hi' })).resolves.toStrictEqual({
      text: 'first',
      tokens: 3,
      fallback: true,
    })

    const firstLimited = binding(
      jsonResponse(200, {
        choices: [
          { message: { content: 'first' }, finish_reason: 'length' },
          { message: { content: 'second' }, finish_reason: 'stop' },
        ],
        usage: { total_tokens: 3 },
      }),
    )
    await expect(
      complete(firstLimited, config, { profile: 'low', prompt: 'hi', maxTokens: 3 }),
    ).resolves.toMatchObject({ text: 'first', finish: 'length' })
  })

  it('still rejects a malformed answer whatever its finish reason', async () => {
    for (const body of [
      { choices: [{ finish_reason: 'stop' }], usage: { total_tokens: 1 } },
      { choices: [{ message: { content: 1 }, finish_reason: 'stop' }], usage: { total_tokens: 1 } },
      { choices: [{ message: { content: 'x' }, finish_reason: 'stop' }] },
    ]) {
      await expect(
        complete(binding(jsonResponse(200, body)), config, { profile: 'low', prompt: 'hi' }),
      ).rejects.toMatchObject({ code: 'MALFORMED_ANSWER', message: 'MALFORMED_ANSWER' })
    }
    const oversized = binding(
      jsonResponse(200, {
        choices: [{ message: { content: 'x'.repeat(70_000) }, finish_reason: 'stop' }],
        usage: { total_tokens: 1 },
      }),
    )
    await expect(
      complete(oversized, config, { profile: 'low', prompt: 'hi' }),
    ).rejects.toMatchObject({ code: 'MALFORMED_ANSWER' })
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

  it('treats a failed 200 read as a malformed answer, without the body or another call', async () => {
    const logs = silence()
    const { head } = splitInsideE(JSON.stringify(answer(`café ${CANARY}`, 4)))
    const reasons = [
      new Error(CANARY),
      CANARY,
      Object.assign(new Error(CANARY), { name: 'AbortError' }),
      new DOMException(CANARY, 'AbortError'),
      Object.assign(new Error(CANARY), { name: 'TimeoutError' }),
    ]
    for (const reason of reasons) {
      const port = binding(failingBody(reason, head))
      const error = await complete(port, config, { profile: 'low', prompt: 'hi' }).then(
        () => null,
        (err: unknown) => err,
      )
      expect(error).toMatchObject({
        name: 'InferError',
        code: 'MALFORMED_ANSWER',
        message: 'MALFORMED_ANSWER',
      })
      expect(String(error)).not.toContain(CANARY)
      const cause =
        error !== null && typeof error === 'object' && 'cause' in error ? error.cause : undefined
      expect(cause).toBeUndefined()
      expect(port.calls).toHaveLength(1)
    }
    const beforeAnyByte = binding(
      failingBody(Object.assign(new Error(CANARY), { name: 'AbortError' })),
    )
    await expect(
      complete(beforeAnyByte, config, { profile: 'low', prompt: 'hi' }),
    ).rejects.toMatchObject({ code: 'MALFORMED_ANSWER', message: 'MALFORMED_ANSWER' })
    expect(logs.lines.join('\n')).not.toContain(CANARY)
    logs.restore()
  })

  it('keeps the decided code when its own cancel aborts', async () => {
    const logs = silence()
    let cancels = 0
    const aborting = () => {
      cancels += 1
      throw Object.assign(new Error(CANARY), { name: 'AbortError' })
    }
    const bytes = new TextEncoder().encode(JSON.stringify(answer('ok', 1)))
    const oversized = new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(70_000))
        },
        cancel: aborting,
      }),
      { status: 200 },
    )
    const declared = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        },
        cancel: aborting,
      }),
      { status: 200, headers: { 'content-length': '70000' } },
    )
    const refused = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        },
        cancel: aborting,
      }),
      { status: 429 },
    )
    const cases: [Response, string][] = [
      [oversized, 'MALFORMED_ANSWER'],
      [declared, 'MALFORMED_ANSWER'],
      [refused, 'BUDGET_REFUSED'],
    ]
    for (const [response, code] of cases) {
      const seen = cancels
      const error = await complete(binding(response), config, {
        profile: 'low',
        prompt: 'hi',
      }).then(
        () => null,
        (err: unknown) => err,
      )
      expect(error).toMatchObject({ code, message: code })
      expect(String(error)).not.toContain(CANARY)
      expect(cancels).toBe(seen + 1)
    }
    expect(logs.lines.join('\n')).not.toContain(CANARY)
    logs.restore()
  })

  it('reads a character split across chunks of a 200', async () => {
    const { head, tail } = splitInsideE(JSON.stringify(answer('café', 2)))
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(head)
        controller.enqueue(tail)
        controller.close()
      },
    })
    await expect(
      complete(binding(new Response(stream, { status: 200 })), config, {
        profile: 'low',
        prompt: 'hi',
      }),
    ).resolves.toEqual({ text: 'café', tokens: 2, fallback: false })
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

  it('exposes the profile rule without a call', () => {
    expect(configuredProfile(config, 'quiet')).toEqual({ name: 'quiet', collectLog: false })
    const duplicated = {
      gatewayId: 'gateway-1',
      profiles: [...config.profiles, { name: 'low', collectLog: false }],
    }
    for (const [badConfig, name, code] of [
      [config, 'absent', 'PROFILE_UNKNOWN'],
      [config, 'low/extra', 'PROFILE_UNKNOWN'],
      [duplicated, 'quiet', 'CONFIG_INVALID'],
      [{ gatewayId: `bad ${CANARY}`, profiles: config.profiles }, 'low', 'CONFIG_INVALID'],
    ] as const)
      expect(() => configuredProfile(badConfig, name)).toThrow(
        expect.objectContaining({ code, message: code }),
      )
  })

  it('refuses a missing gateway id or a malformed profile entry before any call', async () => {
    const port = binding(jsonResponse(200, answer('no', 1)))
    for (const badConfig of [
      { profiles: config.profiles },
      { gatewayId: 'gateway-1', profiles: [...config.profiles, { collectLog: true }] },
      { gatewayId: 'gateway-1', profiles: [...config.profiles, null] },
      { gatewayId: 'gateway-1', profiles: 'low' },
    ])
      await expect(
        complete(port, badConfig as never, { profile: 'low', prompt: 'hi' }),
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
