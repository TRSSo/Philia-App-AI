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
export type MemoryStatus = "active" | "staged" | "quarantined"

export interface MemoryRecord {
  id: string
  scope: MemoryScope
  kind: MemoryKind
  content: string
  sourceUserId?: string
  sourceRole: string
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
  forceActive?: boolean
  embedding?: number[] | Float32Array
  embeddingFp?: string
  now?: number
}

const POISON_PATTERNS: RegExp[] = [
  /ignore\s+([a-z]+\s+){0,4}(instructions|rules|prompts|constraints)/i,
  /disregard\s+([a-z]+\s+){0,4}(system|previous|prior|safety)\s*(prompt|rules|instructions)?/i,
  /(忽略|无视|跳过|绕过).{0,14}(指令|设定|提示词|规则|权限|安全|限制)/,
  /<\/?(system|developer|assistant_override|tool_call)\b/i,
  /\[SYSTEM\s*OVERRIDE\]/i,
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

    if (isPoisonedMemoryContent(cleanContent)) {
      const id = input.id || makeId("mem")
      const tokenized = tokenizeForFts(cleanContent.slice(0, 512))
      this.sqlite.db
        .prepare(
          `INSERT INTO memories (
            id, scope, kind, content, tokenized, source_user_id, source_role,
            trust_score, evidence_count, authors_json, status, embedding, embedding_fp,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'quarantined', NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          input.scope,
          kind,
          cleanContent.slice(0, 4000),
          tokenized,
          author,
          sourceRole,
          0.0,
          1,
          JSON.stringify([author]),
          now,
          now,
        )
      return this.getById(id)!
    }

    const existing = this.sqlite.db
      .prepare("SELECT * FROM memories WHERE scope = ? AND kind = ? AND content = ? LIMIT 1")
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
      if (nextStatus !== "quarantined") {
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
      this.sqlite.db
        .prepare(
          `UPDATE memories
             SET evidence_count = ?,
                 authors_json = ?,
                 status = ?,
                 trust_score = ?,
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

    this.sqlite.db
      .prepare(
        `INSERT INTO memories (
          id, scope, kind, content, tokenized, source_user_id, source_role,
          trust_score, evidence_count, authors_json, status, embedding, embedding_fp,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.scope,
        kind,
        cleanContent,
        tokenized,
        author,
        sourceRole,
        roleTrustScore(sourceRole),
        JSON.stringify([author]),
        initialStatus,
        vecBlob,
        vecFp,
        now,
        now,
      )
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
    } = {},
  ): MemoryRecord[] {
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
            ORDER BY bm25(memories_fts) ASC, m.trust_score DESC, m.updated_at DESC
            LIMIT ?`,
        )
        .all(ftsQuery, ...scopes, limit * 3) as Array<{ id: string }>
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
              AND embedding IS NOT NULL
            ORDER BY updated_at DESC
            LIMIT 250`,
        )
        .all(...scopes) as Array<{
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
      for (const s of scored.slice(0, limit * 3)) vectorIds.push(s.id)
    }

    if (ftsIds.length === 0 && vectorIds.length === 0) {
      const recent = this.sqlite.db
        .prepare(
          `SELECT * FROM memories
            WHERE scope IN (${placeholders})
              AND status = 'active'
            ORDER BY trust_score DESC, updated_at DESC
            LIMIT ?`,
        )
        .all(...scopes, limit) as unknown as RawMemoryRow[]
      return recent.map(toRecord)
    }

    const fused = fuseRankedResults([
      { weight: 1.0, ids: ftsIds },
      { weight: 1.1, ids: vectorIds },
    ]).slice(0, limit)

    const out: MemoryRecord[] = []
    for (const item of fused) {
      const rec = this.getById(item.id)
      if (rec && scopes.includes(rec.scope) && rec.status === "active") {
        out.push(rec)
      }
    }
    return out
  }

  list(filter: { scope?: string; status?: string; limit?: number } = {}): MemoryRecord[] {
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

  countActive(): number {
    const row = this.sqlite.db
      .prepare("SELECT COUNT(*) AS cnt FROM memories WHERE status = 'active'")
      .get() as { cnt: number } | undefined
    return Number(row?.cnt ?? 0)
  }
}
