import fs from "node:fs"
import path from "node:path"
import type { MediaAttachment } from "../llm/types.js"
import type { AiSqliteDb } from "../storage/db.js"
import { safeFetch, sha256Hex } from "../util.js"

export interface CachedMediaEntry {
  sha256: string
  localPath: string
  mimeType: string
  sizeBytes: number
}

export class MediaCache {
  readonly mediaDir: string
  readonly maxItemBytes: number
  readonly maxTotalBytes: number

  constructor(
    private readonly sqlite: AiSqliteDb,
    dataDir: string,
    opts: { maxItemBytes?: number; maxTotalBytes?: number } = {},
  ) {
    this.mediaDir = path.join(dataDir, "media-cache")
    fs.mkdirSync(this.mediaDir, { recursive: true })
    this.maxItemBytes = opts.maxItemBytes ?? 8 * 1024 * 1024
    this.maxTotalBytes = opts.maxTotalBytes ?? 128 * 1024 * 1024
  }

  ingestBuffer(buf: Buffer, mimeType = "image/png", now = Date.now()): CachedMediaEntry {
    if (buf.byteLength > this.maxItemBytes) {
      throw new Error(`MEDIA_TOO_LARGE: 媒体大小超过限制 (${buf.byteLength} bytes)`)
    }
    const hash = sha256Hex(buf)
    const ext =
      mimeType.includes("jpeg") || mimeType.includes("jpg")
        ? ".jpg"
        : mimeType.includes("gif")
          ? ".gif"
          : mimeType.includes("webp")
            ? ".webp"
            : mimeType.includes("svg")
              ? ".svg"
              : ".bin"
    const localPath = path.join(this.mediaDir, `${hash}${ext}`)
    if (!fs.existsSync(localPath)) {
      fs.writeFileSync(localPath, buf)
    }
    this.sqlite.db
      .prepare(
        `INSERT INTO media_cache (sha256, local_path, mime_type, size_bytes, created_at, last_accessed_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(sha256) DO UPDATE SET last_accessed_at = excluded.last_accessed_at`,
      )
      .run(hash, localPath, mimeType, buf.byteLength, now, now)
    this.pruneIfNeeded()
    return { sha256: hash, localPath, mimeType, sizeBytes: buf.byteLength }
  }

  async ingestSource(
    src: string,
    opts: {
      mimeType?: string
      allowLocalhost?: boolean
      fetchImpl?: typeof fetch
    } = {},
  ): Promise<CachedMediaEntry> {
    if (src.startsWith("data:")) {
      const commaIdx = src.indexOf(",")
      if (commaIdx < 5) throw new Error("INVALID_DATA_URI")
      const header = src.slice(5, commaIdx)
      const rawMime = header.split(";")[0]?.trim()
      const mime = rawMime || opts.mimeType || "application/octet-stream"
      const buf = Buffer.from(src.slice(commaIdx + 1), "base64")
      return this.ingestBuffer(buf, mime)
    }
    if (src.startsWith("base64://")) {
      const buf = Buffer.from(src.slice("base64://".length), "base64")
      return this.ingestBuffer(buf, opts.mimeType || "image/png")
    }
    if (/^https?:\/\//i.test(src)) {
      const res = await safeFetch(
        src,
        { method: "GET", allowLocalhost: opts.allowLocalhost },
        opts.fetchImpl,
      )
      if (!res.ok) throw new Error(`MEDIA_FETCH_HTTP_${res.status}`)
      const mime =
        res.headers.get("content-type")?.split(";")[0]?.trim() || opts.mimeType || "image/png"
      const arr = await res.arrayBuffer()
      return this.ingestBuffer(Buffer.from(arr), mime)
    }
    throw new Error("UNSUPPORTED_MEDIA_SOURCE: 仅支持 http(s)、data: 或 base64:// 媒体源")
  }

  toAttachment(sha256: string, now = Date.now()): MediaAttachment | undefined {
    const row = this.sqlite.db.prepare("SELECT * FROM media_cache WHERE sha256 = ?").get(sha256) as
      | {
          sha256: string
          local_path: string
          mime_type: string
          size_bytes: number
        }
      | undefined
    if (!row || !fs.existsSync(row.local_path)) return undefined
    this.sqlite.db
      .prepare("UPDATE media_cache SET last_accessed_at = ? WHERE sha256 = ?")
      .run(now, sha256)
    const buf = fs.readFileSync(row.local_path)
    return {
      sha256: row.sha256,
      mimeType: row.mime_type,
      base64Data: buf.toString("base64"),
    }
  }

  private pruneIfNeeded(): void {
    const totalRow = this.sqlite.db
      .prepare("SELECT COALESCE(SUM(size_bytes), 0) AS total FROM media_cache")
      .get() as { total: number } | undefined
    let total = Number(totalRow?.total ?? 0)
    if (total <= this.maxTotalBytes) return

    const oldest = this.sqlite.db
      .prepare(
        "SELECT sha256, local_path, size_bytes FROM media_cache ORDER BY last_accessed_at ASC LIMIT 50",
      )
      .all() as Array<{
      sha256: string
      local_path: string
      size_bytes: number
    }>
    for (const item of oldest) {
      if (total <= this.maxTotalBytes) break
      try {
        if (fs.existsSync(item.local_path)) fs.unlinkSync(item.local_path)
      } catch {}
      this.sqlite.db.prepare("DELETE FROM media_cache WHERE sha256 = ?").run(item.sha256)
      total -= item.size_bytes
    }
  }
}
