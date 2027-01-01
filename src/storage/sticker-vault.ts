import { inspectRasterImage } from "../media/sniff.js"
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

export interface StickerCandidateRecord {
  scope: string
  sha256: string
  dhash: string
  mimeType: string
  width: number
  height: number
  seenCount: number
  senders: string[]
  status: "observing" | "promoted" | "rejected"
  caption: string
  updatedAt: number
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

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function sliceEffectiveHashBody(buf: Uint8Array | Buffer): Uint8Array {
  if (buf.length >= 57 && Buffer.from(buf.subarray(0, 8)).equals(PNG_MAGIC)) {
    // Strip fixed 33-byte PNG signature+IHDR and 12-byte trailing IEND so header/trailer never dominate buckets
    return buf.subarray(33, buf.length - 12)
  }
  if (buf.length >= 32 && buf[0] === 0xff && buf[1] === 0xd8) {
    return buf.subarray(20, buf.length - 2)
  }
  return buf
}

export function computeBufferDHash(buf: Uint8Array | Buffer): string {
  const effective = sliceEffectiveHashBody(buf)
  if (effective.length === 0) return "0000000000000000"
  if (effective.length < 65) {
    // For tiny payloads (<65 payload bytes, e.g. 1x1 test PNGs), derive deterministic 64-bit fingerprint from SHA-256
    return sha256Hex(effective).slice(0, 16)
  }
  const buckets = new Float64Array(65)
  for (let b = 0; b < 65; b++) {
    const start = Math.floor((b * effective.length) / 65)
    const end = Math.max(start + 1, Math.floor(((b + 1) * effective.length) / 65))
    let sum = 0
    let cnt = 0
    for (let i = start; i < end && i < effective.length; i++) {
      sum += effective[i]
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
  static readonly CANDIDATE_MIN_SEEN = 3
  static readonly CANDIDATE_MIN_SENDERS = 2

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

    // Only apply fuzzy Hamming dedup when not a compressed raster image or when buffer has large uncompressed body
    const isCompressedRaster = Boolean(input.data && inspectRasterImage(Buffer.from(input.data)))

    if (!input.id) {
      const exact = this.sqlite.db
        .prepare("SELECT * FROM stickers WHERE scope = ? AND sha256 = ? LIMIT 1")
        .get(scope, sha256) as unknown as RawStickerRow | undefined
      if (exact) {
        return { sticker: toSticker(exact), deduplicated: true }
      }
      if (!isCompressedRaster) {
        const sameScope = this.sqlite.db
          .prepare("SELECT * FROM stickers WHERE scope = ? AND dhash != '' LIMIT 200")
          .all(scope) as unknown as RawStickerRow[]
        for (const candidate of sameScope) {
          if (hammingDistanceHex(candidate.dhash, dhash) <= 3) {
            return { sticker: toSticker(candidate), deduplicated: true }
          }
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

  observeCandidate(input: {
    scope: string
    senderId: string
    data: Buffer
    sha256?: string
    now?: number
  }): {
    eligible: boolean
    candidate?: StickerCandidateRecord
    readyToPromote: boolean
  } {
    const now = input.now ?? Date.now()
    if (input.data.length < 128 || input.data.length > 1_536_000) {
      return { eligible: false, readyToPromote: false }
    }
    const info = inspectRasterImage(input.data)
    if (!info) return { eligible: false, readyToPromote: false }
    const imgW = info.width ?? 0
    const imgH = info.height ?? 0

    // Meme / sticker geometry guard: reject tall screenshots or panoramic banners
    if (imgW > 0 && imgH > 0) {
      if (imgW < 48 || imgH < 48 || imgW > 720 || imgH > 720) {
        return { eligible: false, readyToPromote: false }
      }
      const ratio = imgW / imgH
      if (ratio < 0.45 || ratio > 2.2) {
        return { eligible: false, readyToPromote: false }
      }
    }

    const sha256 = input.sha256 || sha256Hex(input.data)
    const alreadyActive = this.sqlite.db
      .prepare("SELECT id FROM stickers WHERE scope = ? AND sha256 = ? LIMIT 1")
      .get(input.scope, sha256)
    if (alreadyActive) {
      return { eligible: false, readyToPromote: false }
    }

    const dhash = computeBufferDHash(input.data)
    const existing = this.sqlite.db
      .prepare("SELECT * FROM sticker_candidates WHERE scope = ? AND sha256 = ?")
      .get(input.scope, sha256) as Record<string, any> | undefined

    let senders: string[] = []
    let seenCount = 1
    let status: StickerCandidateRecord["status"] = "observing"
    let caption = ""

    if (existing) {
      try {
        senders = JSON.parse(existing.senders_json || "[]")
      } catch {
        senders = []
      }
      if (!senders.includes(input.senderId)) senders.push(input.senderId)
      seenCount = Number(existing.seen_count ?? 0) + 1
      status = (existing.status || "observing") as StickerCandidateRecord["status"]
      caption = String(existing.caption ?? "")
      this.sqlite.db
        .prepare(
          `UPDATE sticker_candidates
              SET seen_count = ?, senders_json = ?, updated_at = ?
            WHERE scope = ? AND sha256 = ?`,
        )
        .run(seenCount, JSON.stringify(senders), now, input.scope, sha256)
    } else {
      senders = [input.senderId]
      this.sqlite.db
        .prepare(
          `INSERT INTO sticker_candidates (
            scope, sha256, dhash, mime_type, width, height,
            seen_count, senders_json, status, caption, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'observing', '', ?)`,
        )
        .run(input.scope, sha256, dhash, info.mimeType, imgW, imgH, JSON.stringify(senders), now)
    }

    const candidate: StickerCandidateRecord = {
      scope: input.scope,
      sha256,
      dhash,
      mimeType: info.mimeType,
      width: imgW,
      height: imgH,
      seenCount,
      senders,
      status,
      caption,
      updatedAt: now,
    }

    const readyToPromote =
      status === "observing" &&
      seenCount >= StickerVault.CANDIDATE_MIN_SEEN &&
      senders.length >= StickerVault.CANDIDATE_MIN_SENDERS

    return { eligible: true, candidate, readyToPromote }
  }

  promoteCandidate(input: {
    scope: string
    sha256: string
    name: string
    tags: string[]
    description?: string
    activateImmediately?: boolean
    now?: number
  }): StickerRecord | undefined {
    const now = input.now ?? Date.now()
    const cand = this.sqlite.db
      .prepare("SELECT * FROM sticker_candidates WHERE scope = ? AND sha256 = ?")
      .get(input.scope, input.sha256) as Record<string, any> | undefined
    if (!cand) return undefined

    this.sqlite.db
      .prepare(
        "UPDATE sticker_candidates SET status = 'promoted', caption = ?, updated_at = ? WHERE scope = ? AND sha256 = ?",
      )
      .run(input.description ?? input.name, now, input.scope, input.sha256)

    const { sticker } = this.upsert({
      name: input.name,
      sha256: input.sha256,
      dhash: String(cand.dhash ?? ""),
      scope: input.scope,
      tags: input.tags,
      description: input.description ?? input.name,
      status: input.activateImmediately ? "active" : "pending",
      now,
    })
    return sticker
  }

  rejectCandidate(scope: string, sha256: string, reason = "", now = Date.now()): void {
    this.sqlite.db
      .prepare(
        "UPDATE sticker_candidates SET status = 'rejected', caption = ?, updated_at = ? WHERE scope = ? AND sha256 = ?",
      )
      .run(reason.slice(0, 120), now, scope, sha256)
  }

  listCandidates(filter: { scope?: string; status?: string } = {}): StickerCandidateRecord[] {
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
      .prepare(`SELECT * FROM sticker_candidates ${whereSql} ORDER BY updated_at DESC LIMIT 100`)
      .all(...params) as Array<Record<string, any>>
    return rows.map(r => ({
      scope: String(r.scope),
      sha256: String(r.sha256),
      dhash: String(r.dhash ?? ""),
      mimeType: String(r.mime_type ?? "image/png"),
      width: Number(r.width ?? 0),
      height: Number(r.height ?? 0),
      seenCount: Number(r.seen_count ?? 1),
      senders: (() => {
        try {
          return JSON.parse(r.senders_json || "[]")
        } catch {
          return []
        }
      })(),
      status: (r.status || "observing") as StickerCandidateRecord["status"],
      caption: String(r.caption ?? ""),
      updatedAt: Number(r.updated_at ?? 0),
    }))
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
