import { EdgeFastMCP, type EdgeFastMCPOptions, type EdgeTool } from 'fastmcp/edge'
import { catalogueToolAnnotations, type ToolDef } from '../catalogue'
import { MCP_PATH } from './host-policy'

type Annotations = NonNullable<ToolDef['annotations']>
export type HostedEdgeTool<T> = EdgeTool<T> & { annotations?: Annotations }
type AnnotationMap = ReadonlyMap<string, Annotations>
export type HostedEdgeFastMCPOptions = EdgeFastMCPOptions & { instructions?: string }

// The only part of FastMCP's serialized JSON-RPC envelope this adapter reads.
type EdgeReply = {
  jsonrpc?: string
  result?: {
    tools?: { name: string; annotations?: Annotations }[]
    protocolVersion?: unknown
    serverInfo?: unknown
    capabilities?: unknown
    instructions?: string
  }
}
type Amend = (reply: EdgeReply | null) => boolean

function annotate(reply: EdgeReply | null, annotations: AnnotationMap): boolean {
  // FastMCP Edge emits `result.tools` only for tools/list. Do not recurse into tool results.
  const tools = reply?.result?.tools
  if (reply?.jsonrpc !== '2.0' || !Array.isArray(tools)) return false
  let changed = false
  for (const tool of tools) {
    if (typeof tool?.name !== 'string' || Object.hasOwn(tool, 'annotations')) {
      continue
    }
    const hints = annotations.get(tool.name)
    if (hints === undefined) continue
    tool.annotations = hints
    changed = true
  }
  return changed
}

function instruct(reply: EdgeReply | null, instructions: string): boolean {
  // Only Edge's initialize result carries these three members: it rebuilds tool, prompt and
  // resource results from fixed keys, so a tool's own output stays nested and is never matched.
  const result = reply?.result
  if (
    reply?.jsonrpc !== '2.0' ||
    typeof result !== 'object' ||
    result === null ||
    typeof result.protocolVersion !== 'string' ||
    typeof result.serverInfo !== 'object' ||
    result.serverInfo === null ||
    typeof result.capabilities !== 'object' ||
    result.capabilities === null ||
    Object.hasOwn(result, 'instructions')
  ) {
    return false
  }
  result.instructions = instructions
  return true
}

function amendJson(text: string, marker: string, amend: Amend): string {
  // FastMCP uses compact JSON. Avoid parsing replies that cannot carry the amended member.
  if (!text.includes(marker)) return text
  let reply: EdgeReply | EdgeReply[] | null
  try {
    reply = JSON.parse(text) as typeof reply
  } catch {
    return text
  }
  let changed = false
  for (const item of Array.isArray(reply) ? reply : [reply]) {
    if (amend(item)) changed = true
  }
  return changed ? JSON.stringify(reply) : text
}

async function amendResponse(
  response: Response,
  rewrite: (json: string) => string,
): Promise<Response> {
  const mediaType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
  if (
    response.status !== 200 ||
    !response.body ||
    (mediaType !== 'application/json' && mediaType !== 'text/event-stream')
  ) {
    return response
  }

  // Edge's stateless POST replies are finite: JSON or one compact `data:` record per reply.
  const original = await response.clone().text()
  const body =
    mediaType === 'application/json'
      ? rewrite(original)
      : original.replace(/^data: ([^\r\n]+)(?=\n\n)/gm, (line, json: string) => {
          const amended = rewrite(json)
          return amended === json ? line : `data: ${amended}`
        })
  if (body === original) return response
  await response.body.cancel()
  const outgoing = new Response(body, response)
  outgoing.headers.delete('content-length')
  return outgoing
}

/**
 * FastMCP Edge compatibility adapter; remove when the supported peer emits tool annotations and
 * initialize instructions itself.
 */
export class HostedEdgeFastMCP extends EdgeFastMCP {
  #annotations?: Map<string, Annotations>
  readonly #instructions: string | undefined
  #callerAppExposed = false
  #middlewareReached = false

  constructor({ instructions, ...options }: HostedEdgeFastMCPOptions) {
    super(options)
    this.#instructions = instructions
  }

  // Named through fastmcp: its app is built on its own Hono, not on the Kit's.
  override getApp(): ReturnType<EdgeFastMCP['getApp']> {
    const app = super.getApp()
    if (!this.#callerAppExposed) {
      this.#callerAppExposed = true
      // Observe the chain before any caller middleware can short-circuit it.
      app.use(MCP_PATH, async (_context, next) => {
        this.#middlewareReached = true
        await next()
      })
    }
    return app
  }

  override addTool<T>(
    tool: HostedEdgeTool<T> & { [catalogueToolAnnotations]?: Annotations },
  ): this {
    super.addTool(tool)
    const annotations = tool.annotations ?? tool[catalogueToolAnnotations]
    if (annotations === undefined) {
      // Edge's latest registration of a name replaces the whole earlier definition.
      this.#annotations?.delete(tool.name)
    } else {
      this.#annotations ??= new Map()
      this.#annotations.set(tool.name, annotations)
    }
    return this
  }

  async fetchAdapted(request: Request): Promise<Response> {
    this.#middlewareReached = false
    const annotations = this.#annotations?.size ? this.#annotations : undefined
    const instructions = this.#instructions
    if (
      (annotations === undefined && instructions === undefined) ||
      request.method !== 'POST' ||
      new URL(request.url).pathname !== MCP_PATH
    ) {
      return this.fetch(request)
    }
    const rewrite = (json: string) => {
      let amended = json
      if (annotations) {
        // FastMCP Edge emits `result.tools` only for tools/list.
        amended = amendJson(amended, '"tools":[', (reply) => annotate(reply, annotations))
      }
      if (instructions !== undefined) {
        amended = amendJson(amended, '"serverInfo":', (reply) => instruct(reply, instructions))
      }
      return amended
    }

    if (this.#callerAppExposed) {
      // Run closest to FastMCP, before outer middleware formats or replaces its reply.
      super.getApp().use(MCP_PATH, async (context, next) => {
        // A response caller middleware already set wins over FastMCP's: Hono discards the
        // handler's reply, so the one after `next()` is the caller's and stays untouched.
        const supplied = context.finalized
        await next()
        if (supplied) return
        const response = context.res
        const amended = await amendResponse(response, rewrite)
        if (amended !== response) context.res = amended
      })
    }
    const response = await this.fetch(request)
    // Older Edge peers skip Hono middleware on /mcp, so here their response is still native.
    return this.#middlewareReached ? response : amendResponse(response, rewrite)
  }
}
