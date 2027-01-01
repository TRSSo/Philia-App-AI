import { makeId, sha256Hex } from "../util.js"
import type { AiSqliteDb } from "./db.js"
import {
  buildSafeFtsMatchQuery,
  cosineSimilarity,
  decodeFloat32Vector,
  encodeFloat32Vector,
  fuseRankedResults,
  tokenizeForFts,
} from "./tokenizer.js"

export interface KnowledgeDoc {
  id: string
  title: string
  content: string
  tags: string[]
  contentHash: string
  embeddingFp?: string
  updatedAt: number
}

interface RawKnowledgeRow {
  rowid: number
  id: string
  title: string
  content: string
  tokenized: string
  tags_json: string
  content_hash: string
  embedding: Uint8Array | null
  embedding_fp: string | null
  updated_at: number
}

function toDoc(row: RawKnowledgeRow): KnowledgeDoc {
  let tags: string[] = []
  try {
    const parsed = JSON.parse(row.tags_json)
    if (Array.isArray(parsed)) tags = parsed.map(String)
  } catch {
    tags = []
  }
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    tags,
    contentHash: row.content_hash,
    embeddingFp: row.embedding_fp ?? undefined,
    updatedAt: row.updated_at,
  }
}

export class KnowledgeRagStore {
  constructor(private readonly sqlite: AiSqliteDb) {}

  upsert(input: {
    id?: string
    title: string
    content: string
    tags?: string[]
    embedding?: number[] | Float32Array
    embeddingFp?: string
    now?: number
  }): KnowledgeDoc {
    const id = input.id?.trim() || makeId("kb")
    const title = input.title.trim()
    const content = input.content.trim()
    const tags = (input.tags ?? []).map(t => t.trim()).filter(Boolean)
    const contentHash = sha256Hex(`${title}\n${content}`)
    const tokenized = tokenizeForFts(`${title} ${tags.join(" ")} ${content}`)
    const now = input.now ?? Date.now()

    const existing = this.sqlite.db.prepare("SELECT * FROM knowledge WHERE id = ?").get(id) as
      | RawKnowledgeRow
      | undefined

    let vecBlob: Uint8Array | null = input.embedding ? encodeFloat32Vector(input.embedding) : null
    let vecFp: string | null = input.embedding ? (input.embeddingFp ?? "default") : null

    if (!vecBlob && existing && existing.content_hash === contentHash) {
      vecBlob = existing.embedding
      vecFp = existing.embedding_fp
    }

    if (existing) {
      this.sqlite.db
        .prepare(
          `UPDATE knowledge
             SET title = ?,
                 content = ?,
                 tokenized = ?,
                 tags_json = ?,
                 content_hash = ?,
                 embedding = ?,
                 embedding_fp = ?,
                 updated_at = ?
           WHERE id = ?`,
        )
        .run(title, content, tokenized, JSON.stringify(tags), contentHash, vecBlob, vecFp, now, id)
    } else {
      this.sqlite.db
        .prepare(
          `INSERT INTO knowledge (
            id, title, content, tokenized, tags_json, content_hash, embedding, embedding_fp, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, title, content, tokenized, JSON.stringify(tags), contentHash, vecBlob, vecFp, now)
    }
    return this.getById(id)!
  }

  getById(id: string): KnowledgeDoc | undefined {
    const row = this.sqlite.db.prepare("SELECT * FROM knowledge WHERE id = ?").get(id) as
      | RawKnowledgeRow
      | undefined
    return row ? toDoc(row) : undefined
  }

  search(
    query: string,
    opts: {
      limit?: number
      tags?: string[]
      queryEmbedding?: number[] | Float32Array
      currentEmbeddingFp?: string
    } = {},
  ): KnowledgeDoc[] {
    const limit = Math.max(1, Math.min(20, opts.limit ?? 5))
    const ftsQuery = buildSafeFtsMatchQuery(query)
    const ftsIds: string[] = []
    if (ftsQuery) {
      const rows = this.sqlite.db
        .prepare(
          `SELECT k.id
             FROM knowledge_fts f
             JOIN knowledge k ON k.rowid = f.rowid
            WHERE knowledge_fts MATCH ?
            ORDER BY bm25(knowledge_fts) ASC, k.updated_at DESC
            LIMIT ?`,
        )
        .all(ftsQuery, limit * 3) as Array<{ id: string }>
      for (const r of rows) ftsIds.push(r.id)
    }

    const vectorIds: string[] = []
    if (opts.queryEmbedding && opts.currentEmbeddingFp) {
      const qVec =
        opts.queryEmbedding instanceof Float32Array
          ? opts.queryEmbedding
          : new Float32Array(opts.queryEmbedding)
      const candidates = this.sqlite.db
        .prepare(
          `SELECT id, embedding, embedding_fp FROM knowledge WHERE embedding IS NOT NULL LIMIT 500`,
        )
        .all() as Array<{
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

    const fused = fuseRankedResults([
      { weight: 1.0, ids: ftsIds },
      { weight: 1.15, ids: vectorIds },
    ])

    const requiredTags = (opts.tags ?? []).map(t => t.toLowerCase())
    const out: KnowledgeDoc[] = []
    for (const item of fused) {
      const doc = this.getById(item.id)
      if (!doc) continue
      if (
        requiredTags.length > 0 &&
        !requiredTags.some(rt => doc.tags.some(dt => dt.toLowerCase() === rt))
      ) {
        continue
      }
      out.push(doc)
      if (out.length >= limit) break
    }
    return out
  }

  async reindexAll(
    embedder?: (text: string) => Promise<{ vector: number[]; fp: string }>,
  ): Promise<{ indexed: number; embedded: number }> {
    const rows = this.sqlite.db
      .prepare("SELECT * FROM knowledge ORDER BY rowid ASC")
      .all() as unknown as RawKnowledgeRow[]
    let embedded = 0
    for (const row of rows) {
      let tags: string[] = []
      try {
        tags = JSON.parse(row.tags_json)
      } catch {
        tags = []
      }
      const tokenized = tokenizeForFts(`${row.title} ${tags.join(" ")} ${row.content}`)
      if (embedder) {
        const emb = await embedder(`${row.title}\n${row.content}`)
        this.sqlite.db
          .prepare(
            "UPDATE knowledge SET tokenized = ?, embedding = ?, embedding_fp = ? WHERE id = ?",
          )
          .run(tokenized, encodeFloat32Vector(emb.vector), emb.fp, row.id)
        embedded++
      } else {
        this.sqlite.db
          .prepare("UPDATE knowledge SET tokenized = ? WHERE id = ?")
          .run(tokenized, row.id)
      }
    }
    this.sqlite.db.exec("INSERT INTO knowledge_fts(knowledge_fts) VALUES('rebuild');")
    return { indexed: rows.length, embedded }
  }

  list(limit = 100): KnowledgeDoc[] {
    const rows = this.sqlite.db
      .prepare("SELECT * FROM knowledge ORDER BY updated_at DESC LIMIT ?")
      .all(Math.max(1, Math.min(300, limit))) as unknown as RawKnowledgeRow[]
    return rows.map(toDoc)
  }

  delete(id: string): boolean {
    const res = this.sqlite.db.prepare("DELETE FROM knowledge WHERE id = ?").run(id)
    return Number(res.changes) > 0
  }

  count(): number {
    const row = this.sqlite.db.prepare("SELECT COUNT(*) AS cnt FROM knowledge").get() as
      | { cnt: number }
      | undefined
    return Number(row?.cnt ?? 0)
  }
}
