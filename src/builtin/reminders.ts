import type { AiSqliteDb } from "../storage/db.js"
import { makeId, sanitizeOutboundText } from "../util.js"

const MAX_TIMEOUT_MS = 2_147_483_647
const STARTUP_GRACE_MS = 10 * 60 * 1000

export type ReminderStatus = "pending" | "fired" | "cancelled" | "expired"

export interface ReminderRecord {
  id: string
  scope: string
  scene: "group" | "private"
  targetId: string
  creatorId: string
  message: string
  fireAt: number
  status: ReminderStatus
  createdAt: number
}

interface RawReminderRow {
  id: string
  scope: string
  scene: string
  target_id: string
  creator_id: string
  message: string
  fire_at: number
  status: string
  created_at: number
}

function toReminder(row: RawReminderRow): ReminderRecord {
  return {
    id: row.id,
    scope: row.scope,
    scene: row.scene === "group" ? "group" : "private",
    targetId: row.target_id,
    creatorId: row.creator_id,
    message: row.message,
    fireAt: row.fire_at,
    status: row.status as ReminderStatus,
    createdAt: row.created_at,
  }
}

export class ReminderScheduler {
  private timer?: ReturnType<typeof setTimeout>
  private closed = false
  private dispatcher?: (rec: ReminderRecord, delayed: boolean) => Promise<void>
  private isGroupMuted?: (groupId: string) => boolean

  readonly maxActivePerUser: number
  readonly maxActivePerGroup: number

  constructor(
    private readonly sqlite: AiSqliteDb,
    opts: {
      maxActivePerUser?: number
      maxActivePerGroup?: number
      isGroupMuted?: (groupId: string) => boolean
      dispatcher?: (rec: ReminderRecord, delayed: boolean) => Promise<void>
    } = {},
  ) {
    this.maxActivePerUser = opts.maxActivePerUser ?? 5
    this.maxActivePerGroup = opts.maxActivePerGroup ?? 20
    this.isGroupMuted = opts.isGroupMuted
    this.dispatcher = opts.dispatcher
  }

  bindDispatcher(fn: (rec: ReminderRecord, delayed: boolean) => Promise<void>): void {
    this.dispatcher = fn
    this.recoverAndRearm()
  }

  recoverAndRearm(now = Date.now()): void {
    if (this.closed) return
    const staleCutoff = now - STARTUP_GRACE_MS
    this.sqlite.db
      .prepare("UPDATE reminders SET status = 'expired' WHERE status = 'pending' AND fire_at < ?")
      .run(staleCutoff)
    this.rearm(now)
  }

  create(input: {
    scene: "group" | "private"
    targetId: string
    creatorId: string
    message: string
    fireAt: number
    now?: number
  }): ReminderRecord {
    const now = input.now ?? Date.now()
    const cleanMsg = sanitizeOutboundText(input.message.trim()).slice(0, 300)
    if (!cleanMsg) {
      throw new Error("REMINDER_EMPTY_MESSAGE: 提醒内容不能为空")
    }
    if (!Number.isFinite(input.fireAt) || input.fireAt < now + 5_000) {
      throw new Error("REMINDER_TOO_SOON: 提醒触发时间必须至少晚于当前时间 5 秒")
    }
    if (input.fireAt > now + 365 * 86_400_000) {
      throw new Error("REMINDER_TOO_FAR: 提醒触发时间不能超过 365 天")
    }

    const userCountRow = this.sqlite.db
      .prepare("SELECT COUNT(*) AS cnt FROM reminders WHERE creator_id = ? AND status = 'pending'")
      .get(input.creatorId) as { cnt: number } | undefined
    if (Number(userCountRow?.cnt ?? 0) >= this.maxActivePerUser) {
      throw new Error(
        `REMINDER_USER_QUOTA_EXCEEDED: 每位用户最多同时保留 ${this.maxActivePerUser} 条待触发提醒`,
      )
    }

    if (input.scene === "group") {
      const grpCountRow = this.sqlite.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM reminders WHERE scene = 'group' AND target_id = ? AND status = 'pending'",
        )
        .get(input.targetId) as { cnt: number } | undefined
      if (Number(grpCountRow?.cnt ?? 0) >= this.maxActivePerGroup) {
        throw new Error(
          `REMINDER_GROUP_QUOTA_EXCEEDED: 单群最多同时保留 ${this.maxActivePerGroup} 条待触发提醒`,
        )
      }
    }

    const id = makeId("rmd")
    const scope = input.scene === "group" ? `group:${input.targetId}` : `private:${input.creatorId}`
    this.sqlite.db
      .prepare(
        `INSERT INTO reminders (
          id, scope, scene, target_id, creator_id, message, fire_at, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        id,
        scope,
        input.scene,
        input.targetId,
        input.creatorId,
        cleanMsg,
        Math.trunc(input.fireAt),
        now,
      )

    this.rearm()
    return this.getById(id)!
  }

  getById(id: string): ReminderRecord | undefined {
    const row = this.sqlite.db.prepare("SELECT * FROM reminders WHERE id = ?").get(id) as
      | RawReminderRow
      | undefined
    return row ? toReminder(row) : undefined
  }

  list(
    filter: { scope?: string; status?: string; creatorId?: string; limit?: number } = {},
  ): ReminderRecord[] {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (filter.scope) {
      clauses.push("scope = ?")
      params.push(filter.scope)
    }
    if (filter.status) {
      clauses.push("status = ?")
      params.push(filter.status)
    }
    if (filter.creatorId) {
      clauses.push("creator_id = ?")
      params.push(filter.creatorId)
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100))
    const rows = this.sqlite.db
      .prepare(`SELECT * FROM reminders ${whereSql} ORDER BY fire_at ASC LIMIT ?`)
      .all(...params, limit) as unknown as RawReminderRow[]
    return rows.map(toReminder)
  }

  cancel(
    id: string,
    opts: { callerId?: string; isAdmin?: boolean } = {},
  ): { ok: boolean; error?: string } {
    const rec = this.getById(id)
    if (!rec) return { ok: false, error: "REMINDER_NOT_FOUND" }
    if (!opts.isAdmin && opts.callerId && rec.creatorId !== opts.callerId) {
      return { ok: false, error: "REMINDER_FORBIDDEN: 仅创建者或管理员可取消该提醒" }
    }
    const res = this.sqlite.db
      .prepare("UPDATE reminders SET status = 'cancelled' WHERE id = ? AND status = 'pending'")
      .run(id)
    this.rearm()
    return { ok: Number(res.changes) > 0 }
  }

  delete(id: string): boolean {
    const res = this.sqlite.db.prepare("DELETE FROM reminders WHERE id = ?").run(id)
    this.rearm()
    return Number(res.changes) > 0
  }

  countPending(): number {
    const row = this.sqlite.db
      .prepare("SELECT COUNT(*) AS cnt FROM reminders WHERE status = 'pending'")
      .get() as { cnt: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  private rearm(now = Date.now()): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.closed) return

    const nextRow = this.sqlite.db
      .prepare("SELECT * FROM reminders WHERE status = 'pending' ORDER BY fire_at ASC LIMIT 1")
      .get() as RawReminderRow | undefined
    if (!nextRow) return

    const rawDelay = nextRow.fire_at - now
    const clampedDelay = Math.min(Math.max(1, rawDelay), MAX_TIMEOUT_MS)
    this.timer = setTimeout(() => {
      void this.tick()
    }, clampedDelay)
    this.timer.unref?.()
  }

  async tick(now = Date.now()): Promise<number> {
    if (this.closed) return 0
    const dueRows = this.sqlite.db
      .prepare(
        "SELECT * FROM reminders WHERE status = 'pending' AND fire_at <= ? ORDER BY fire_at ASC LIMIT 25",
      )
      .all(now) as unknown as RawReminderRow[]

    let firedCount = 0
    for (const row of dueRows) {
      const rec = toReminder(row)
      if (rec.scene === "group" && this.isGroupMuted?.(rec.targetId)) {
        this.sqlite.db
          .prepare("UPDATE reminders SET status = 'expired' WHERE id = ? AND status = 'pending'")
          .run(rec.id)
        continue
      }
      const claim = this.sqlite.db
        .prepare("UPDATE reminders SET status = 'fired' WHERE id = ? AND status = 'pending'")
        .run(rec.id)
      if (Number(claim.changes) !== 1) continue

      firedCount++
      const delayed = now - rec.fireAt > 60_000
      if (this.dispatcher) {
        await this.dispatcher(
          {
            ...rec,
            message: sanitizeOutboundText(rec.message),
          },
          delayed,
        ).catch(() => {})
      }
    }

    this.rearm()
    return firedCount
  }

  close(): void {
    this.closed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }
}
