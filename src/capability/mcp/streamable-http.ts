import { safeFetch } from "../../util.js"
import type { McpServerRecord, McpToolItem } from "../types.js"

function parseJsonOrSsePayload(rawBody: string, contentType: string): any {
  if (contentType.includes("text/event-stream")) {
    const lines = rawBody.split(/\r?\n/)
    let lastJson: any
    for (const line of lines) {
      if (line.startsWith("data:")) {
        const dataStr = line.slice(5).trim()
        if (!dataStr) continue
        try {
          const parsed = JSON.parse(dataStr)
          if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) {
            lastJson = parsed
          }
        } catch {}
      }
    }
    if (lastJson) return lastJson
  }
  return JSON.parse(rawBody)
}

export class McpStreamableHttpClient {
  private sessionIds = new Map<string, string>()
  private reinitLocks = new Map<string, Promise<void>>()
  private cachedTools = new Map<string, McpToolItem[]>()
  private nextId = 1

  constructor(
    private readonly opts: {
      allowLocalhost?: () => boolean
      fetchImpl?: typeof fetch
    } = {},
  ) {}

  getCachedTools(serverId?: string): McpToolItem[] {
    if (serverId) return this.cachedTools.get(serverId) ?? []
    const all: McpToolItem[] = []
    for (const list of this.cachedTools.values()) all.push(...list)
    return all
  }

  removeServer(serverId: string): void {
    this.sessionIds.delete(serverId)
    this.cachedTools.delete(serverId)
    this.reinitLocks.delete(serverId)
  }

  private async ensureSession(cfg: McpServerRecord, forceReinit = false): Promise<void> {
    if (!forceReinit && this.sessionIds.has(cfg.id)) return
    const inFlight = this.reinitLocks.get(cfg.id)
    if (inFlight) return inFlight

    const promise = (async () => {
      this.sessionIds.delete(cfg.id)
      const initRes = await this.rawPost(cfg, {
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "Philia-App-AI", version: "0.1.0" },
        },
      })
      const sid = initRes.headers.get("mcp-session-id")
      if (sid) this.sessionIds.set(cfg.id, sid)
      const bodyText = await initRes.text()
      if (!initRes.ok) {
        throw new Error(`MCP_HTTP_INIT_${initRes.status}: ${bodyText.slice(0, 200)}`)
      }
      await this.rawPost(cfg, {
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {},
      }).catch(() => {})
    })()

    this.reinitLocks.set(cfg.id, promise)
    try {
      await promise
    } finally {
      this.reinitLocks.delete(cfg.id)
    }
  }

  private async rawPost(cfg: McpServerRecord, payload: Record<string, unknown>): Promise<Response> {
    const sid = this.sessionIds.get(cfg.id)
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...cfg.headers,
      ...(sid ? { "mcp-session-id": sid } : {}),
    }
    return safeFetch(
      cfg.endpointOrCmd,
      {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        allowLocalhost: this.opts.allowLocalhost ? this.opts.allowLocalhost() : false,
      },
      this.opts.fetchImpl,
    )
  }

  async rpc(cfg: McpServerRecord, method: string, params: Record<string, unknown>): Promise<any> {
    await this.ensureSession(cfg, false)
    let res = await this.rawPost(cfg, {
      jsonrpc: "2.0",
      id: this.nextId++,
      method,
      params,
    })

    if (res.status === 404) {
      await this.ensureSession(cfg, true)
      res = await this.rawPost(cfg, {
        jsonrpc: "2.0",
        id: this.nextId++,
        method,
        params,
      })
    }

    const rawText = await res.text()
    if (!res.ok) {
      throw new Error(`MCP_HTTP_${res.status}: ${rawText.slice(0, 240)}`)
    }
    const contentType = res.headers.get("content-type") ?? "application/json"
    const parsed = parseJsonOrSsePayload(rawText, contentType)
    if (parsed?.error) {
      throw new Error(parsed.error.message || "MCP_HTTP_RPC_ERROR")
    }
    return parsed?.result
  }

  async syncServer(cfg: McpServerRecord): Promise<McpToolItem[]> {
    await this.ensureSession(cfg, true)
    const tools: McpToolItem[] = []
    let cursor: string | undefined
    for (let page = 0; page < 10; page++) {
      const res = await this.rpc(cfg, "tools/list", cursor ? { cursor } : {})
      for (const t of res?.tools ?? []) {
        tools.push({
          serverId: cfg.id,
          name: String(t.name),
          description: String(t.description ?? ""),
          inputSchema: (t.inputSchema as Record<string, unknown>) ?? {
            type: "object",
          },
        })
      }
      cursor = typeof res?.nextCursor === "string" && res.nextCursor ? res.nextCursor : undefined
      if (!cursor) break
    }
    this.cachedTools.set(cfg.id, tools)
    return tools
  }

  async callTool(
    cfg: McpServerRecord,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const res = await this.rpc(cfg, "tools/call", {
      name: toolName,
      arguments: args,
    })
    if (Array.isArray(res?.content)) {
      return res.content
        .map((c: any) => (typeof c?.text === "string" ? c.text : JSON.stringify(c)))
        .join("\n")
    }
    return JSON.stringify(res ?? {})
  }
}
