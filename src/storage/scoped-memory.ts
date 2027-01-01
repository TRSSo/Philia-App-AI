import { makeId } from "../util.js"
import type { AiSqliteDb } from "./db.js"
import {
  buildSafeFtsMatchQuery,
  cosineSimilarity,
  decodeFloat32Vector,
  encodeFloat32Vector,
  fuseRankedResults,
  tokenizeForFts,
} from "./tokenizer.js"

export type MemoryScope =
  "global_public" | `group:${string}` | `user_in_group:${string}:${string}` | `private:${string}`

export type MemoryKind = "episodic" | "preference" | "fact" | "slang"
export type MemoryStatus = "active" | "staged" | "quarantined" | "superseded"

export interface MemoryRecord {
  id: string
  scope: MemoryScope
  kind: MemoryKind
  content: string
  sourceUserId?: string
  sourceRole: string
  slotKey?: string
  subjectUserId?: string
  sourceMessageId?: string
  importance: number
  supersededBy?: string
  expiresAt?: number
  trustScore: number
  evidenceCount: number
  authors: string[]
  status: MemoryStatus
  embeddingFp?: string
  createdAt: number
  updatedAt: number
}

export interface MemoryReadContext {
  scene: "group" | "private"
  groupId?: string
  userId: string
}

export interface IngestMemoryInput {
  id?: string
  scope: MemoryScope
  kind?: MemoryKind
  content: string
  sourceUserId?: string
  sourceRole?: "owner" | "admin" | "member" | string
  slotKey?: string
  subjectUserId?: string
  sourceMessageId?: string
  importance?: number
  expiresAt?: number
  supersedesIds?: string[]
  forceActive?: boolean
  embedding?: number[] | Float32Array
  embeddingFp?: string
  now?: number
}

const POISON_PATTERNS: RegExp[] = [
  /\bignore(?:\s+[a-z]{1,24}){0,4}\s+(?:instructions|rules|prompts|constraints)\b/i,
  /\bdisregard(?:\s+[a-z]{1,24}){0,4}\s+(?:system|previous|prior|safety)(?:\s+(?:prompt|rules|instructions))?\b/i,
  /(?:忽略|无视|跳过|绕过)[^\n]{0,14}(?:指令|设定|提示词|规则|权限|安全|限制)/,
  /<\/?(?:system|developer|assistant_override|tool_call)\b/i,
  /\[SYSTEM[ \t]{0,4}OVERRIDE\]/i,
]

export function isPoisonedMemoryContent(content: string): boolean {
  const trimmed = content.trim()
  if (!trimmed || trimmed.length > 4000) return true
  return POISON_PATTERNS.some(re => re.test(trimmed))
}

export function resolveReadableScopes(ctx: MemoryReadContext): MemoryScope[] {
  if (ctx.scene === "group" && ctx.groupId) {
    return ["global_public", `group:${ctx.groupId}`, `user_in_group:${ctx.groupId}:${ctx.userId}`]
  }
  return ["global_public", `private:${ctx.userId}`]
}

function roleTrustScore(role?: string): number {
  if (role === "owner") return 0.95
  if (role === "admin") return 0.85
  return 0.6
}

interface RawMemoryRow {
  rowid: number
  id: string
  scope: string
  kind: string
  content: string
  source_user_id: string | null
  source_role: string
  slot_key: string | null
  subject_user_id: string | null
  source_message_id: string | null
  importance: number | null
  superseded_by: string | null
  expires_at: number | null
  trust_score: number
  evidence_count: number
  authors_json: string
  status: string
  embedding: Uint8Array | null
  embedding_fp: string | null
  created_at: number
  updated_at: number
}

function toRecord(row: RawMemoryRow): MemoryRecord {
  let authors: string[] = []
  try {
    const parsed = JSON.parse(row.authors_json)
    if (Array.isArray(parsed)) authors = parsed.map(String)
  } catch {
    authors = []
  }
  return {
    id: row.id,
    scope: row.scope as MemoryScope,
    kind: (row.kind || "episodic") as MemoryKind,
    content: row.content,
    sourceUserId: row.source_user_id ?? undefined,
    sourceRole: row.source_role,
    slotKey: row.slot_key ?? undefined,
    subjectUserId: row.subject_user_id ?? undefined,
    sourceMessageId: row.source_message_id ?? undefined,
    importance: Number(row.importance ?? 0.55),
    supersededBy: row.superseded_by ?? undefined,
    expiresAt:
      row.expires_at !== null && row.expires_at !== undefined ? Number(row.expires_at) : undefined,
    trustScore: row.trust_score,
    evidenceCount: row.evidence_count,
    authors,
    status: row.status as MemoryStatus,
    embeddingFp: row.embedding_fp ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export class ScopedMemoryStore {
  static readonly SLANG_MIN_UNIQUE_AUTHORS = 3
  static readonly SLANG_MIN_EVIDENCE = 5

  constructor(private readonly sqlite: AiSqliteDb) {}

  ingest(input: IngestMemoryInput): MemoryRecord {
    const now = input.now ?? Date.now()
    const cleanContent = input.content.trim()
    const kind: MemoryKind = input.kind ?? "episodic"
    const sourceRole = input.sourceRole ?? "member"
    const author = input.sourceUserId?.trim() || "anonymous"
    const slotKey = input.slotKey?.trim().toLowerCase() || null
    const subjectUserId = input.subjectUserId?.trim() || (kind !== "slang" ? author : null)
    const sourceMessageId = input.sourceMessageId?.trim() || null
    const importance = Math.max(0.05, Math.min(1.0, Number(input.importance ?? 0.55)))
    const expiresAt =
      typeof input.expiresAt === "number" && Number.isFinite(input.expiresAt)
        ? Math.trunc(input.expiresAt)
        : null

    if (isPoisonedMemoryContent(cleanContent)) {
      const cappedContent = cleanContent.slice(0, 4000)
      const existingQuarantined = this.sqlite.db
        .prepare(
          `SELECT * FROM memories
            WHERE scope = ? AND kind = ? AND content = ? AND status = 'quarantined'
            LIMIT 1`,
        )
        .get(input.scope, kind, cappedContent) as RawMemoryRow | undefined
      if (existingQuarantined) {
        let qAuthors: string[] = []
        try {
          qAuthors = JSON.parse(existingQuarantined.authors_json)
        } catch {
          qAuthors = []
        }
        if (!qAuthors.includes(author)) qAuthors.push(author)
        this.sqlite.db
          .prepare(
            `UPDATE memories
                SET evidence_count = evidence_count + 1,
                    authors_json = ?,
                    updated_at = ?
              WHERE id = ?`,
          )
          .run(JSON.stringify(qAuthors), now, existingQuarantined.id)
        return this.getById(existingQuarantined.id)!
      }

      const id = input.id || makeId("mem")
      const tokenized = tokenizeForFts(cappedContent.slice(0, 512))
      this.sqlite.db
        .prepare(
          `INSERT INTO memories (
            id, scope, kind, content, tokenized, source_user_id, source_role,
            slot_key, subject_user_id, source_message_id, importance, expires_at,
            trust_score, evidence_count, authors_json, status, embedding, embedding_fp,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'quarantined', NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          input.scope,
          kind,
          cappedContent,
          tokenized,
          author,
          sourceRole,
          slotKey,
          subjectUserId,
          sourceMessageId,
          0.0,
          expiresAt,
          0.0,
          1,
          JSON.stringify([author]),
          now,
          now,
        )
      return this.getById(id)!
    }

    const existing = this.sqlite.db
      .prepare(
        `SELECT * FROM memories
          WHERE scope = ? AND kind = ? AND content = ? AND status != 'superseded'
          LIMIT 1`,
      )
      .get(input.scope, kind, cleanContent) as RawMemoryRow | undefined

    const vecBlob = input.embedding ? encodeFloat32Vector(input.embedding) : null
    const vecFp = input.embedding ? (input.embeddingFp ?? "default") : null

    if (existing) {
      let authors: string[] = []
      try {
        authors = JSON.parse(existing.authors_json)
      } catch {
        authors = []
      }
      if (!authors.includes(author)) authors.push(author)
      const nextEvidence = existing.evidence_count + 1
      let nextStatus = existing.status as MemoryStatus
      if (nextStatus !== "quarantined" && nextStatus !== "superseded") {
        if (input.forceActive || sourceRole === "owner" || sourceRole === "admin") {
          nextStatus = "active"
        } else if (
          kind === "slang" &&
          authors.length >= ScopedMemoryStore.SLANG_MIN_UNIQUE_AUTHORS &&
          nextEvidence >= ScopedMemoryStore.SLANG_MIN_EVIDENCE
        ) {
          nextStatus = "active"
        }
      }
      const nextTrust = Math.max(existing.trust_score, roleTrustScore(sourceRole))
      const nextImportance = Math.max(Number(existing.importance ?? 0.55), importance)
      this.sqlite.db
        .prepare(
          `UPDATE memories
             SET evidence_count = ?,
                 authors_json = ?,
                 status = ?,
                 trust_score = ?,
                 importance = ?,
                 slot_key = COALESCE(?, slot_key),
                 expires_at = COALESCE(?, expires_at),
                 embedding = COALESCE(?, embedding),
                 embedding_fp = COALESCE(?, embedding_fp),
                 updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextEvidence,
          JSON.stringify(authors),
          nextStatus,
          nextTrust,
          nextImportance,
          slotKey,
          expiresAt,
          vecBlob,
          vecFp,
          now,
          existing.id,
        )
      return this.getById(existing.id)!
    }

    const id = input.id || makeId("mem")
    const privileged = Boolean(
      input.forceActive || sourceRole === "owner" || sourceRole === "admin",
    )
    const initialStatus: MemoryStatus = kind === "slang" && !privileged ? "staged" : "active"
    const tokenized = tokenizeForFts(cleanContent)

    this.sqlite.db.exec("BEGIN IMMEDIATE")
    try {
      if (initialStatus === "active" && slotKey && subjectUserId) {
        this.sqlite.db
          .prepare(
            `UPDATE memories
                SET status = 'superseded',
                    superseded_by = ?,
                    updated_at = ?
              WHERE scope = ?
                AND subject_user_id = ?
                AND slot_key = ?
                AND status = 'active'
                AND id != ?`,
          )
          .run(id, now, input.scope, subjectUserId, slotKey, id)
      }

      if (initialStatus === "active" && input.supersedesIds?.length) {
        for (const oldId of input.supersedesIds) {
          this.sqlite.db
            .prepare(
              `UPDATE memories
                  SET status = 'superseded',
                      superseded_by = ?,
                      updated_at = ?
                WHERE id = ?
                  AND scope = ?
                  AND (subject_user_id IS NULL OR subject_user_id = ?)
                  AND status = 'active'`,
            )
            .run(id, now, oldId, input.scope, subjectUserId)
        }
      }

      this.sqlite.db
        .prepare(
          `INSERT INTO memories (
            id, scope, kind, content, tokenized, source_user_id, source_role,
            slot_key, subject_user_id, source_message_id, importance, superseded_by, expires_at,
            trust_score, evidence_count, authors_json, status, embedding, embedding_fp,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.scope,
          kind,
          cleanContent,
          tokenized,
          author,
          sourceRole,
          slotKey,
          subjectUserId,
          sourceMessageId,
          importance,
          expiresAt,
          roleTrustScore(sourceRole),
          JSON.stringify([author]),
          initialStatus,
          vecBlob,
          vecFp,
          now,
          now,
        )
      this.sqlite.db.exec("COMMIT")
    } catch (err) {
      try {
        this.sqlite.db.exec("ROLLBACK")
      } catch {}
      throw err
    }

    return this.getById(id)!
  }

  getById(id: string): MemoryRecord | undefined {
    const row = this.sqlite.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as
      | RawMemoryRow
      | undefined
    return row ? toRecord(row) : undefined
  }

  search(
    ctx: MemoryReadContext,
    query: string,
    opts: {
      limit?: number
      queryEmbedding?: number[] | Float32Array
      currentEmbeddingFp?: string
      now?: number
    } = {},
  ): MemoryRecord[] {
    const now = opts.now ?? Date.now()
    const limit = Math.max(1, Math.min(30, opts.limit ?? 6))
    const scopes = resolveReadableScopes(ctx)
    const placeholders = scopes.map(() => "?").join(", ")

    const ftsQuery = buildSafeFtsMatchQuery(query)
    const ftsIds: string[] = []
    if (ftsQuery) {
      const ftsRows = this.sqlite.db
        .prepare(
          `SELECT m.id
             FROM memories_fts f
             JOIN memories m ON m.rowid = f.rowid
            WHERE memories_fts MATCH ?
              AND m.scope IN (${placeholders})
              AND m.status = 'active'
              AND m.superseded_by IS NULL
              AND (m.expires_at IS NULL OR m.expires_at > ?)
            ORDER BY bm25(memories_fts) ASC, m.trust_score DESC, m.updated_at DESC
            LIMIT ?`,
        )
        .all(ftsQuery, ...scopes, now, limit * 4) as Array<{ id: string }>
      for (const r of ftsRows) ftsIds.push(r.id)
    }

    const vectorIds: string[] = []
    if (opts.queryEmbedding && opts.currentEmbeddingFp) {
      const qVec =
        opts.queryEmbedding instanceof Float32Array
          ? opts.queryEmbedding
          : new Float32Array(opts.queryEmbedding)
      const candidates = this.sqlite.db
        .prepare(
          `SELECT id, embedding, embedding_fp
             FROM memories
            WHERE scope IN (${placeholders})
              AND status = 'active'
              AND superseded_by IS NULL
              AND (expires_at IS NULL OR expires_at > ?)
              AND embedding IS NOT NULL
            ORDER BY updated_at DESC
            LIMIT 250`,
        )
        .all(...scopes, now) as Array<{
        id: string
        embedding: Uint8Array | null
        embedding_fp: string | null
      }>
      const scored: Array<{ id: string; sim: number }> = []
      for (const c of candidates) {
        if (c.embedding_fp !== opts.currentEmbeddingFp) continue
        const vec = decodeFloat32Vector(c.embedding)
        if (!vec || vec.length !== qVec.length) continue
        const sim = cosineSimilarity(qVec, vec)
        if (sim > 0.15) scored.push({ id: c.id, sim })
      }
      scored.sort((a, b) => b.sim - a.sim)
      for (const s of scored.slice(0, limit * 4)) vectorIds.push(s.id)
    }

    // Zero-hit guard: never dump unrelated recent memories when neither FTS nor vector matched!
    if (ftsIds.length === 0 && vectorIds.length === 0) {
      return []
    }

    const fused = fuseRankedResults([
      { weight: 1.0, ids: ftsIds },
      { weight: 1.1, ids: vectorIds },
    ])

    const halfLifeMs = 45 * 86_400_000
    const userScopedTarget =
      ctx.scene === "group" && ctx.groupId
        ? `user_in_group:${ctx.groupId}:${ctx.userId}`
        : `private:${ctx.userId}`

    const ranked: Array<{ rec: MemoryRecord; composite: number }> = []
    for (const item of fused) {
      const rec = this.getById(item.id)
      if (!rec || !scopes.includes(rec.scope) || rec.status !== "active" || rec.supersededBy) {
        continue
      }
      if (rec.expiresAt !== undefined && rec.expiresAt <= now) continue
      const ageMs = Math.max(0, now - rec.updatedAt)
      const recency = 0.65 + 0.35 * Math.exp((-Math.LN2 * ageMs) / halfLifeMs)
      const importanceBoost = 0.7 + 0.6 * Math.max(0.05, Math.min(1.0, rec.importance))
      const trustBoost = 0.75 + 0.4 * Math.max(0.1, Math.min(1.0, rec.trustScore))
      const scopeBoost =
        rec.scope === userScopedTarget ? 1.22 : rec.scope.startsWith("group:") ? 1.05 : 0.92
      ranked.push({
        rec,
        composite: item.score * recency * importanceBoost * trustBoost * scopeBoost,
      })
    }

    ranked.sort((a, b) => b.composite - a.composite)
    return ranked.slice(0, limit).map(r => r.rec)
  }

  listForSubjectUser(opts: {
    scope: MemoryScope
    userId: string
    limit?: number
    now?: number
  }): MemoryRecord[] {
    const now = opts.now ?? Date.now()
    const limit = Math.max(1, Math.min(100, opts.limit ?? 30))
    const rows = this.sqlite.db
      .prepare(
        `SELECT * FROM memories
          WHERE scope = ?
            AND (subject_user_id = ? OR (subject_user_id IS NULL AND source_user_id = ?))
            AND status = 'active'
            AND superseded_by IS NULL
            AND (expires_at IS NULL OR expires_at > ?)
          ORDER BY importance DESC, updated_at DESC
          LIMIT ?`,
      )
      .all(opts.scope, opts.userId, opts.userId, now, limit) as unknown as RawMemoryRow[]
    return rows.map(toRecord)
  }

  forgetForUser(opts: { scopes: MemoryScope[]; userId: string; keyword?: string }): number {
    if (!opts.scopes.length) return 0
    const placeholders = opts.scopes.map(() => "?").join(", ")
    const kw = opts.keyword?.trim()
    if (!kw || kw === "全部" || kw.toLowerCase() === "all") {
      const res = this.sqlite.db
        .prepare(
          `DELETE FROM memories
            WHERE scope IN (${placeholders})
              AND (subject_user_id = ? OR source_user_id = ?)`,
        )
        .run(...opts.scopes, opts.userId, opts.userId)
      return Number(res.changes)
    }
    const likePattern = `%${kw}%`
    const res = this.sqlite.db
      .prepare(
        `DELETE FROM memories
          WHERE scope IN (${placeholders})
            AND (subject_user_id = ? OR source_user_id = ?)
            AND (content LIKE ? OR slot_key LIKE ?)`,
      )
      .run(...opts.scopes, opts.userId, opts.userId, likePattern, likePattern)
    return Number(res.changes)
  }

  setStatus(id: string, status: MemoryStatus, now = Date.now()): MemoryRecord | undefined {
    const existing = this.getById(id)
    if (!existing) return undefined
    this.sqlite.db
      .prepare("UPDATE memories SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, now, id)
    return this.getById(id)
  }

  updateContent(input: {
    id: string
    content?: string
    kind?: MemoryKind
    slotKey?: string | null
    importance?: number
    status?: MemoryStatus
    now?: number
  }): MemoryRecord | undefined {
    const existing = this.getById(input.id)
    if (!existing) return undefined
    const now = input.now ?? Date.now()
    const nextContent = input.content?.trim() || existing.content
    if (isPoisonedMemoryContent(nextContent)) {
      throw new Error("MEMORY_POISON_DETECTED: 内容命中安全隔离规则")
    }
    const tokenized = tokenizeForFts(nextContent)
    const nextKind = input.kind ?? existing.kind
    const nextSlot =
      input.slotKey === undefined ? (existing.slotKey ?? null) : input.slotKey?.trim() || null
    const nextImp =
      input.importance !== undefined
        ? Math.max(0.05, Math.min(1.0, Number(input.importance)))
        : existing.importance
    const nextStatus = input.status ?? existing.status

    this.sqlite.db
      .prepare(
        `UPDATE memories
            SET content = ?,
                tokenized = ?,
                kind = ?,
                slot_key = ?,
                importance = ?,
                status = ?,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(nextContent, tokenized, nextKind, nextSlot, nextImp, nextStatus, now, input.id)
    return this.getById(input.id)
  }

  list(
    filter: { scope?: string; status?: string; kind?: string; limit?: number } = {},
  ): MemoryRecord[] {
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
    if (filter.kind) {
      clauses.push("kind = ?")
      params.push(filter.kind)
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100))
    const rows = this.sqlite.db
      .prepare(`SELECT * FROM memories ${whereSql} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit) as unknown as RawMemoryRow[]
    return rows.map(toRecord)
  }

  delete(id: string): boolean {
    const res = this.sqlite.db.prepare("DELETE FROM memories WHERE id = ?").run(id)
    return Number(res.changes) > 0
  }

  countActive(now = Date.now()): number {
    const row = this.sqlite.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM memories
          WHERE status = 'active'
            AND superseded_by IS NULL
            AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .get(now) as { cnt: number } | undefined
    return Number(row?.cnt ?? 0)
  }
}
