import { makeId, sha256Hex } from "../util.js"
import type { AiSqliteDb } from "./db.js"

export type StickerStatus = "active" | "pending" | "blocked"

export interface StickerRecord {
  id: string
  name: string
  sha256: string
  dhash: string
  scope: string
  tags: string[]
  description: string
  urlOrPath: string
  status: StickerStatus
  usageCount: number
  lastUsedAt: number
  createdAt: number
}

interface RawStickerRow {
  id: string
  name: string
  sha256: string
  dhash: string
  scope: string
  tags_json: string
  description: string
  url_or_path: string
  status: string
  usage_count: number
  last_used_at: number
  created_at: number
}

function toSticker(row: RawStickerRow): StickerRecord {
  let tags: string[] = []
  try {
    const parsed = JSON.parse(row.tags_json)
    if (Array.isArray(parsed)) tags = parsed.map(String)
  } catch {
    tags = []
  }
  return {
    id: row.id,
    name: row.name,
    sha256: row.sha256,
    dhash: row.dhash,
    scope: row.scope,
    tags,
    description: row.description,
    urlOrPath: row.url_or_path,
    status: (row.status || "active") as StickerStatus,
    usageCount: row.usage_count,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
  }
}

export function computeBufferDHash(buf: Uint8Array | Buffer): string {
  if (buf.length === 0) return "0000000000000000"
  const buckets = new Float64Array(65)
  for (let b = 0; b < 65; b++) {
    const start = Math.floor((b * buf.length) / 65)
    const end = Math.max(start + 1, Math.floor(((b + 1) * buf.length) / 65))
    let sum = 0
    let cnt = 0
    for (let i = start; i < end && i < buf.length; i++) {
      sum += buf[i]
      cnt++
    }
    buckets[b] = cnt > 0 ? sum / cnt : 0
  }
  let bits = 0n
  for (let i = 0; i < 64; i++) {
    if (buckets[i] < buckets[i + 1]) {
      bits |= 1n << BigInt(i)
    }
  }
  return bits.toString(16).padStart(16, "0")
}

export function hammingDistanceHex(a: string, b: string): number {
  if (!a || !b || a.length !== 16 || b.length !== 16) return 64
  try {
    let xor = BigInt(`0x${a}`) ^ BigInt(`0x${b}`)
    let dist = 0
    while (xor > 0n) {
      dist += Number(xor & 1n)
      xor >>= 1n
    }
    return dist
  } catch {
    return 64
  }
}

export class StickerVault {
  constructor(private readonly sqlite: AiSqliteDb) {}

  upsert(input: {
    id?: string
    name: string
    sha256?: string
    dhash?: string
    data?: Buffer | Uint8Array
    scope?: string
    tags?: string[]
    description?: string
    urlOrPath?: string
    status?: StickerStatus
    now?: number
  }): { sticker: StickerRecord; deduplicated: boolean } {
    const now = input.now ?? Date.now()
    const scope = input.scope || "global_public"
    const sha256 =
      input.sha256 ||
      (input.data ? sha256Hex(input.data) : sha256Hex(`${input.name}:${input.urlOrPath ?? ""}`))
    const dhash = input.dhash || (input.data ? computeBufferDHash(input.data) : sha256.slice(0, 16))
    const tags = (input.tags ?? []).map(t => t.trim()).filter(Boolean)

    if (!input.id) {
      const exact = this.sqlite.db
        .prepare("SELECT * FROM stickers WHERE scope = ? AND sha256 = ? LIMIT 1")
        .get(scope, sha256) as unknown as RawStickerRow | undefined
      if (exact) {
        return { sticker: toSticker(exact), deduplicated: true }
      }
      const sameScope = this.sqlite.db
        .prepare("SELECT * FROM stickers WHERE scope = ? AND dhash != '' LIMIT 200")
        .all(scope) as unknown as RawStickerRow[]
      for (const candidate of sameScope) {
        if (hammingDistanceHex(candidate.dhash, dhash) <= 3) {
          return { sticker: toSticker(candidate), deduplicated: true }
        }
      }
    }

    const id = input.id || makeId("stk")
    const existing = this.sqlite.db
      .prepare("SELECT * FROM stickers WHERE id = ?")
      .get(id) as unknown as RawStickerRow | undefined

    if (existing) {
      this.sqlite.db
        .prepare(
          `UPDATE stickers
             SET name = ?,
                 sha256 = ?,
                 dhash = ?,
                 scope = ?,
                 tags_json = ?,
                 description = ?,
                 url_or_path = ?,
                 status = ?
           WHERE id = ?`,
        )
        .run(
          input.name.trim(),
          sha256,
          dhash,
          scope,
          JSON.stringify(tags),
          input.description ?? existing.description,
          input.urlOrPath ?? existing.url_or_path,
          input.status ?? existing.status,
          id,
        )
    } else {
      this.sqlite.db
        .prepare(
          `INSERT INTO stickers (
            id, name, sha256, dhash, scope, tags_json, description, url_or_path, status,
            usage_count, last_used_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`,
        )
        .run(
          id,
          input.name.trim(),
          sha256,
          dhash,
          scope,
          JSON.stringify(tags),
          input.description ?? "",
          input.urlOrPath ?? "",
          input.status ?? "active",
          now,
        )
    }
    const row = this.sqlite.db
      .prepare("SELECT * FROM stickers WHERE id = ?")
      .get(id) as unknown as RawStickerRow
    return { sticker: toSticker(row), deduplicated: false }
  }

  selectMatching(opts: {
    query: string
    scene: "group" | "private"
    groupId?: string
    cooldownMs?: number
    now?: number
  }): StickerRecord | undefined {
    const now = opts.now ?? Date.now()
    const cooldownMs = opts.cooldownMs ?? 120_000
    const scopes =
      opts.scene === "group" && opts.groupId
        ? ["global_public", `group:${opts.groupId}`]
        : ["global_public"]
    const placeholders = scopes.map(() => "?").join(", ")
    const rows = this.sqlite.db
      .prepare(
        `SELECT * FROM stickers
          WHERE scope IN (${placeholders})
            AND status = 'active'
          ORDER BY last_used_at ASC, usage_count ASC
          LIMIT 100`,
      )
      .all(...scopes) as unknown as RawStickerRow[]

    const needle = opts.query.trim().toLowerCase()
    for (const row of rows) {
      if (row.last_used_at > 0 && now - row.last_used_at < cooldownMs) continue
      const rec = toSticker(row)
      const hay = `${rec.name} ${rec.description} ${rec.tags.join(" ")}`.toLowerCase()
      if (!needle || hay.includes(needle) || rec.tags.some(t => needle.includes(t.toLowerCase()))) {
        this.sqlite.db
          .prepare(
            "UPDATE stickers SET usage_count = usage_count + 1, last_used_at = ? WHERE id = ?",
          )
          .run(now, rec.id)
        return { ...rec, usageCount: rec.usageCount + 1, lastUsedAt: now }
      }
    }
    return undefined
  }

  list(filter: { scope?: string; status?: string } = {}): StickerRecord[] {
    const clauses: string[] = []
    const params: string[] = []
    if (filter.scope) {
      clauses.push("scope = ?")
      params.push(filter.scope)
    }
    if (filter.status) {
      clauses.push("status = ?")
      params.push(filter.status)
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""
    const rows = this.sqlite.db
      .prepare(`SELECT * FROM stickers ${whereSql} ORDER BY created_at DESC LIMIT 200`)
      .all(...params) as unknown as RawStickerRow[]
    return rows.map(toSticker)
  }

  delete(id: string): boolean {
    const res = this.sqlite.db.prepare("DELETE FROM stickers WHERE id = ?").run(id)
    return Number(res.changes) > 0
  }
}
