import fs from "node:fs"
import path from "node:path"
import type { AiSqliteDb } from "../storage/db.js"
import { makeId } from "../util.js"

export interface ArtifactMeta {
  id: string
  scope: string
  kind: string
  toolName: string
  filename: string
  mimeType: string
  sizeBytes: number
  summary: string
  encoding: "utf8" | "base64"
  createdAt: number
  expiresAt: number
}

interface RawArtifactRow {
  id: string
  scope: string
  kind: string
  tool_name: string
  filename: string
  mime_type: string
  size_bytes: number
  summary: string
  inline_content: string | null
  disk_path: string | null
  encoding: string
  created_at: number
  expires_at: number
}

function toMeta(row: RawArtifactRow): ArtifactMeta {
  return {
    id: row.id,
    scope: row.scope,
    kind: row.kind,
    toolName: row.tool_name,
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    summary: row.summary,
    encoding: row.encoding === "base64" ? "base64" : "utf8",
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  }
}

export class ArtifactStore {
  readonly artifactDir: string
  readonly defaultTtlMs: number

  constructor(
    private readonly sqlite: AiSqliteDb,
    dataDir: string,
    opts: { defaultTtlMs?: number } = {},
  ) {
    this.artifactDir = path.join(dataDir, "artifacts")
    fs.mkdirSync(this.artifactDir, { recursive: true })
    this.defaultTtlMs = opts.defaultTtlMs ?? 7 * 24 * 3600 * 1000
  }

  storeText(input: {
    scope: string
    toolName?: string
    kind?: string
    filename?: string
    mimeType?: string
    content: string
    summary?: string
    now?: number
  }): ArtifactMeta {
    const id = makeId("art")
    const now = input.now ?? Date.now()
    const expiresAt = now + this.defaultTtlMs
    const buf = Buffer.from(input.content, "utf8")
    const filename = input.filename || `${id}.txt`
    const mimeType = input.mimeType || "text/plain; charset=utf-8"
    const summary =
      input.summary ||
      `${input.content.slice(0, 240)}${input.content.length > 240 ? "…" : ""} (total ${input.content.length} chars)`

    let inlineContent: string | null = null
    let diskPath: string | null = null
    if (buf.byteLength <= 16 * 1024) {
      inlineContent = input.content
    } else {
      diskPath = path.join(this.artifactDir, `${id}.dat`)
      fs.writeFileSync(diskPath, buf)
    }

    this.sqlite.db
      .prepare(
        `INSERT INTO artifacts (
          id, scope, kind, tool_name, filename, mime_type, size_bytes, summary,
          inline_content, disk_path, encoding, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'utf8', ?, ?)`,
      )
      .run(
        id,
        input.scope,
        input.kind || "tool_output",
        input.toolName || "",
        filename,
        mimeType,
        buf.byteLength,
        summary,
        inlineContent,
        diskPath,
        now,
        expiresAt,
      )

    return {
      id,
      scope: input.scope,
      kind: input.kind || "tool_output",
      toolName: input.toolName || "",
      filename,
      mimeType,
      sizeBytes: buf.byteLength,
      summary,
      encoding: "utf8",
      createdAt: now,
      expiresAt,
    }
  }

  storeBinary(input: {
    scope: string
    toolName?: string
    kind?: string
    filename: string
    mimeType: string
    data: Buffer | Uint8Array
    summary?: string
    now?: number
  }): ArtifactMeta {
    const id = makeId("art")
    const now = input.now ?? Date.now()
    const expiresAt = now + this.defaultTtlMs
    const buf = Buffer.isBuffer(input.data) ? input.data : Buffer.from(input.data)
    const diskPath = path.join(this.artifactDir, `${id}.bin`)
    fs.writeFileSync(diskPath, buf)
    const summary =
      input.summary || `${input.filename} (${buf.byteLength} bytes, ${input.mimeType})`

    this.sqlite.db
      .prepare(
        `INSERT INTO artifacts (
          id, scope, kind, tool_name, filename, mime_type, size_bytes, summary,
          inline_content, disk_path, encoding, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'base64', ?, ?)`,
      )
      .run(
        id,
        input.scope,
        input.kind || "binary",
        input.toolName || "",
        input.filename,
        input.mimeType,
        buf.byteLength,
        summary,
        diskPath,
        now,
        expiresAt,
      )

    return {
      id,
      scope: input.scope,
      kind: input.kind || "binary",
      toolName: input.toolName || "",
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: buf.byteLength,
      summary,
      encoding: "base64",
      createdAt: now,
      expiresAt,
    }
  }

  offloadIfLarge(input: {
    scope: string
    toolName: string
    output: string
    thresholdChars: number
  }): { offloaded: boolean; contextText: string; artifact?: ArtifactMeta } {
    if (input.output.length <= input.thresholdChars) {
      return { offloaded: false, contextText: input.output }
    }
    const preview = input.output.slice(0, Math.min(360, input.thresholdChars))
    const art = this.storeText({
      scope: input.scope,
      toolName: input.toolName,
      kind: "tool_output",
      filename: `${input.toolName.replace(/[^a-zA-Z0-9._-]/g, "_")}.txt`,
      content: input.output,
      summary: `${preview}…`,
    })
    const contextText = JSON.stringify({
      offloaded: true,
      artifact_id: art.id,
      total_chars: input.output.length,
      preview,
      hint: `工具输出较长已落盘，如需后续内容请调用 read_artifact({"artifact_id":"${art.id}","offset":${preview.length},"limit":1200})`,
    })
    return { offloaded: true, contextText, artifact: art }
  }

  private loadRawText(row: RawArtifactRow): string {
    if (row.inline_content !== null) return row.inline_content
    if (row.disk_path && fs.existsSync(row.disk_path)) {
      const buf = fs.readFileSync(row.disk_path)
      return row.encoding === "base64" ? buf.toString("base64") : buf.toString("utf8")
    }
    return ""
  }

  readSlice(opts: {
    id: string
    allowedScopes?: string[]
    offset?: number
    limit?: number
    adminBypass?: boolean
  }): {
    ok: boolean
    error?: string
    slice?: string
    totalChars?: number
    hasMore?: boolean
    nextOffset?: number
    meta?: ArtifactMeta
  } {
    const row = this.sqlite.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(opts.id) as
      | RawArtifactRow
      | undefined
    if (!row) return { ok: false, error: "ARTIFACT_NOT_FOUND" }
    if (!opts.adminBypass && opts.allowedScopes && !opts.allowedScopes.includes(row.scope)) {
      return { ok: false, error: "ARTIFACT_SCOPE_DENIED" }
    }

    const fullText = this.loadRawText(row)
    const offset = Math.max(0, Math.trunc(opts.offset ?? 0))
    const limit = Math.max(64, Math.min(4000, Math.trunc(opts.limit ?? 1200)))
    const slice = fullText.slice(offset, offset + limit)
    const nextOffset = offset + slice.length
    return {
      ok: true,
      slice,
      totalChars: fullText.length,
      hasMore: nextOffset < fullText.length,
      nextOffset,
      meta: toMeta(row),
    }
  }

  getContent(id: string):
    | {
        meta: ArtifactMeta
        content: string
      }
    | undefined {
    const row = this.sqlite.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as
      | RawArtifactRow
      | undefined
    if (!row) return undefined
    return {
      meta: toMeta(row),
      content: this.loadRawText(row),
    }
  }

  list(filter: { scope?: string; limit?: number } = {}): ArtifactMeta[] {
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100))
    const rows = filter.scope
      ? (this.sqlite.db
          .prepare("SELECT * FROM artifacts WHERE scope = ? ORDER BY created_at DESC LIMIT ?")
          .all(filter.scope, limit) as unknown as RawArtifactRow[])
      : (this.sqlite.db
          .prepare("SELECT * FROM artifacts ORDER BY created_at DESC LIMIT ?")
          .all(limit) as unknown as RawArtifactRow[])
    return rows.map(toMeta)
  }

  delete(id: string): boolean {
    const row = this.sqlite.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as
      | RawArtifactRow
      | undefined
    if (!row) return false
    if (row.disk_path) {
      try {
        if (fs.existsSync(row.disk_path)) fs.unlinkSync(row.disk_path)
      } catch {}
    }
    const res = this.sqlite.db.prepare("DELETE FROM artifacts WHERE id = ?").run(id)
    return Number(res.changes) > 0
  }

  count(): number {
    const row = this.sqlite.db.prepare("SELECT COUNT(*) AS cnt FROM artifacts").get() as
      | { cnt: number }
      | undefined
    return Number(row?.cnt ?? 0)
  }
}
