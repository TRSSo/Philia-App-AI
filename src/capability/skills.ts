import YAML from "yaml"
import type { AiSqliteDb } from "../storage/db.js"
import { makeId } from "../util.js"
import { normalizeRole, type RoleLevel, roleRank, type SkillRecord } from "./types.js"

interface RawSkillRow {
  id: string
  name: string
  description: string
  body_markdown: string
  allowed_tools_json: string
  min_role: string
  enabled: number
  updated_at: number
}

function toSkill(row: RawSkillRow): SkillRecord {
  let allowedTools: string[] = []
  try {
    const parsed = JSON.parse(row.allowed_tools_json)
    if (Array.isArray(parsed)) allowedTools = parsed.map(String)
  } catch {
    allowedTools = []
  }
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    bodyMarkdown: row.body_markdown,
    allowedTools,
    minRole: normalizeRole(row.min_role),
    enabled: Boolean(row.enabled),
    updatedAt: row.updated_at,
  }
}

export function parseSkillMarkdown(rawMarkdown: string): {
  name?: string
  description?: string
  allowedTools?: string[]
  minRole?: RoleLevel
  body: string
} {
  const normalized = rawMarkdown.replace(/\r\n/g, "\n").trim()
  if (!normalized.startsWith("---\n")) {
    return { body: normalized }
  }
  const endIdx = normalized.indexOf("\n---\n", 4)
  if (endIdx < 0) return { body: normalized }
  const fmText = normalized.slice(4, endIdx)
  const body = normalized.slice(endIdx + 5).trim()
  try {
    const fm = (YAML.parse(fmText) ?? {}) as Record<string, any>
    return {
      name: typeof fm.name === "string" ? fm.name.trim() : undefined,
      description: typeof fm.description === "string" ? fm.description.trim() : undefined,
      allowedTools: Array.isArray(fm.allowed_tools)
        ? fm.allowed_tools.map(String)
        : Array.isArray(fm.allowedTools)
          ? fm.allowedTools.map(String)
          : undefined,
      minRole:
        fm.min_role || fm.minRole ? normalizeRole(String(fm.min_role ?? fm.minRole)) : undefined,
      body,
    }
  } catch {
    return { body: normalized }
  }
}

export class SkillStore {
  constructor(private readonly sqlite: AiSqliteDb) {}

  upsert(input: {
    id?: string
    name?: string
    description?: string
    bodyMarkdown: string
    allowedTools?: string[]
    minRole?: RoleLevel
    enabled?: boolean
    now?: number
  }): SkillRecord {
    const parsed = parseSkillMarkdown(input.bodyMarkdown)
    const id = input.id?.trim() || makeId("skl")
    const name = (input.name || parsed.name || id).trim()
    const description = (input.description || parsed.description || name).trim()
    const allowedTools = input.allowedTools ?? parsed.allowedTools ?? []
    const minRole = input.minRole ?? parsed.minRole ?? "member"
    const enabled = input.enabled ?? true
    const now = input.now ?? Date.now()

    this.sqlite.db
      .prepare(
        `INSERT INTO skills (
          id, name, description, body_markdown, allowed_tools_json, min_role, enabled, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          body_markdown = excluded.body_markdown,
          allowed_tools_json = excluded.allowed_tools_json,
          min_role = excluded.min_role,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        name,
        description,
        parsed.body || input.bodyMarkdown.trim(),
        JSON.stringify(allowedTools),
        minRole,
        enabled ? 1 : 0,
        now,
      )
    return this.getByIdOrName(id)!
  }

  getByIdOrName(idOrName: string): SkillRecord | undefined {
    const row = this.sqlite.db
      .prepare("SELECT * FROM skills WHERE id = ? OR name = ? LIMIT 1")
      .get(idOrName, idOrName) as RawSkillRow | undefined
    return row ? toSkill(row) : undefined
  }

  listCatalogForTurn(opts: {
    callerRole: RoleLevel
    enabledSkills?: string[]
  }): Array<{ id: string; name: string; description: string }> {
    const all = this.list({ onlyEnabled: true })
    return all
      .filter(s => {
        if (roleRank(opts.callerRole) < roleRank(s.minRole)) return false
        if (
          opts.enabledSkills &&
          !opts.enabledSkills.includes("*") &&
          !opts.enabledSkills.includes(s.id) &&
          !opts.enabledSkills.includes(s.name)
        ) {
          return false
        }
        return true
      })
      .map(s => ({ id: s.id, name: s.name, description: s.description }))
  }

  loadSkillBody(
    idOrName: string,
    opts: { callerRole: RoleLevel; enabledSkills?: string[] },
  ): { ok: boolean; error?: string; skill?: SkillRecord } {
    const rec = this.getByIdOrName(idOrName)
    if (!rec?.enabled) return { ok: false, error: "SKILL_NOT_FOUND" }
    if (roleRank(opts.callerRole) < roleRank(rec.minRole)) {
      return { ok: false, error: "SKILL_ROLE_DENIED" }
    }
    if (
      opts.enabledSkills &&
      !opts.enabledSkills.includes("*") &&
      !opts.enabledSkills.includes(rec.id) &&
      !opts.enabledSkills.includes(rec.name)
    ) {
      return { ok: false, error: "SKILL_DISABLED_IN_GROUP" }
    }
    return { ok: true, skill: rec }
  }

  setEnabled(id: string, enabled: boolean): boolean {
    const res = this.sqlite.db
      .prepare("UPDATE skills SET enabled = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, Date.now(), id)
    return Number(res.changes) > 0
  }

  list(opts: { onlyEnabled?: boolean } = {}): SkillRecord[] {
    const rows = opts.onlyEnabled
      ? (this.sqlite.db
          .prepare("SELECT * FROM skills WHERE enabled = 1 ORDER BY name ASC")
          .all() as unknown as RawSkillRow[])
      : (this.sqlite.db
          .prepare("SELECT * FROM skills ORDER BY updated_at DESC")
          .all() as unknown as RawSkillRow[])
    return rows.map(toSkill)
  }

  delete(id: string): boolean {
    const res = this.sqlite.db.prepare("DELETE FROM skills WHERE id = ?").run(id)
    return Number(res.changes) > 0
  }
}
