import type { LlmGateway } from "../llm/gateway.js"
import type { ChatMessage } from "../llm/types.js"
import type { AiSqliteDb } from "./db.js"

export interface SessionMessageRecord {
  id: number
  sessionKey: string
  role: "user" | "assistant"
  senderId?: string
  senderName?: string
  messageId?: string
  content: string
  toolSummary?: string
  tokenEstimate: number
  compacted: boolean
  createdAt: number
}

export interface SessionSummaryRecord {
  sessionKey: string
  summaryText: string
  coveredUntilId: number
  version: number
  updatedAt: number
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 0x2e80) cjk++
    else other++
  }
  return Math.max(1, Math.ceil(cjk * 1.15 + other * 0.32))
}

function formatHm(ts: number): string {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  return `${hh}:${mm}`
}

export class PersistentSessionStore {
  private compactingKeys = new Set<string>()

  constructor(private readonly sqlite: AiSqliteDb) {}

  appendExchange(input: {
    sessionKey: string
    userId: string
    userName?: string
    messageId?: string
    userText: string
    assistantText: string
    toolBreadcrumbs?: string[]
    now?: number
  }): void {
    const now = input.now ?? Date.now()
    const cleanUser = input.userText.trim()
    const cleanAssistant = input.assistantText.trim()
    if (!cleanUser && !cleanAssistant) return

    const toolSummary =
      input.toolBreadcrumbs && input.toolBreadcrumbs.length > 0
        ? `[工具摘要: ${input.toolBreadcrumbs.join(" | ").slice(0, 380)}]`
        : null

    const userTokens = estimateTextTokens(cleanUser) + 8
    const assistantTokens =
      estimateTextTokens(cleanAssistant) + (toolSummary ? estimateTextTokens(toolSummary) : 0) + 8

    const ins = this.sqlite.db.prepare(
      `INSERT INTO session_messages (
        session_key, role, sender_id, sender_name, message_id,
        content, tool_summary, token_estimate, compacted, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    )

    this.sqlite.db.exec("BEGIN IMMEDIATE")
    try {
      ins.run(
        input.sessionKey,
        "user",
        input.userId,
        input.userName ?? "",
        input.messageId ?? null,
        cleanUser,
        null,
        userTokens,
        now,
      )
      ins.run(
        input.sessionKey,
        "assistant",
        null,
        null,
        null,
        cleanAssistant,
        toolSummary,
        assistantTokens,
        now + 1,
      )
      this.sqlite.db.exec("COMMIT")
    } catch (err) {
      try {
        this.sqlite.db.exec("ROLLBACK")
      } catch {}
      throw err
    }
  }

  getSummary(sessionKey: string): SessionSummaryRecord | undefined {
    const row = this.sqlite.db
      .prepare("SELECT * FROM session_summaries WHERE session_key = ?")
      .get(sessionKey) as Record<string, any> | undefined
    if (!row) return undefined
    return {
      sessionKey: String(row.session_key),
      summaryText: String(row.summary_text ?? ""),
      coveredUntilId: Number(row.covered_until_id ?? 0),
      version: Number(row.version ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    }
  }

  loadContextMessages(
    sessionKey: string,
    opts: { tokenBudget?: number; maxMessages?: number } = {},
  ): ChatMessage[] {
    const tokenBudget = Math.max(400, opts.tokenBudget ?? 5500)
    const maxMessages = Math.max(2, opts.maxMessages ?? 18)
    const isGroup = sessionKey.startsWith("group:")

    const summary = this.getSummary(sessionKey)
    const rows = this.sqlite.db
      .prepare(
        `SELECT * FROM session_messages
          WHERE session_key = ? AND compacted = 0
          ORDER BY id DESC
          LIMIT ?`,
      )
      .all(sessionKey, maxMessages * 2) as Array<Record<string, any>>

    const selectedReversed: Array<Record<string, any>> = []
    let usedTokens = summary?.summaryText ? estimateTextTokens(summary.summaryText) + 24 : 0

    for (const row of rows) {
      if (selectedReversed.length >= maxMessages) break
      const rowTokens = Number(row.token_estimate ?? estimateTextTokens(String(row.content ?? "")))
      if (selectedReversed.length >= 2 && usedTokens + rowTokens > tokenBudget) {
        break
      }
      selectedReversed.push(row)
      usedTokens += rowTokens
    }

    // Ensure history starts cleanly on a user turn
    selectedReversed.reverse()
    while (selectedReversed.length > 0 && selectedReversed[0].role !== "user") {
      selectedReversed.shift()
    }

    const out: ChatMessage[] = []
    if (summary?.summaryText?.trim()) {
      out.push({
        role: "user",
        content: `<session_rolling_summary untrusted="true">\n${summary.summaryText.trim()}\n</session_rolling_summary>`,
      })
      out.push({
        role: "assistant",
        content: "已了解此前对话脉络，继续当前会话。",
      })
    }

    for (const r of selectedReversed) {
      const role = r.role === "assistant" ? "assistant" : "user"
      const ts = Number(r.created_at ?? Date.now())
      if (role === "user") {
        const sid = String(r.sender_id ?? "user")
        const sname = String(r.sender_name ?? "").trim()
        const prefix = isGroup ? `[${sname ? `${sname} (${sid})` : sid} · ${formatHm(ts)}] ` : ""
        out.push({
          role: "user",
          content: `${prefix}${String(r.content ?? "")}`,
        })
      } else {
        const toolBreadcrumb = r.tool_summary ? `${String(r.tool_summary)}\n` : ""
        out.push({
          role: "assistant",
          content: `${toolBreadcrumb}${String(r.content ?? "")}`,
        })
      }
    }

    return out
  }

  countActiveMessages(sessionKey: string): number {
    const row = this.sqlite.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM session_messages WHERE session_key = ? AND compacted = 0",
      )
      .get(sessionKey) as { cnt: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  async maybeCompactAsync(
    sessionKey: string,
    gateway: LlmGateway,
    opts: {
      triggerMessages?: number
      triggerTokens?: number
      keepRecentMessages?: number
    } = {},
  ): Promise<boolean> {
    if (this.compactingKeys.has(sessionKey)) return false
    const triggerMessages = opts.triggerMessages ?? 20
    const triggerTokens = opts.triggerTokens ?? 6500
    const keepRecent = Math.max(4, opts.keepRecentMessages ?? 8)

    const uncompacted = this.sqlite.db
      .prepare(
        `SELECT * FROM session_messages
          WHERE session_key = ? AND compacted = 0
          ORDER BY id ASC`,
      )
      .all(sessionKey) as Array<Record<string, any>>

    const totalTokens = uncompacted.reduce((acc, r) => acc + Number(r.token_estimate ?? 20), 0)
    if (uncompacted.length < triggerMessages && totalTokens < triggerTokens) {
      return false
    }
    if (uncompacted.length <= keepRecent + 2) return false

    let cutCount = uncompacted.length - keepRecent
    if (cutCount % 2 !== 0) cutCount--
    if (cutCount < 2) return false

    const toFold = uncompacted.slice(0, cutCount)
    const maxFoldId = Number(toFold[toFold.length - 1].id)
    const prevSummary = this.getSummary(sessionKey)
    const expectedVersion = prevSummary?.version ?? 0

    this.compactingKeys.add(sessionKey)
    try {
      const transcript = toFold
        .map(r => {
          if (r.role === "user") {
            const who = r.sender_name ? `${r.sender_name}(${r.sender_id})` : r.sender_id || "用户"
            return `[${who}]: ${String(r.content).slice(0, 400)}`
          }
          const tb = r.tool_summary ? ` ${r.tool_summary}` : ""
          return `[助手]:${tb} ${String(r.content).slice(0, 400)}`
        })
        .join("\n")

      const res = await gateway.complete({
        tier: "auxiliary",
        lane: "background",
        reasoningEffort: "off",
        maxOutputTokens: 384,
        temperature: 0.1,
        systemPrompt:
          "请将早期会话记录与旧摘要合并浓缩为 260 字以内的客观上下文纪要，保留关键人物诉求、已确认结论、工具执行结果与未决事项，仅输出纪要正文。",
        messages: [
          {
            role: "user",
            content: `${prevSummary?.summaryText ? `【旧摘要】\n${prevSummary.summaryText}\n\n` : ""}【新增待折叠对话】\n${transcript}`,
          },
        ],
      })

      const nextText = res.text.trim()
      if (!nextText || res.finishReason === "length") return false

      const now = Date.now()
      this.sqlite.db.exec("BEGIN IMMEDIATE")
      try {
        if (!prevSummary) {
          const ins = this.sqlite.db
            .prepare(
              `INSERT OR IGNORE INTO session_summaries (
                session_key, summary_text, covered_until_id, version, updated_at
              ) VALUES (?, ?, ?, 1, ?)`,
            )
            .run(sessionKey, nextText.slice(0, 1200), maxFoldId, now)
          if (Number(ins.changes) !== 1) {
            this.sqlite.db.exec("ROLLBACK")
            return false
          }
        } else {
          const upd = this.sqlite.db
            .prepare(
              `UPDATE session_summaries
                  SET summary_text = ?,
                      covered_until_id = ?,
                      version = version + 1,
                      updated_at = ?
                WHERE session_key = ? AND version = ?`,
            )
            .run(nextText.slice(0, 1200), maxFoldId, now, sessionKey, expectedVersion)
          if (Number(upd.changes) !== 1) {
            this.sqlite.db.exec("ROLLBACK")
            return false
          }
        }

        this.sqlite.db
          .prepare(
            "UPDATE session_messages SET compacted = 1 WHERE session_key = ? AND id <= ? AND compacted = 0",
          )
          .run(sessionKey, maxFoldId)

        // Prune ancient compacted rows beyond last 120 per session to keep SQLite compact
        this.sqlite.db
          .prepare(
            `DELETE FROM session_messages
              WHERE session_key = ?
                AND compacted = 1
                AND id NOT IN (
                  SELECT id FROM session_messages
                   WHERE session_key = ? AND compacted = 1
                   ORDER BY id DESC LIMIT 120
                )`,
          )
          .run(sessionKey, sessionKey)

        this.sqlite.db.exec("COMMIT")
        return true
      } catch (err) {
        try {
          this.sqlite.db.exec("ROLLBACK")
        } catch {}
        throw err
      }
    } catch {
      return false
    } finally {
      this.compactingKeys.delete(sessionKey)
    }
  }

  clearSession(sessionKey: string): void {
    this.sqlite.db.exec("BEGIN IMMEDIATE")
    try {
      this.sqlite.db.prepare("DELETE FROM session_messages WHERE session_key = ?").run(sessionKey)
      this.sqlite.db.prepare("DELETE FROM session_summaries WHERE session_key = ?").run(sessionKey)
      this.sqlite.db.exec("COMMIT")
    } catch (err) {
      try {
        this.sqlite.db.exec("ROLLBACK")
      } catch {}
      throw err
    }
  }
}
