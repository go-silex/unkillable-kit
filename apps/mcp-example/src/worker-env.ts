import type { HostedMcpEnv } from '@kit/mcp/hosted'

/** Hosted MCP bindings plus this App's optional URLs. */
export type McpExampleEnv = HostedMcpEnv & {
  API_BASE_URL?: string
  WEB_ORIGIN?: string
}
