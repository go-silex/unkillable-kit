import { once } from 'node:events'
import { type AddressInfo, createServer } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { catalogue, REGISTERED_TOOL_NAMES } from './index'

describe('mcp-example registration', () => {
  afterEach(() => {
    delete process.env.API_BASE_URL
    delete process.env.MCP_ALLOWED_HOSTS
    delete process.env.API_KEY
  })

  it('registers exactly ping and whoami and executes both via registerAll', async () => {
    const handlers = new Map<string, (args: unknown) => Promise<unknown>>()
    catalogue.registerAll({
      addTool(t: { name: string; execute: (args: unknown) => Promise<unknown> }) {
        handlers.set(t.name, t.execute)
      },
    })

    expect([...handlers.keys()]).toEqual(REGISTERED_TOOL_NAMES)
    expect(REGISTERED_TOOL_NAMES).toEqual(['ping', 'whoami'])

    const pingText = await handlers.get('ping')?.({})
    expect(String(pingText)).toContain('"ok":true')

    process.env.API_KEY = 'sk_unit_test_key_not_real'
    // no API_BASE_URL → domain bad_config (not throw)
    const whoText = await handlers.get('whoami')?.({})
    expect(String(whoText)).toContain('bad_config')
    expect(String(whoText)).not.toMatch(/sk_unit/)

    // A loopback port held by this test drops every connection, whatever else runs on the machine.
    const api = createServer((socket) => socket.destroy())
    api.listen(0, '127.0.0.1')
    await once(api, 'listening')
    try {
      process.env.API_BASE_URL = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
      process.env.MCP_ALLOWED_HOSTS = '127.0.0.1,localhost'
      const who2 = await handlers.get('whoami')?.({})
      // network failure stays on the domain channel (not throw)
      expect(JSON.parse(String(who2))).toMatchObject({ status: 'unreachable', verified: false })
    } finally {
      api.close()
    }
  })
})
