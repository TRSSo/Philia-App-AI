import type { LlmGateway } from "../llm/gateway.js"
import type { AiSqliteDb } from "../storage/db.js"
import { makeId, sanitizeOutboundText } from "../util.js"

const MAX_TIMEOUT_MS = 2_147_483_647
const STARTUP_GRACE_MS = 10 * 60 * 1000

export type ReminderStatus = "pending" | "fired" | "cancelled" | "expired" | "failed"

export interface ReminderRecord {
  id: string
  scope: string
  scene: "group" | "private"
  targetId: string
  creatorId: string
  message: string
  fireAt: number
  recurrence: string
  personaVoiced: boolean
  status: ReminderStatus
  createdAt: number
  deliveringUntil?: number
  attempts?: number
  lastError?: string
}

interface RawReminderRow {
  id: string
  scope: string
  scene: string
  target_id: string
  creator_id: string
  message: string
  fire_at: number
  recurrence?: string
  persona_voiced?: number
  status: string
  created_at: number
  delivering_until?: number
  attempts?: number
  last_error?: string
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
    recurrence: String(row.recurrence ?? ""),
    personaVoiced: row.persona_voiced === undefined ? true : Boolean(row.persona_voiced),
    status: row.status as ReminderStatus,
    createdAt: row.created_at,
    deliveringUntil: Number(row.delivering_until ?? 0),
    attempts: Number(row.attempts ?? 0),
    lastError: String(row.last_error ?? ""),
  }
}

export function computeNextRecurrenceMs(spec: string, baseNow: number): number | undefined {
  const clean = spec.trim().toLowerCase()
  if (!clean) return undefined

  const intervalMatch = /^interval:(\d+)$/.exec(clean)
  if (intervalMatch) {
    const sec = Math.max(300, Math.min(30 * 86_400, Number(intervalMatch[1])))
    return baseNow + sec * 1000
  }

  const dailyMatch = /^daily@(\d{1,2}):(\d{2})$/.exec(clean)
  if (dailyMatch) {
    const hh = Math.min(23, Math.max(0, Number(dailyMatch[1])))
    const mm = Math.min(59, Math.max(0, Number(dailyMatch[2])))
    const next = new Date(baseNow)
    next.setSeconds(0, 0)
    next.setHours(hh, mm, 0, 0)
    if (next.getTime() <= baseNow + 1000) {
      next.setDate(next.getDate() + 1)
    }
    return next.getTime()
  }

  const weeklyMatch = /^weekly@([1-7]),(\d{1,2}):(\d{2})$/.exec(clean)
  if (weeklyMatch) {
    const targetWeekday = Number(weeklyMatch[1]) % 7
    const hh = Math.min(23, Math.max(0, Number(weeklyMatch[2])))
    const mm = Math.min(59, Math.max(0, Number(weeklyMatch[3])))
    const next = new Date(baseNow)
    next.setHours(hh, mm, 0, 0)
    let diff = (targetWeekday - next.getDay() + 7) % 7
    if (diff === 0 && next.getTime() <= baseNow + 1000) {
      diff = 7
    }
    next.setDate(next.getDate() + diff)
    return next.getTime()
  }

  return undefined
}

export function preservesDigitFidelity(original: string, rewritten: string): boolean {
  const digits = original.match(/\d+(?:[.:/-]\d+)*/g) ?? []
  for (const token of digits) {
    if (!rewritten.includes(token)) return false
  }
  return true
}

export async function formatPersonaVoicedReminder(opts: {
  message: string
  personaName: string
  personaTagline?: string
  delayed: boolean
  gateway?: LlmGateway
  timeoutMs?: number
}): Promise<string> {
  const staticFallback = `${opts.delayed ? "⏰ [补发定时提醒] " : "⏰ [定时提醒] "}${opts.message}`
  if (!opts.gateway) return staticFallback

  try {
    const timeoutMs = opts.timeoutMs ?? 4000
    const timeoutPromise = new Promise<null>(resolve => setTimeout(() => resolve(null), timeoutMs))
    const llmPromise = opts.gateway.complete({
      tier: "auxiliary",
      lane: "interactive",
      reasoningEffort: "off",
      maxOutputTokens: 120,
      temperature: 0.5,
      systemPrompt: `你是${opts.personaName}${opts.personaTagline ? `（${opts.personaTagline}）` : ""}。请把用户的定时提醒事项改写为一句自然、符合你说话风格但毫不拖泥带水的即时提醒（60字以内）。铁律：原提醒中的所有数字、时间、金额、编号与核心事项必须一字不差原样保留！`,
      messages: [
        {
          role: "user",
          content: `${opts.delayed ? "（系统重启补发）" : ""}提醒事项：${opts.message}`,
        },
      ],
    })

    const res = await Promise.race([llmPromise, timeoutPromise])
    if (!res || res.finishReason === "length" || !res.text.trim()) {
      return staticFallback
    }
    const clean = sanitizeOutboundText(res.text.trim().replace(/^["'“”]|["'“”]$/g, ""))
    if (!clean || !preservesDigitFidelity(opts.message, clean)) {
      return staticFallback
    }
    return `⏰ ${clean}`
  } catch {
    return staticFallback
  }
}

export function isWithinQuietHours(
  now = Date.now(),
  quietStartHour = 23,
  quietEndHour = 8,
): boolean {
  const h = new Date(now).getHours()
  if (quietStartHour === quietEndHour) return false
  if (quietStartHour > quietEndHour) {
    return h >= quietStartHour || h < quietEndHour
  }
  return h >= quietStartHour && h < quietEndHour
}

export interface ProactivePrefRecord {
  scope: string
  userId: string
  enabled: boolean
  quietStartHour: number
  quietEndHour: number
  lastProactiveAt: number
  updatedAt: number
}

export class ProactivePrefsStore {
  constructor(private readonly sqlite: AiSqliteDb) {}

  get(scope: string, userId: string): ProactivePrefRecord {
    const row = this.sqlite.db
      .prepare("SELECT * FROM proactive_prefs WHERE scope = ? AND user_id = ?")
      .get(scope, userId) as Record<string, any> | undefined
    if (!row) {
      return {
        scope,
        userId,
        enabled: false,
        quietStartHour: 23,
        quietEndHour: 8,
        lastProactiveAt: 0,
        updatedAt: 0,
      }
    }
    return {
      scope: String(row.scope),
      userId: String(row.user_id),
      enabled: Boolean(row.enabled),
      quietStartHour: Number(row.quiet_start_hour ?? 23),
      quietEndHour: Number(row.quiet_end_hour ?? 8),
      lastProactiveAt: Number(row.last_proactive_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    }
  }

  setOptIn(input: {
    scope: string
    userId: string
    enabled: boolean
    quietStartHour?: number
    quietEndHour?: number
    now?: number
  }): ProactivePrefRecord {
    const now = input.now ?? Date.now()
    const cur = this.get(input.scope, input.userId)
    const qs = Math.max(0, Math.min(23, Math.trunc(input.quietStartHour ?? cur.quietStartHour)))
    const qe = Math.max(0, Math.min(23, Math.trunc(input.quietEndHour ?? cur.quietEndHour)))
    this.sqlite.db
      .prepare(
        `INSERT INTO proactive_prefs (
          scope, user_id, enabled, quiet_start_hour, quiet_end_hour, last_proactive_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope, user_id) DO UPDATE SET
          enabled = excluded.enabled,
          quiet_start_hour = excluded.quiet_start_hour,
          quiet_end_hour = excluded.quiet_end_hour,
          updated_at = excluded.updated_at`,
      )
      .run(input.scope, input.userId, input.enabled ? 1 : 0, qs, qe, cur.lastProactiveAt, now)
    return this.get(input.scope, input.userId)
  }

  canSendProactiveNow(scope: string, userId: string, now = Date.now()): boolean {
    const pref = this.get(scope, userId)
    if (!pref.enabled) return false
    if (isWithinQuietHours(now, pref.quietStartHour, pref.quietEndHour)) return false
    if (pref.lastProactiveAt > 0 && now - pref.lastProactiveAt < 6 * 3_600_000) return false
    return true
  }
}

export class ReminderScheduler {
  private timer?: ReturnType<typeof setTimeout>
  private closed = false
  private dispatcher?: (rec: ReminderRecord, delayed: boolean) => Promise<void>
  private isGroupMuted?: (groupId: string) => boolean

  readonly maxActivePerUser: number
  readonly maxActivePerGroup: number
  readonly leaseMs: number
  readonly retryBaseMs: number
  readonly maxAttempts: number

  constructor(
    private readonly sqlite: AiSqliteDb,
    opts: {
      maxActivePerUser?: number
      maxActivePerGroup?: number
      leaseMs?: number
      retryBaseMs?: number
      maxAttempts?: number
      isGroupMuted?: (groupId: string) => boolean
      dispatcher?: (rec: ReminderRecord, delayed: boolean) => Promise<void>
    } = {},
  ) {
    this.maxActivePerUser = opts.maxActivePerUser ?? 5
    this.maxActivePerGroup = opts.maxActivePerGroup ?? 20
    this.leaseMs = Math.max(100, opts.leaseMs ?? 60_000)
    this.retryBaseMs = Math.max(100, opts.retryBaseMs ?? 15_000)
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? 8)
    this.isGroupMuted = opts.isGroupMuted
    this.dispatcher = opts.dispatcher
    this.ensureSchema()
  }

  private ensureSchema(): void {
    const cols = this.sqlite.db.prepare("PRAGMA table_info(reminders)").all() as Array<{
      name?: string
    }>
    const names = new Set(cols.map(c => String(c.name ?? "")))
    if (!names.has("delivering_until")) {
      this.sqlite.db.exec(
        "ALTER TABLE reminders ADD COLUMN delivering_until INTEGER NOT NULL DEFAULT 0",
      )
    }
    if (!names.has("attempts")) {
      this.sqlite.db.exec("ALTER TABLE reminders ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0")
    }
    if (!names.has("last_error")) {
      this.sqlite.db.exec("ALTER TABLE reminders ADD COLUMN last_error TEXT NOT NULL DEFAULT ''")
    }
  }

  bindDispatcher(fn: (rec: ReminderRecord, delayed: boolean) => Promise<void>): void {
    this.dispatcher = fn
    this.recoverAndRearm()
  }

  recoverAndRearm(now = Date.now()): void {
    if (this.closed) return
    const staleCutoff = now - STARTUP_GRACE_MS
    const staleRecurring = this.sqlite.db
      .prepare(
        "SELECT * FROM reminders WHERE status = 'pending' AND recurrence != '' AND fire_at < ? AND attempts = 0",
      )
      .all(staleCutoff) as unknown as RawReminderRow[]
    for (const r of staleRecurring) {
      const nextFire = computeNextRecurrenceMs(String(r.recurrence ?? ""), now)
      if (nextFire) {
        this.sqlite.db
          .prepare("UPDATE reminders SET fire_at = ?, delivering_until = 0 WHERE id = ?")
          .run(Math.trunc(nextFire), r.id)
      }
    }

    this.sqlite.db
      .prepare(
        "UPDATE reminders SET status = 'expired' WHERE status = 'pending' AND recurrence = '' AND fire_at < ? AND attempts = 0",
      )
      .run(staleCutoff)
    this.rearm(now)
  }

  create(input: {
    scene: "group" | "private"
    targetId: string
    creatorId: string
    message: string
    fireAt?: number
    recurrence?: string
    personaVoiced?: boolean
    now?: number
  }): ReminderRecord {
    const now = input.now ?? Date.now()
    const cleanMsg = sanitizeOutboundText(input.message.trim()).slice(0, 300)
    if (!cleanMsg) {
      throw new Error("REMINDER_EMPTY_MESSAGE: 提醒内容不能为空")
    }

    const recurrence = (input.recurrence ?? "").trim()
    let resolvedFireAt = input.fireAt
    if (recurrence) {
      const nextFromSpec = computeNextRecurrenceMs(recurrence, now)
      if (!nextFromSpec) {
        throw new Error(
          "REMINDER_INVALID_RECURRENCE: 周期格式仅支持 daily@HH:MM、weekly@1..7,HH:MM 或 interval:<秒数>=300>",
        )
      }
      if (!Number.isFinite(resolvedFireAt)) {
        resolvedFireAt = nextFromSpec
      }
    }

    if (
      resolvedFireAt === undefined ||
      !Number.isFinite(resolvedFireAt) ||
      resolvedFireAt < now + 5_000
    ) {
      throw new Error("REMINDER_TOO_SOON: 提醒触发时间必须至少晚于当前时间 5 秒")
    }
    if (resolvedFireAt > now + 365 * 86_400_000) {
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
          id, scope, scene, target_id, creator_id, message, fire_at,
          recurrence, persona_voiced, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        id,
        scope,
        input.scene,
        input.targetId,
        input.creatorId,
        cleanMsg,
        Math.trunc(resolvedFireAt),
        recurrence,
        input.personaVoiced === false ? 0 : 1,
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
    opts: {
      callerId?: string
      isAdmin?: boolean
      callerScope?: string
      isGlobalAdmin?: boolean
    } = {},
  ): { ok: boolean; error?: string } {
    const rec = this.getById(id)
    if (!rec) return { ok: false, error: "REMINDER_NOT_FOUND" }
    const isCreator = Boolean(opts.callerId && rec.creatorId === opts.callerId)
    const isGlobalAdmin = Boolean(opts.isGlobalAdmin)
    const isSameScopeAdmin = Boolean(
      opts.isAdmin && opts.callerScope && rec.scope === opts.callerScope,
    )
    const isLegacyAdmin = Boolean(opts.isAdmin && opts.callerScope === undefined)
    if (!isGlobalAdmin && !isLegacyAdmin && !isCreator && !isSameScopeAdmin) {
      return {
        ok: false,
        error: "REMINDER_FORBIDDEN: 仅创建者、全局管理员或同会话管理员可取消该提醒",
      }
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
      .prepare(
        "SELECT * FROM reminders WHERE status = 'pending' ORDER BY MAX(fire_at, delivering_until) ASC LIMIT 1",
      )
      .get() as RawReminderRow | undefined
    if (!nextRow) return

    const nextDue = Math.max(Number(nextRow.fire_at), Number(nextRow.delivering_until ?? 0))
    const rawDelay = nextDue - now
    const clampedDelay = Math.min(Math.max(1, rawDelay), MAX_TIMEOUT_MS)
    this.timer = setTimeout(() => {
      void this.tick()
    }, clampedDelay)
    this.timer.unref?.()
  }

  async tick(now = Date.now()): Promise<number> {
    if (this.closed || !this.dispatcher) return 0
    const dueRows = this.sqlite.db
      .prepare(
        "SELECT * FROM reminders WHERE status = 'pending' AND fire_at <= ? AND delivering_until <= ? ORDER BY fire_at ASC LIMIT 25",
      )
      .all(now, now) as unknown as RawReminderRow[]

    let firedCount = 0
    for (const row of dueRows) {
      const rec = toReminder(row)
      const nextRecurringAt = rec.recurrence
        ? computeNextRecurrenceMs(rec.recurrence, Math.max(now, rec.fireAt))
        : undefined

      if (rec.scene === "group" && this.isGroupMuted?.(rec.targetId)) {
        if (nextRecurringAt) {
          this.sqlite.db
            .prepare(
              "UPDATE reminders SET fire_at = ?, delivering_until = 0, attempts = 0, last_error = '' WHERE id = ? AND status = 'pending'",
            )
            .run(Math.trunc(nextRecurringAt), rec.id)
        } else {
          this.sqlite.db
            .prepare(
              "UPDATE reminders SET status = 'expired', delivering_until = 0 WHERE id = ? AND status = 'pending'",
            )
            .run(rec.id)
        }
        continue
      }

      const leaseUntil = now + this.leaseMs
      const claim = this.sqlite.db
        .prepare(
          "UPDATE reminders SET delivering_until = ? WHERE id = ? AND status = 'pending' AND delivering_until <= ?",
        )
        .run(Math.trunc(leaseUntil), rec.id, now)
      if (Number(claim.changes) !== 1) continue

      const delayed = now - rec.fireAt > 60_000
      try {
        await this.dispatcher(
          {
            ...rec,
            message: sanitizeOutboundText(rec.message),
          },
          delayed,
        )
        if (nextRecurringAt) {
          this.sqlite.db
            .prepare(
              "UPDATE reminders SET fire_at = ?, delivering_until = 0, attempts = 0, last_error = '' WHERE id = ? AND status = 'pending'",
            )
            .run(Math.trunc(nextRecurringAt), rec.id)
        } else {
          this.sqlite.db
            .prepare(
              "UPDATE reminders SET status = 'fired', delivering_until = 0, attempts = 0, last_error = '' WHERE id = ? AND status = 'pending'",
            )
            .run(rec.id)
        }
        firedCount++
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const nextAttempts = Number(rec.attempts ?? 0) + 1
        console.warn(
          `[Philia-App-AI] reminder delivery failed (${rec.id}, attempt ${nextAttempts}/${this.maxAttempts}): ${message}`,
        )
        if (nextAttempts >= this.maxAttempts) {
          if (nextRecurringAt) {
            this.sqlite.db
              .prepare(
                "UPDATE reminders SET fire_at = ?, delivering_until = 0, attempts = 0, last_error = ? WHERE id = ? AND status = 'pending'",
              )
              .run(Math.trunc(nextRecurringAt), message.slice(0, 500), rec.id)
          } else {
            this.sqlite.db
              .prepare(
                "UPDATE reminders SET status = 'failed', delivering_until = 0, attempts = ?, last_error = ? WHERE id = ? AND status = 'pending'",
              )
              .run(nextAttempts, message.slice(0, 500), rec.id)
          }
        } else {
          const backoffMs = Math.min(30 * 60_000, this.retryBaseMs * 2 ** (nextAttempts - 1))
          this.sqlite.db
            .prepare(
              "UPDATE reminders SET delivering_until = ?, attempts = ?, last_error = ? WHERE id = ? AND status = 'pending'",
            )
            .run(Math.trunc(now + backoffMs), nextAttempts, message.slice(0, 500), rec.id)
        }
      }
    }

    this.rearm(now)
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
