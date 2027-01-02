import { escapeXmlText } from "../util.js"
import type { AiSqliteDb } from "./db.js"
import { isPoisonedMemoryContent, type MemoryRecord, type MemoryScope } from "./scoped-memory.js"

export interface UserProfileRecord {
  scope: MemoryScope
  userId: string
  displayName: string
  summaryText: string
  traits: string[]
  preferences: string[]
  topics: string[]
  sourceMemoryCount: number
  version: number
  updatedAt: number
}

function parseStrList(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : []
  } catch {
    return []
  }
}

export class UserProfileStore {
  constructor(private readonly sqlite: AiSqliteDb) {}

  private toRecord(row: Record<string, any>): UserProfileRecord {
    return {
      scope: String(row.scope) as MemoryScope,
      userId: String(row.user_id),
      displayName: String(row.display_name ?? ""),
      summaryText: String(row.summary_text ?? ""),
      traits: parseStrList(row.traits_json),
      preferences: parseStrList(row.preferences_json),
      topics: parseStrList(row.topics_json),
      sourceMemoryCount: Number(row.source_memory_count ?? 0),
      version: Number(row.version ?? 1),
      updatedAt: Number(row.updated_at ?? 0),
    }
  }

  get(scope: MemoryScope, userId: string): UserProfileRecord | undefined {
    const row = this.sqlite.db
      .prepare("SELECT * FROM user_profiles WHERE scope = ? AND user_id = ?")
      .get(scope, userId) as Record<string, any> | undefined
    return row ? this.toRecord(row) : undefined
  }

  list(filter: { scope?: string; userId?: string; limit?: number } = {}): UserProfileRecord[] {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (filter.scope) {
      clauses.push("scope = ?")
      params.push(filter.scope)
    }
    if (filter.userId) {
      clauses.push("user_id = ?")
      params.push(filter.userId)
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100))
    const rows = this.sqlite.db
      .prepare(`SELECT * FROM user_profiles ${whereSql} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, any>>
    return rows.map(r => this.toRecord(r))
  }

  upsert(input: {
    scope: MemoryScope
    userId: string
    displayName?: string
    summaryText: string
    traits?: string[]
    preferences?: string[]
    topics?: string[]
    sourceMemoryCount?: number
    now?: number
  }): UserProfileRecord {
    const now = input.now ?? Date.now()
    const cleanSummary = input.summaryText.trim().slice(0, 600)
    if (cleanSummary && isPoisonedMemoryContent(cleanSummary)) {
      throw new Error("PROFILE_POISON_REJECTED: 画像文本包含违规注入指令")
    }
    const existing = this.get(input.scope, input.userId)
    const traits = (input.traits ?? existing?.traits ?? [])
      .map(s => s.trim().slice(0, 32))
      .filter(s => s && !isPoisonedMemoryContent(s))
      .slice(0, 8)
    const preferences = (input.preferences ?? existing?.preferences ?? [])
      .map(s => s.trim().slice(0, 64))
      .filter(s => s && !isPoisonedMemoryContent(s))
      .slice(0, 10)
    const topics = (input.topics ?? existing?.topics ?? [])
      .map(s => s.trim().slice(0, 40))
      .filter(s => s && !isPoisonedMemoryContent(s))
      .slice(0, 10)
    const displayName = (input.displayName ?? existing?.displayName ?? "").trim().slice(0, 48)
    const nextVersion = (existing?.version ?? 0) + 1

    this.sqlite.db
      .prepare(
        `INSERT INTO user_profiles (
          scope, user_id, display_name, summary_text, traits_json,
          preferences_json, topics_json, source_memory_count, version, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope, user_id) DO UPDATE SET
          display_name = excluded.display_name,
          summary_text = excluded.summary_text,
          traits_json = excluded.traits_json,
          preferences_json = excluded.preferences_json,
          topics_json = excluded.topics_json,
          source_memory_count = excluded.source_memory_count,
          version = excluded.version,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.scope,
        input.userId,
        displayName,
        cleanSummary,
        JSON.stringify(traits),
        JSON.stringify(preferences),
        JSON.stringify(topics),
        input.sourceMemoryCount ?? existing?.sourceMemoryCount ?? 0,
        nextVersion,
        now,
      )
    return this.get(input.scope, input.userId)!
  }

  synthesizeDeterministic(opts: {
    scope: MemoryScope
    userId: string
    displayName?: string
    memories: MemoryRecord[]
    now?: number
  }): UserProfileRecord | undefined {
    if (opts.memories.length === 0) {
      this.delete(opts.scope, opts.userId)
      return undefined
    }
    const prefs = opts.memories
      .filter(m => m.kind === "preference")
      .map(m => m.content)
      .slice(0, 6)
    const facts = opts.memories
      .filter(m => m.kind === "fact")
      .map(m => m.content)
      .slice(0, 6)
    const episodes = opts.memories
      .filter(m => m.kind === "episodic")
      .map(m => m.content)
      .slice(0, 4)

    const summaryParts: string[] = []
    if (facts.length) summaryParts.push(`已知背景：${facts.slice(0, 3).join("；")}`)
    if (prefs.length) summaryParts.push(`偏好习惯：${prefs.slice(0, 3).join("；")}`)
    if (episodes.length && summaryParts.length < 2) {
      summaryParts.push(`近期动态：${episodes.slice(0, 2).join("；")}`)
    }

    return this.upsert({
      scope: opts.scope,
      userId: opts.userId,
      displayName: opts.displayName,
      summaryText: summaryParts.join("。").slice(0, 420),
      preferences: prefs,
      topics: [...facts, ...episodes].slice(0, 8),
      sourceMemoryCount: opts.memories.length,
      now: opts.now,
    })
  }

  delete(scope: string, userId: string): boolean {
    const res = this.sqlite.db
      .prepare("DELETE FROM user_profiles WHERE scope = ? AND user_id = ?")
      .run(scope, userId)
    return Number(res.changes) > 0
  }

  formatXml(profile?: UserProfileRecord): string | undefined {
    if (
      !profile ||
      (!profile.summaryText && !profile.preferences.length && !profile.topics.length)
    ) {
      return undefined
    }
    const lines: string[] = [
      `  <user_profile uid="${escapeXmlText(profile.userId)}" name="${escapeXmlText(profile.displayName || profile.userId)}" untrusted="true">`,
    ]
    if (profile.summaryText) {
      lines.push(`    <summary>${escapeXmlText(profile.summaryText)}</summary>`)
    }
    if (profile.traits.length > 0) {
      lines.push(`    <traits>${escapeXmlText(profile.traits.join("、"))}</traits>`)
    }
    if (profile.preferences.length > 0) {
      lines.push(`    <preferences>${escapeXmlText(profile.preferences.join("；"))}</preferences>`)
    }
    lines.push("  </user_profile>")
    return lines.join("\n")
  }
}
