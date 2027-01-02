import type { AiSqliteDb } from "../storage/db.js"
import { makeId, sha256Hex } from "../util.js"
import {
  type ApprovalRecord,
  type ExecutionSecurityContext,
  normalizeRole,
  type RoleLevel,
  roleRank,
  type SideEffectLevel,
} from "./types.js"

function canonicalJson(val: unknown): string {
  if (!val || typeof val !== "object") return JSON.stringify(val ?? null)
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(",")}]`
  const entries = Object.keys(val as Record<string, unknown>)
    .sort()
    .map(k => `${JSON.stringify(k)}:${canonicalJson((val as Record<string, unknown>)[k])}`)
  return `{${entries.join(",")}}`
}

export function computeApprovalPayloadHash(
  capabilityId: string,
  args: Record<string, unknown>,
  scope: string,
): string {
  return sha256Hex(canonicalJson({ capabilityId, args, scope }))
}

export interface NoticePublisherLike {
  publish(opts: {
    id?: string
    name: string
    desc: string
    kind?: "confirm"
    payload?: { kind: "confirm"; confirmLabel?: string }
    priority?: "normal" | "urgent"
    expiresAt?: number
    dismissible?: boolean
    handle?: (data?: string) => void | string | Promise<void | string>
  }): string
  cancel(id: string, message?: string): boolean
}

interface RawApprovalRow {
  id: string
  notice_id: string | null
  scope: string
  capability_id: string
  args_json: string
  payload_hash: string
  requester_id: string
  required_role: string
  reason: string
  status: string
  created_at: number
  expires_at: number
  resolved_by: string | null
  resolved_at: number | null
}

function toApproval(row: RawApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    noticeId: row.notice_id ?? undefined,
    scope: row.scope,
    capabilityId: row.capability_id,
    argsJson: row.args_json,
    payloadHash: row.payload_hash,
    requesterId: row.requester_id,
    requiredRole: normalizeRole(row.required_role),
    reason: row.reason,
    status: row.status as ApprovalRecord["status"],
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    resolvedBy: row.resolved_by ?? undefined,
    resolvedAt: row.resolved_at ?? undefined,
  }
}

export type GateDecision =
  | { status: "allow" }
  | { status: "deny"; code: string; message: string }
  | { status: "pending_approval"; approval: ApprovalRecord; message: string }

export class DualGateSecurityManager {
  private noticePublisher?: NoticePublisherLike
  private onApprovedExecute?: (approval: ApprovalRecord) => Promise<void>

  constructor(
    private readonly sqlite: AiSqliteDb,
    opts: {
      noticePublisher?: NoticePublisherLike
      onApprovedExecute?: (approval: ApprovalRecord) => Promise<void>
    } = {},
  ) {
    this.noticePublisher = opts.noticePublisher
    this.onApprovedExecute = opts.onApprovedExecute
  }

  bindNoticePublisher(publisher?: NoticePublisherLike): void {
    this.noticePublisher = publisher
  }

  bindApprovalExecutor(fn: (approval: ApprovalRecord) => Promise<void>): void {
    this.onApprovedExecute = fn
  }

  canDiscover(
    ctx: Pick<ExecutionSecurityContext, "callerRole" | "enabledDelegates">,
    target: { id: string; requiredRole: RoleLevel; delegateId?: string },
  ): boolean {
    if (roleRank(ctx.callerRole) < roleRank(target.requiredRole)) {
      return false
    }
    if (
      target.delegateId &&
      ctx.enabledDelegates &&
      !ctx.enabledDelegates.includes("*") &&
      !ctx.enabledDelegates.includes(target.delegateId)
    ) {
      return false
    }
    return true
  }

  evaluateExecution(
    ctx: ExecutionSecurityContext,
    target: {
      capabilityId: string
      args: Record<string, unknown>
      requiredRole: RoleLevel
      sideEffects: SideEffectLevel
      requiresApproval?: boolean
      delegateId?: string
    },
    now = Date.now(),
  ): GateDecision {
    if (roleRank(ctx.callerRole) < roleRank(target.requiredRole)) {
      return {
        status: "deny",
        code: "RBAC_ROLE_DENIED",
        message: `权限不足：能力 ${target.capabilityId} 需要 ${target.requiredRole} 角色（当前为 ${ctx.callerRole}）`,
      }
    }

    if (
      target.delegateId &&
      ctx.enabledDelegates &&
      !ctx.enabledDelegates.includes("*") &&
      !ctx.enabledDelegates.includes(target.delegateId)
    ) {
      return {
        status: "deny",
        code: "GROUP_POLICY_BLOCKED",
        message: `当前群策略未启用委派域 ${target.delegateId}`,
      }
    }

    const scope =
      ctx.scene === "group" && ctx.groupId ? `group:${ctx.groupId}` : `private:${ctx.userId}`
    const payloadHash = computeApprovalPayloadHash(target.capabilityId, target.args, scope)

    if (ctx.approvedId) {
      const existing = this.getApproval(ctx.approvedId, now)
      if (!existing) {
        return {
          status: "deny",
          code: "APPROVAL_NOT_FOUND",
          message: "审批单不存在",
        }
      }
      if (existing.status !== "approved") {
        return {
          status: "deny",
          code: existing.status === "executed" ? "APPROVAL_ALREADY_USED" : "APPROVAL_NOT_APPROVED",
          message:
            existing.status === "executed"
              ? "该审批单已被消费执行，禁止重复重放"
              : `审批单当前状态为 ${existing.status}`,
        }
      }
      if (existing.payloadHash !== payloadHash) {
        return {
          status: "deny",
          code: "APPROVAL_PAYLOAD_MISMATCH",
          message: "审批参数哈希不匹配，拒绝执行被篡改的参数（防 TOCTOU）",
        }
      }
      const consumed = this.sqlite.db
        .prepare("UPDATE approvals SET status = 'executed' WHERE id = ? AND status = 'approved'")
        .run(existing.id)
      if (Number(consumed.changes) !== 1) {
        return {
          status: "deny",
          code: "APPROVAL_ALREADY_USED",
          message: "该审批单已被消费执行，禁止重复重放",
        }
      }
      return { status: "allow" }
    }

    const needsHitl =
      Boolean(target.requiresApproval) ||
      target.sideEffects === "destructive" ||
      (ctx.tainted && target.sideEffects !== "read_only")

    if (!needsHitl) {
      return { status: "allow" }
    }

    const reason =
      target.sideEffects === "destructive"
        ? "高危破坏性操作需人工确认"
        : ctx.tainted
          ? "当前会话包含未授信外部上下文，副作用工具调用已升级为人工确认"
          : "该能力要求人工审批"

    const approval = this.createPendingApproval({
      scope,
      capabilityId: target.capabilityId,
      args: target.args,
      payloadHash,
      requesterId: ctx.userId,
      requiredRole: target.requiredRole === "owner" ? "owner" : "admin",
      reason,
      now,
    })

    return {
      status: "pending_approval",
      approval,
      message: `操作已挂起等待确认（单号 ${approval.id}）：${reason}。管理员可在 WebUI 审批或发送 /approve ${approval.id}`,
    }
  }

  createPendingApproval(input: {
    scope: string
    capabilityId: string
    args: Record<string, unknown>
    payloadHash: string
    requesterId: string
    requiredRole: RoleLevel
    reason: string
    ttlMs?: number
    now?: number
  }): ApprovalRecord {
    const id = makeId("apr")
    const now = input.now ?? Date.now()
    const expiresAt = now + (input.ttlMs ?? 10 * 60 * 1000)
    const argsJson = canonicalJson(input.args)

    let noticeId: string | undefined
    if (this.noticePublisher) {
      noticeId = this.noticePublisher.publish({
        name: `AI 高敏操作审批 (${id})`,
        desc: `[${input.scope}] 请求调用 ${input.capabilityId}，原因：${input.reason}。参数摘要：${argsJson.slice(0, 240)}`,
        kind: "confirm",
        payload: { kind: "confirm", confirmLabel: "批准执行" },
        priority: "urgent",
        expiresAt,
        dismissible: true,
        handle: async () => {
          await this.resolveApproval({
            id,
            approve: true,
            resolverId: "webui_notice_admin",
            resolverRole: "owner",
            fromNoticeCallback: true,
          })
          return `已批准 ${id}`
        },
      })
    }

    this.sqlite.db
      .prepare(
        `INSERT INTO approvals (
          id, notice_id, scope, capability_id, args_json, payload_hash,
          requester_id, required_role, reason, status, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        id,
        noticeId ?? null,
        input.scope,
        input.capabilityId,
        argsJson,
        input.payloadHash,
        input.requesterId,
        input.requiredRole,
        input.reason,
        now,
        expiresAt,
      )

    return this.getApproval(id, now)!
  }

  getApproval(id: string, now = Date.now()): ApprovalRecord | undefined {
    const row = this.sqlite.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as
      | RawApprovalRow
      | undefined
    if (!row) return undefined
    if (row.status === "pending" && now >= row.expires_at) {
      this.sqlite.db.prepare("UPDATE approvals SET status = 'expired' WHERE id = ?").run(id)
      row.status = "expired"
    }
    return toApproval(row)
  }

  async resolveApproval(opts: {
    id: string
    approve: boolean
    resolverId: string
    resolverRole: RoleLevel
    callerScope?: string
    isGlobalAdmin?: boolean
    fromNoticeCallback?: boolean
    now?: number
  }): Promise<{ ok: boolean; error?: string; approval?: ApprovalRecord }> {
    const now = opts.now ?? Date.now()
    const current = this.getApproval(opts.id, now)
    if (!current) return { ok: false, error: "APPROVAL_NOT_FOUND" }
    if (current.status !== "pending") {
      return {
        ok: false,
        error: `APPROVAL_ALREADY_${current.status.toUpperCase()}`,
        approval: current,
      }
    }
    if (opts.callerScope && !opts.isGlobalAdmin && current.scope !== opts.callerScope) {
      return { ok: false, error: "APPROVAL_SCOPE_DENIED" }
    }
    if (roleRank(opts.resolverRole) < roleRank(current.requiredRole)) {
      return { ok: false, error: "APPROVAL_ROLE_DENIED" }
    }

    const nextStatus = opts.approve ? "approved" : "rejected"
    this.sqlite.db
      .prepare("UPDATE approvals SET status = ?, resolved_by = ?, resolved_at = ? WHERE id = ?")
      .run(nextStatus, opts.resolverId, now, opts.id)

    if (!opts.fromNoticeCallback && current.noticeId && this.noticePublisher) {
      this.noticePublisher.cancel(current.noticeId, `已由 ${opts.resolverId} 处理 (${nextStatus})`)
    }

    const updated = this.getApproval(opts.id, now)!
    if (opts.approve && this.onApprovedExecute) {
      await this.onApprovedExecute(updated)
    }
    return { ok: true, approval: updated }
  }

  listApprovals(filter: { status?: string; limit?: number } = {}): ApprovalRecord[] {
    const now = Date.now()
    this.sqlite.db
      .prepare(
        "UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?",
      )
      .run(now)
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100))
    const rows = filter.status
      ? (this.sqlite.db
          .prepare("SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?")
          .all(filter.status, limit) as unknown as RawApprovalRow[])
      : (this.sqlite.db
          .prepare("SELECT * FROM approvals ORDER BY created_at DESC LIMIT ?")
          .all(limit) as unknown as RawApprovalRow[])
    return rows.map(toApproval)
  }
}
