import type { BaseContext } from "philia/plugin/context.js"
import type { API, Message } from "philia/protocol/type"
import type { AiSqliteDb } from "../storage/db.js"
import { makeId } from "../util.js"
import {
  type DelegateRecord,
  type ExecutionSecurityContext,
  normalizeRole,
  type RoleLevel,
  type SideEffectLevel,
} from "./types.js"

interface RawDelegateRow {
  id: string
  app_key: string
  domain: string
  description: string
  mode: string
  command_template: string | null
  allowed_capabilities_json: string
  required_role: string
  enabled: number
  timeout_ms: number
  updated_at: number
}

function toDelegate(row: RawDelegateRow): DelegateRecord {
  let allowed: string[] = ["*"]
  try {
    const parsed = JSON.parse(row.allowed_capabilities_json)
    if (Array.isArray(parsed)) allowed = parsed.map(String)
  } catch {
    allowed = ["*"]
  }
  return {
    id: row.id,
    appKey: row.app_key,
    domain: row.domain,
    description: row.description,
    mode: row.mode === "sandbox_capture" ? "sandbox_capture" : "capability",
    commandTemplate: row.command_template ?? undefined,
    allowedCapabilities: allowed,
    requiredRole: normalizeRole(row.required_role),
    enabled: Boolean(row.enabled),
    timeoutMs: row.timeout_ms,
    updatedAt: row.updated_at,
  }
}

export interface PeerCapabilityView {
  id: string
  title: string
  description: string
  ownerApp: string
  sideEffects: SideEffectLevel
  requiredRole: RoleLevel
  requiresApproval: boolean
  inputSchema: Record<string, unknown>
  online: boolean
  delegateId?: string
}

export class DomainDelegateManager {
  constructor(
    private readonly sqlite: AiSqliteDb,
    private readonly getActiveImplContexts: () => BaseContext[],
  ) {}

  upsert(input: {
    id?: string
    appKey: string
    domain: string
    description: string
    mode?: "capability" | "sandbox_capture"
    commandTemplate?: string
    allowedCapabilities?: string[]
    requiredRole?: RoleLevel
    enabled?: boolean
    timeoutMs?: number
    now?: number
  }): DelegateRecord {
    const id = input.id?.trim() || makeId("dlg")
    const now = input.now ?? Date.now()
    this.sqlite.db
      .prepare(
        `INSERT INTO delegates (
          id, app_key, domain, description, mode, command_template,
          allowed_capabilities_json, required_role, enabled, timeout_ms, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          app_key = excluded.app_key,
          domain = excluded.domain,
          description = excluded.description,
          mode = excluded.mode,
          command_template = excluded.command_template,
          allowed_capabilities_json = excluded.allowed_capabilities_json,
          required_role = excluded.required_role,
          enabled = excluded.enabled,
          timeout_ms = excluded.timeout_ms,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.appKey.trim(),
        input.domain.trim(),
        input.description.trim(),
        input.mode === "sandbox_capture" ? "sandbox_capture" : "capability",
        input.commandTemplate ?? null,
        JSON.stringify(input.allowedCapabilities ?? ["*"]),
        input.requiredRole ?? "member",
        (input.enabled ?? true) ? 1 : 0,
        Math.max(1000, Math.min(120_000, input.timeoutMs ?? 25_000)),
        now,
      )
    return this.getById(id)!
  }

  getById(id: string): DelegateRecord | undefined {
    const row = this.sqlite.db.prepare("SELECT * FROM delegates WHERE id = ?").get(id) as
      | RawDelegateRow
      | undefined
    return row ? toDelegate(row) : undefined
  }

  list(opts: { onlyEnabled?: boolean } = {}): DelegateRecord[] {
    const rows = opts.onlyEnabled
      ? (this.sqlite.db
          .prepare("SELECT * FROM delegates WHERE enabled = 1 ORDER BY domain ASC")
          .all() as unknown as RawDelegateRow[])
      : (this.sqlite.db
          .prepare("SELECT * FROM delegates ORDER BY updated_at DESC")
          .all() as unknown as RawDelegateRow[])
    return rows.map(toDelegate)
  }

  delete(id: string): boolean {
    const res = this.sqlite.db.prepare("DELETE FROM delegates WHERE id = ?").run(id)
    return Number(res.changes) > 0
  }

  async discoverLivePeerCapabilities(): Promise<PeerCapabilityView[]> {
    const contexts = this.getActiveImplContexts()
    const seen = new Map<string, PeerCapabilityView>()
    for (const ctx of contexts) {
      try {
        const res = await ctx.api["capability.list"]?.({})
        for (const cap of res?.capabilities ?? []) {
          seen.set(cap.id, {
            id: cap.id,
            title: cap.title || cap.id,
            description: cap.description,
            ownerApp: cap.owner_app || "peer",
            sideEffects: cap.side_effects || "read_only",
            requiredRole: normalizeRole(cap.required_role),
            requiresApproval: cap.side_effects === "destructive",
            inputSchema: (cap.input_schema as Record<string, unknown>) ?? { type: "object" },
            online: cap.online !== false,
          })
        }
      } catch {}
    }
    return [...seen.values()]
  }

  async invokePeerCapability(
    capabilityId: string,
    args: Record<string, unknown>,
    secCtx: ExecutionSecurityContext,
  ): Promise<API.CapabilityInvokeRes> {
    const contexts = this.getActiveImplContexts()
    const ctx = contexts[0]
    if (!ctx?.api["capability.invoke"]) {
      return {
        ok: false,
        error: { code: "NO_IMPL_CONNECTED", message: "当前没有已连接的 Philia 协议端" },
        duration_ms: 0,
      }
    }
    return ctx.api["capability.invoke"]({
      id: capabilityId,
      args,
      context: {
        trace_id: secCtx.sessionId,
        caller_app: "Philia-App-AI",
        bot_id: ctx.self.id,
        scene: secCtx.scene === "group" ? "group" : "user",
        user_id: secCtx.userId,
        ...(secCtx.groupId ? { group_id: secCtx.groupId } : {}),
        user_role: secCtx.callerRole,
        deadline_ms: Date.now() + 25_000,
      },
    })
  }

  async invokeSandboxDelegate(
    delegate: DelegateRecord,
    args: Record<string, unknown>,
    secCtx: ExecutionSecurityContext,
  ): Promise<{
    ok: boolean
    output: string
    capturedImages: string[]
    blockedApis: API.BlockedApiItem[]
  }> {
    const contexts = this.getActiveImplContexts()
    const ctx = contexts[0]
    if (!ctx?.api["sandbox.capture"]) {
      return {
        ok: false,
        output: "NO_IMPL_CONNECTED: 当前没有已连接的 Philia 协议端",
        capturedImages: [],
        blockedApis: [],
      }
    }
    const rawCommand = String(args.command ?? args.query ?? "").trim()
    const template = delegate.commandTemplate || "{command}"
    const commandText = template.replace(/\{command\}/g, rawCommand).trim()
    if (!commandText) {
      return {
        ok: false,
        output: "EMPTY_COMMAND: 未提供要委派执行的命令参数 command",
        capturedImages: [],
        blockedApis: [],
      }
    }

    const wireScene = secCtx.scene === "group" ? "group" : "user"
    const res = await ctx.api["sandbox.capture"]({
      target_app_name: delegate.appKey !== "*" ? delegate.appKey : undefined,
      event: {
        scene: wireScene,
        user: {
          id: secCtx.userId,
          name: secCtx.userName || secCtx.userId,
          ...(wireScene === "group" ? { role: secCtx.callerRole } : {}),
        },
        ...(wireScene === "group" && secCtx.groupId
          ? { group: { id: secCtx.groupId, name: secCtx.groupId } }
          : {}),
        message: [{ type: "text", data: commandText }],
        summary: commandText,
      },
      context: {
        trace_id: secCtx.sessionId,
        caller_app: "Philia-App-AI",
        bot_id: ctx.self.id,
        scene: wireScene,
        user_id: secCtx.userId,
        ...(secCtx.groupId ? { group_id: secCtx.groupId } : {}),
        user_role: secCtx.callerRole,
        deadline_ms: Date.now() + delegate.timeoutMs,
      },
      timing: {
        initial_wait_ms: Math.min(8000, delegate.timeoutMs),
        idle_settle_ms: 800,
        max_total_ms: delegate.timeoutMs,
        tombstone_ms: 15_000,
      },
    })

    const texts: string[] = []
    const images: string[] = []
    const extractSeg = (seg: Message.MessageSegment | Message.Forward) => {
      if (!seg || typeof seg !== "object") return
      if ("message" in seg) {
        const inner = Array.isArray(seg.message) ? seg.message : [seg.message]
        for (const item of inner) {
          if (typeof item === "string") texts.push(item)
          else extractSeg(item)
        }
        return
      }
      if (seg.type === "text" && typeof seg.data === "string") {
        texts.push(seg.data)
      } else if (seg.type === "image") {
        if (seg.data === "url" && seg.url) images.push(seg.url)
        else if (seg.data === "path" && seg.path) images.push(seg.path)
        else if (seg.data === "binary" && seg.binary) {
          const b64 = Buffer.isBuffer(seg.binary) ? seg.binary.toString("base64") : seg.binary
          images.push(b64.startsWith("base64://") ? b64 : `base64://${b64}`)
        }
      }
    }

    for (const r of res.replies ?? []) {
      if (r.interim) continue
      for (const seg of r.segments ?? []) {
        extractSeg(seg)
      }
    }

    return {
      ok: res.status === "completed" && (texts.length > 0 || images.length > 0),
      output:
        texts.join("\n").trim() ||
        (images.length > 0
          ? `已捕获 ${images.length} 张业务面板图片`
          : `沙箱捕获结束，状态：${res.status}`),
      capturedImages: images,
      blockedApis: res.blocked_apis ?? [],
    }
  }
}
