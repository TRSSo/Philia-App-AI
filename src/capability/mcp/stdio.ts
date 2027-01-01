import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process"
import readline from "node:readline"
import type { McpServerRecord, McpToolItem } from "../types.js"

const SAFE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "SYSTEMROOT",
  "NODE_ENV",
]

export function buildSanitizedSubprocessEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key]
    }
  }
  return { ...env, ...extra }
}

function terminateProcessTree(proc: ChildProcessWithoutNullStreams): Promise<void> {
  return new Promise(resolve => {
    const pid = proc.pid
    if (!pid || proc.exitCode !== null) {
      resolve()
      return
    }
    const done = () => resolve()
    proc.once("exit", done)

    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      })
      killer.once("exit", () => setTimeout(done, 80))
      return
    }

    try {
      process.kill(-pid, "SIGTERM")
    } catch {
      try {
        proc.kill("SIGTERM")
      } catch {}
    }

    const hardTimer = setTimeout(() => {
      if (proc.exitCode === null) {
        try {
          process.kill(-pid, "SIGKILL")
        } catch {
          try {
            proc.kill("SIGKILL")
          } catch {}
        }
      }
      resolve()
    }, 800)
    hardTimer.unref?.()
  })
}

class StdioSession {
  private proc?: ChildProcessWithoutNullStreams
  private nextId = 1
  private pending = new Map<
    number,
    {
      resolve: (v: any) => void
      reject: (e: Error) => void
      timer: NodeJS.Timeout
    }
  >()
  private initPromise?: Promise<void>
  cachedTools: McpToolItem[] = []

  constructor(private readonly cfg: McpServerRecord) {}

  async ensureStarted(): Promise<void> {
    if (this.proc && this.proc.exitCode === null && this.initPromise) {
      return this.initPromise
    }
    this.initPromise = this.boot()
    return this.initPromise
  }

  private async boot(): Promise<void> {
    const proc = spawn(this.cfg.endpointOrCmd, this.cfg.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildSanitizedSubprocessEnv(),
      detached: process.platform !== "win32",
      windowsHide: true,
    })
    this.proc = proc

    const rl = readline.createInterface({ input: proc.stdout })
    rl.on("line", line => {
      const trimmed = line.trim()
      if (!trimmed.startsWith("{")) return
      try {
        const msg = JSON.parse(trimmed) as {
          id?: number
          result?: unknown
          error?: { code?: number; message?: string }
        }
        if (typeof msg.id === "number") {
          const waiter = this.pending.get(msg.id)
          if (waiter) {
            clearTimeout(waiter.timer)
            this.pending.delete(msg.id)
            if (msg.error) {
              waiter.reject(new Error(msg.error.message || "MCP_STDIO_RPC_ERROR"))
            } else {
              waiter.resolve(msg.result)
            }
          }
        }
      } catch {}
    })

    proc.once("exit", code => {
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error(`MCP_STDIO_EXITED (${code ?? "signal"})`))
      }
      this.pending.clear()
      this.initPromise = undefined
    })

    await this.rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "Philia-App-AI", version: "0.1.0" },
    })
    this.notify("notifications/initialized", {})
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.proc || this.proc.exitCode !== null) return
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)
  }

  async rpc(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<any> {
    if (!this.proc || this.proc.exitCode !== null) {
      throw new Error("MCP_STDIO_NOT_RUNNING")
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP_STDIO_TIMEOUT: ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.proc!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
  }

  async syncTools(): Promise<McpToolItem[]> {
    await this.ensureStarted()
    const tools: McpToolItem[] = []
    let cursor: string | undefined
    for (let page = 0; page < 10; page++) {
      const res = await this.rpc("tools/list", cursor ? { cursor } : {})
      for (const t of res?.tools ?? []) {
        tools.push({
          serverId: this.cfg.id,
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
    this.cachedTools = tools
    return tools
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    await this.ensureStarted()
    const res = await this.rpc("tools/call", { name, arguments: args }, 30_000)
    if (Array.isArray(res?.content)) {
      return res.content
        .map((c: any) => (typeof c?.text === "string" ? c.text : JSON.stringify(c)))
        .join("\n")
    }
    return JSON.stringify(res ?? {})
  }

  async close(): Promise<void> {
    const proc = this.proc
    this.proc = undefined
    this.initPromise = undefined
    if (proc) {
      await terminateProcessTree(proc)
    }
  }
}

export class McpStdioPool {
  private sessions = new Map<string, StdioSession>()

  async syncServer(cfg: McpServerRecord): Promise<McpToolItem[]> {
    await this.removeServer(cfg.id)
    const session = new StdioSession(cfg)
    this.sessions.set(cfg.id, session)
    return session.syncTools()
  }

  getCachedTools(serverId?: string): McpToolItem[] {
    if (serverId) return this.sessions.get(serverId)?.cachedTools ?? []
    const all: McpToolItem[] = []
    for (const s of this.sessions.values()) all.push(...s.cachedTools)
    return all
  }

  async callTool(
    cfg: McpServerRecord,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    let session = this.sessions.get(cfg.id)
    if (!session) {
      session = new StdioSession(cfg)
      this.sessions.set(cfg.id, session)
    }
    return session.callTool(toolName, args)
  }

  async removeServer(serverId: string): Promise<void> {
    const existing = this.sessions.get(serverId)
    if (existing) {
      this.sessions.delete(serverId)
      await existing.close()
    }
  }

  async closeAll(): Promise<void> {
    const ids = [...this.sessions.keys()]
    await Promise.all(ids.map(id => this.removeServer(id)))
  }
}
