import type { AiSqliteDb } from "../storage/db.js"

export interface GroupLoggedMessage {
  id: number
  groupId: string
  messageId: string
  userId: string
  userName: string
  isBot: boolean
  text: string
  ts: number
}

export class GroupMessageLogStore {
  private writeCounter = 0

  constructor(
    private readonly sqlite: AiSqliteDb,
    private readonly maxMessagesPerGroup = 300,
    private readonly retentionMs = 24 * 3_600_000,
  ) {}

  append(input: {
    groupId: string
    messageId: string
    userId: string
    userName?: string
    isBot?: boolean
    text: string
    ts?: number
  }): void {
    const trimmed = input.text.trim()
    if (!trimmed) return
    const now = input.ts ?? Date.now()

    this.sqlite.db
      .prepare(
        `INSERT INTO group_message_log (
          group_id, message_id, user_id, user_name, is_bot, text, ts
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.groupId,
        input.messageId || `m_${now}`,
        input.userId,
        (input.userName ?? "").trim(),
        input.isBot ? 1 : 0,
        trimmed.slice(0, 800),
        now,
      )

    this.writeCounter++
    if (this.writeCounter % 20 === 0) {
      this.pruneGroup(input.groupId, now)
    }
  }

  pruneGroup(groupId: string, now = Date.now()): void {
    const cutoff = now - this.retentionMs
    this.sqlite.db
      .prepare("DELETE FROM group_message_log WHERE group_id = ? AND ts < ?")
      .run(groupId, cutoff)

    this.sqlite.db
      .prepare(
        `DELETE FROM group_message_log
          WHERE group_id = ?
            AND id NOT IN (
              SELECT id FROM group_message_log
               WHERE group_id = ?
               ORDER BY ts DESC, id DESC
               LIMIT ?
            )`,
      )
      .run(groupId, groupId, this.maxMessagesPerGroup)
  }

  listRecent(
    groupId: string,
    opts: { limit?: number; onlyHuman?: boolean; sinceTs?: number } = {},
  ): GroupLoggedMessage[] {
    const limit = Math.max(1, Math.min(this.maxMessagesPerGroup, opts.limit ?? 80))
    const clauses = ["group_id = ?"]
    const params: Array<string | number> = [groupId]
    if (opts.onlyHuman) {
      clauses.push("is_bot = 0")
    }
    if (typeof opts.sinceTs === "number") {
      clauses.push("ts >= ?")
      params.push(opts.sinceTs)
    }
    const rows = this.sqlite.db
      .prepare(
        `SELECT * FROM group_message_log
          WHERE ${clauses.join(" AND ")}
          ORDER BY ts DESC, id DESC
          LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, any>>

    return rows.reverse().map(r => ({
      id: Number(r.id),
      groupId: String(r.group_id),
      messageId: String(r.message_id),
      userId: String(r.user_id),
      userName: String(r.user_name ?? ""),
      isBot: Boolean(r.is_bot),
      text: String(r.text ?? ""),
      ts: Number(r.ts ?? 0),
    }))
  }
}
