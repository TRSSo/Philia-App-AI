import type { BaseContext } from "philia/plugin/context.js"
import type { API, Message } from "philia/protocol/type"
import { decodeWireBinary, inspectRasterImage, type RasterImageMime } from "../media/sniff.js"
import type { AiSqliteDb } from "../storage/db.js"
import { makeId, safeFetch, sha256Hex } from "../util.js"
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
  forward_captured_images?: number
  inject_captured_images?: number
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
    forwardCapturedImages:
      row.forward_captured_images === undefined ? true : Boolean(row.forward_captured_images),
    injectCapturedImagesToVision:
      row.inject_captured_images === undefined ? true : Boolean(row.inject_captured_images),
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

export interface CapturedRasterItem {
  sha256: string
  mimeType: RasterImageMime
  data: Buffer
  name: string
  summary?: string
}

export class DomainDelegateManager {
  constructor(
    private readonly sqlite: AiSqliteDb,
    private readonly getActiveImplContexts: () => BaseContext[],
    private readonly opts: {
      allowLocalhost?: () => boolean
      fetchImpl?: typeof fetch
    } = {},
  ) {}

  upsert(input: {
    id?: string
    appKey: string
    domain: string
    description: string
    mode?: "capability" | "sandbox_capture"
    commandTemplate?: string
    commandPrefix?: string
    allowedCapabilities?: string[]
    requiredRole?: RoleLevel
    enabled?: boolean
    timeoutMs?: number
    forwardCapturedImages?: boolean
    injectCapturedImagesToVision?: boolean
    now?: number
  }): DelegateRecord {
    const id = input.id?.trim() || makeId("dlg")
    const now = input.now ?? Date.now()
    const resolvedTemplate =
      input.commandTemplate ??
      (input.commandPrefix ? `${input.commandPrefix.replace(/\s+$/, "")} {command}` : undefined)
    this.sqlite.db
      .prepare(
        `INSERT INTO delegates (
          id, app_key, domain, description, mode, command_template,
          allowed_capabilities_json, required_role, enabled, timeout_ms,
          forward_captured_images, inject_captured_images, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          forward_captured_images = excluded.forward_captured_images,
          inject_captured_images = excluded.inject_captured_images,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.appKey.trim(),
        input.domain.trim(),
        input.description.trim(),
        input.mode === "sandbox_capture" ? "sandbox_capture" : "capability",
        resolvedTemplate ?? null,
        JSON.stringify(input.allowedCapabilities ?? ["*"]),
        input.requiredRole ?? "member",
        (input.enabled ?? true) ? 1 : 0,
        Math.max(1000, Math.min(120_000, input.timeoutMs ?? 25_000)),
        (input.forwardCapturedImages ?? true) ? 1 : 0,
        (input.injectCapturedImagesToVision ?? true) ? 1 : 0,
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
            inputSchema: (cap.input_schema as Record<string, unknown>) ?? {
              type: "object",
            },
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
        error: {
          code: "NO_IMPL_CONNECTED",
          message: "当前没有已连接的 Philia 协议端",
        },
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
    capturedMedia: CapturedRasterItem[]
    skippedReasons: string[]
    blockedApis: API.BlockedApiItem[]
  }> {
    const contexts = this.getActiveImplContexts()
    const ctx = contexts[0]
    if (!ctx?.api["sandbox.capture"]) {
      return {
        ok: false,
        output: "NO_IMPL_CONNECTED: 当前没有已连接的 Philia 协议端",
        capturedMedia: [],
        skippedReasons: [],
        blockedApis: [],
      }
    }
    const rawCommand = String(args.command ?? args.query ?? "").trim()
    const template = delegate.commandTemplate || "{command}"
    let commandText = template.replace(/\{command\}/g, rawCommand).trim()
    // Avoid doubling prefix if LLM already passed "#面板 纳西妲" and template was "#面板 {command}"
    if (template !== "{command}") {
      const staticPrefix = template.split("{command}")[0]?.trim()
      if (staticPrefix && rawCommand.startsWith(staticPrefix)) {
        commandText = rawCommand
      }
    }
    if (!commandText) {
      return {
        ok: false,
        output: "EMPTY_COMMAND: 未提供要委派执行的命令参数 command",
        capturedMedia: [],
        skippedReasons: [],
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
    const capturedMedia: CapturedRasterItem[] = []
    const seenHashes = new Set<string>()
    const skippedReasons: string[] = []
    const allowLocal = this.opts.allowLocalhost ? this.opts.allowLocalhost() : false

    const acceptBuffer = (buf: Buffer | undefined, segName?: string, summary?: string) => {
      if (!buf || capturedMedia.length >= 3) return
      const info = inspectRasterImage(buf)
      if (!info) {
        skippedReasons.push("invalid_or_oversized_raster")
        return
      }
      const hash = sha256Hex(buf)
      if (seenHashes.has(hash)) return
      seenHashes.add(hash)
      const ext =
        info.mimeType === "image/jpeg"
          ? "jpg"
          : info.mimeType === "image/gif"
            ? "gif"
            : info.mimeType === "image/webp"
              ? "webp"
              : "png"
      capturedMedia.push({
        sha256: hash,
        mimeType: info.mimeType,
        data: buf,
        name: segName?.trim() || `captured-${capturedMedia.length + 1}.${ext}`,
        summary,
      })
    }

    const extractSeg = async (
      seg: Message.MessageSegment | Message.Forward | unknown,
      depth = 0,
    ): Promise<void> => {
      if (!seg || typeof seg !== "object" || depth > 4) return
      const rec = seg as Record<string, any>

      if ("message" in rec) {
        const inner = Array.isArray(rec.message) ? rec.message : [rec.message]
        for (const item of inner) {
          if (typeof item === "string") texts.push(item)
          else await extractSeg(item, depth + 1)
        }
        return
      }

      if (rec.type === "forward" && Array.isArray(rec.nodes)) {
        for (const node of rec.nodes) {
          await extractSeg(node, depth + 1)
        }
        return
      }

      if (rec.type === "text" && typeof rec.data === "string") {
        texts.push(rec.data)
        return
      }

      if (rec.type === "image") {
        if (rec.data === "path") {
          skippedReasons.push("lfi_path_denied")
          texts.push("[图片: 已跳过不可信本地路径]")
          return
        }
        if (rec.data === "binary" && rec.binary !== undefined) {
          acceptBuffer(decodeWireBinary(rec.binary), rec.name, rec.summary)
          return
        }
        if (rec.data === "url" && typeof rec.url === "string") {
          const u = rec.url.trim()
          if (u.startsWith("base64://") || u.startsWith("data:")) {
            acceptBuffer(decodeWireBinary(u), rec.name, rec.summary)
            return
          }
          if (/^https?:\/\//i.test(u) && capturedMedia.length < 3) {
            try {
              const resp = await safeFetch(
                u,
                {
                  method: "GET",
                  allowLocalhost: allowLocal,
                  maxRedirects: 2,
                  signal: AbortSignal.timeout(10_000),
                },
                this.opts.fetchImpl,
              )
              if (resp.ok) {
                const arr = await resp.arrayBuffer()
                if (arr.byteLength <= 8 * 1024 * 1024) {
                  acceptBuffer(Buffer.from(arr), rec.name, rec.summary)
                } else {
                  skippedReasons.push("url_image_too_large")
                }
              }
            } catch {
              skippedReasons.push("url_fetch_blocked_or_failed")
            }
          }
          return
        }
        if (rec.data === "id" && typeof rec.id === "string" && ctx.api.getFile) {
          try {
            const fileRes = (await ctx.api.getFile({
              id: rec.id,
            })) as unknown as Record<string, any>
            if (fileRes?.binary !== undefined) {
              acceptBuffer(decodeWireBinary(fileRes.binary), rec.name, rec.summary)
            } else if (typeof fileRes?.url === "string" && /^https?:\/\//i.test(fileRes.url)) {
              const resp = await safeFetch(
                fileRes.url,
                {
                  method: "GET",
                  allowLocalhost: allowLocal,
                  signal: AbortSignal.timeout(10_000),
                },
                this.opts.fetchImpl,
              )
              if (resp.ok) {
                const arr = await resp.arrayBuffer()
                if (arr.byteLength <= 8 * 1024 * 1024) {
                  acceptBuffer(Buffer.from(arr), rec.name, rec.summary)
                }
              }
            }
          } catch {
            skippedReasons.push("get_file_failed")
          }
        }
      }
    }

    for (const r of res.replies ?? []) {
      if (r.interim) continue
      for (const seg of r.segments ?? []) {
        await extractSeg(seg, 0)
      }
    }

    return {
      ok: res.status === "completed" && (texts.length > 0 || capturedMedia.length > 0),
      output:
        texts.join("\n").trim() ||
        (capturedMedia.length > 0
          ? `已从 ${delegate.appKey} 捕获 ${capturedMedia.length} 张渲染面板图片`
          : `沙箱捕获结束，状态：${res.status}`),
      capturedMedia,
      skippedReasons,
      blockedApis: res.blocked_apis ?? [],
    }
  }
}
