import type { AiSqliteDb } from "../storage/db.js"
import { makeId, sha256Hex } from "../util.js"
import { DEFAULT_ANTI_SLOP_CLICHES, OFFICIAL_PERSONA_TEMPLATES } from "./presets.js"
import type {
  PersonaBindingRecord,
  PersonaBindingScopeType,
  PersonaDialogueExample,
  PersonaIdentitySpec,
  PersonaRecord,
  PersonaRegisterSpec,
  PersonaUpsertInput,
  PersonaVoiceSpec,
} from "./types.js"

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw.trim()) return fallback
  try {
    const parsed = JSON.parse(raw)
    return parsed ?? fallback
  } catch {
    return fallback
  }
}

export function compilePersonaSoulBlock(opts: {
  persona: Pick<
    PersonaRecord,
    "name" | "tagline" | "prompt" | "identity" | "voice" | "examples" | "register"
  >
  scene: "group" | "private"
}): string {
  const { persona, scene } = opts
  const sections: string[] = []

  const headerTitle = persona.tagline?.trim()
    ? `# 角色设定：${persona.name.trim()} — ${persona.tagline.trim()}`
    : `# 角色设定：${persona.name.trim()}`
  sections.push(headerTitle)
  sections.push(persona.prompt.trim())

  const idSpec = persona.identity ?? {}
  const idLines: string[] = []
  if (idSpec.roleTitle?.trim()) idLines.push(`- 身份定位：${idSpec.roleTitle.trim()}`)
  if (idSpec.background?.trim()) idLines.push(`- 背景底色：${idSpec.background.trim()}`)
  if (idSpec.coreValues?.length) {
    idLines.push(
      `- 核心准则：${idSpec.coreValues
        .map(v => v.trim())
        .filter(Boolean)
        .join("；")}`,
    )
  }
  if (idSpec.boundaries?.length) {
    idLines.push(
      `- 行为边界：${idSpec.boundaries
        .map(v => v.trim())
        .filter(Boolean)
        .join("；")}`,
    )
  }
  if (idLines.length > 0) {
    sections.push(["## 人格内核", ...idLines].join("\n"))
  }

  const voice = persona.voice ?? {}
  const banned = [
    ...new Set([
      ...DEFAULT_ANTI_SLOP_CLICHES,
      ...(voice.bannedCliches ?? []).map(s => s.trim()).filter(Boolean),
    ]),
  ]
  const voiceLines: string[] = []
  if (voice.tone?.trim()) voiceLines.push(`- 语气质感：${voice.tone.trim()}`)
  if (voice.pacing?.trim()) voiceLines.push(`- 节奏与篇幅：${voice.pacing.trim()}`)
  if (voice.catchphrases?.length) {
    voiceLines.push(
      `- 自然口癖（仅在语境契合时偶尔点缀，严禁每句机械复读）：${voice.catchphrases.join("、")}`,
    )
  }
  voiceLines.push(
    `- 去客服腔与反套话禁令：严禁出现“${banned.slice(0, 12).join("”“")}”等机械套话；日常即时通讯闲聊禁止无故使用标题党编号列表或公文总结腔。`,
  )
  sections.push(["## 说话方式与IM表达规范", ...voiceLines].join("\n"))

  const reg = persona.register ?? {}
  const sceneRegister =
    scene === "group"
      ? reg.groupStyle?.trim() ||
        "群聊场景保持短促自然的真人熟人感，不抢话、不刷屏长文；面对多人发言注意区分不同发言者。"
      : reg.privateStyle?.trim() ||
        "私聊场景保持专注、温和、坦诚的一对一交流感，按对方节奏细致回应。"
  const seriousRule =
    reg.seriousTaskRule?.trim() ||
    "骨在神先原则：凡涉及代码编写、报错排障、数值计算、工具核查与严肃求助，事实与逻辑准确度永远第一，自动收起玩笑、口癖与表情包标签。"

  sections.push(
    [
      `## 当前场景语域（${scene === "group" ? "群聊" : "私聊"}）`,
      `- 场景分寸：${sceneRegister}`,
      `- 严肃任务切换（骨在神先）：${seriousRule}`,
      '- 互动感知：若用户消息附带 `<interaction_state>`，请结合其中的关系阶段（guarded/stranger/familiar/banter/close）、当前状态与 `serious_override` 调整亲疏分寸；若 `allow_no_reply="true"` 且群聊消息并非对你说话、插话毫无价值，可仅输出 `[NO_REPLY]` 保持安静。',
      '- 零往返表情联动：仅在轻松闲聊且 `serious_override="false"` 时，可在回复末尾附带至多 1 个 `[表情:情绪或标签]`（如 `[表情:点赞]`），系统会自动匹配表情包并剥离该标记；严肃技术回复严禁附带。',
    ].join("\n"),
  )

  const matchedExamples = (persona.examples ?? [])
    .filter(ex => ex.user?.trim() && ex.assistant?.trim() && (!ex.scene || ex.scene === scene))
    .slice(0, 3)
  if (matchedExamples.length > 0) {
    const exLines = matchedExamples.map(
      (ex, idx) =>
        `示例${idx + 1} — 用户：${ex.user.trim()}\n示例${idx + 1} — 回复：${ex.assistant.trim()}`,
    )
    sections.push(["## 语气标尺示例（仅参考语感，切勿照搬内容）", ...exLines].join("\n\n"))
  }

  return sections.join("\n\n")
}

export class PersonaStore {
  constructor(private readonly sqlite: AiSqliteDb) {}

  seedOfficialDefaults(defaultName: string, defaultPrompt: string): void {
    const existingIds = new Set(
      (
        this.sqlite.db.prepare("SELECT id FROM personas").all() as Array<{
          id: string
        }>
      ).map(r => String(r.id)),
    )

    if (existingIds.size === 0) {
      const baseTemplate = OFFICIAL_PERSONA_TEMPLATES[0]
      this.upsert({
        ...baseTemplate,
        id: "default",
        name: defaultName || baseTemplate.name,
        prompt: defaultPrompt || baseTemplate.prompt,
        isBuiltin: false,
      })
    }

    for (const tpl of OFFICIAL_PERSONA_TEMPLATES) {
      if (!existingIds.has(tpl.id)) {
        this.upsert({
          ...tpl,
          id: tpl.id,
          isBuiltin: true,
        })
      }
    }
  }

  private rowToPersona(r: Record<string, any>): PersonaRecord {
    const identity = safeParseJson<PersonaIdentitySpec>(r.identity_json, {})
    const voice = safeParseJson<PersonaVoiceSpec>(r.voice_json, {})
    const examples = safeParseJson<PersonaDialogueExample[]>(r.examples_json, [])
    const register = safeParseJson<PersonaRegisterSpec>(r.register_json, {})
    const aliases = safeParseJson<string[]>(r.aliases_json, [])
    const interestTags = safeParseJson<string[]>(r.interest_tags_json, [])
    const rec: PersonaRecord = {
      id: String(r.id),
      name: String(r.name),
      prompt: String(r.prompt),
      temperature: Number(r.temperature ?? 0.7),
      voiceEnabled: Boolean(r.voice_enabled),
      tagline: String(r.tagline ?? ""),
      identity: identity && typeof identity === "object" ? identity : {},
      voice: voice && typeof voice === "object" ? voice : {},
      examples: Array.isArray(examples) ? examples : [],
      register: register && typeof register === "object" ? register : {},
      aliases: Array.isArray(aliases) ? aliases.map(String).filter(Boolean) : [],
      interestTags: Array.isArray(interestTags) ? interestTags.map(String).filter(Boolean) : [],
      compiledHash: String(r.compiled_hash ?? ""),
      isBuiltin: Boolean(r.is_builtin),
      updatedAt: Number(r.updated_at ?? 0),
    }
    if (!rec.compiledHash) {
      rec.compiledHash = sha256Hex(compilePersonaSoulBlock({ persona: rec, scene: "group" })).slice(
        0,
        16,
      )
    }
    return rec
  }

  list(): PersonaRecord[] {
    const rows = this.sqlite.db
      .prepare("SELECT * FROM personas ORDER BY is_builtin ASC, updated_at ASC")
      .all() as Array<Record<string, any>>
    return rows.map(r => this.rowToPersona(r))
  }

  getById(id: string): PersonaRecord | undefined {
    const row = this.sqlite.db.prepare("SELECT * FROM personas WHERE id = ?").get(id) as
      | Record<string, any>
      | undefined
    return row ? this.rowToPersona(row) : undefined
  }

  findByIdOrName(token: string): PersonaRecord | undefined {
    const needle = token.trim().toLowerCase()
    if (!needle) return undefined
    const all = this.list()
    return (
      all.find(p => p.id.toLowerCase() === needle) ||
      all.find(p => p.name.toLowerCase() === needle) ||
      all.find(p => p.aliases.some(a => a.toLowerCase() === needle))
    )
  }

  upsert(input: PersonaUpsertInput): PersonaRecord {
    const id = input.id?.trim() || makeId("prs")
    const existing = this.getById(id)
    const now = Date.now()

    const name = input.name?.trim() || existing?.name || "Philia"
    const prompt = input.prompt?.trim() || existing?.prompt || ""
    const temperature = Math.max(
      0,
      Math.min(2, Number(input.temperature ?? existing?.temperature ?? 0.7)),
    )
    const voiceEnabled = Boolean(input.voiceEnabled ?? existing?.voiceEnabled ?? false)
    const tagline = (input.tagline ?? existing?.tagline ?? "").trim()
    const identity = input.identity ?? existing?.identity ?? {}
    const voice = input.voice ?? existing?.voice ?? {}
    const examples = input.examples ?? existing?.examples ?? []
    const register = input.register ?? existing?.register ?? {}
    const aliases = (input.aliases ?? existing?.aliases ?? []).map(a => a.trim()).filter(Boolean)
    const interestTags = (input.interestTags ?? existing?.interestTags ?? [])
      .map(t => t.trim())
      .filter(Boolean)
    const isBuiltin = Boolean(input.isBuiltin ?? existing?.isBuiltin ?? false)

    const compiledHash = sha256Hex(
      compilePersonaSoulBlock({
        persona: { name, tagline, prompt, identity, voice, examples, register },
        scene: "group",
      }),
    ).slice(0, 16)

    this.sqlite.db
      .prepare(
        `INSERT INTO personas (
          id, name, prompt, temperature, voice_enabled, tagline,
          identity_json, voice_json, examples_json, register_json,
          aliases_json, interest_tags_json, compiled_hash, is_builtin, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          prompt = excluded.prompt,
          temperature = excluded.temperature,
          voice_enabled = excluded.voice_enabled,
          tagline = excluded.tagline,
          identity_json = excluded.identity_json,
          voice_json = excluded.voice_json,
          examples_json = excluded.examples_json,
          register_json = excluded.register_json,
          aliases_json = excluded.aliases_json,
          interest_tags_json = excluded.interest_tags_json,
          compiled_hash = excluded.compiled_hash,
          is_builtin = excluded.is_builtin,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        name,
        prompt,
        temperature,
        voiceEnabled ? 1 : 0,
        tagline,
        JSON.stringify(identity),
        JSON.stringify(voice),
        JSON.stringify(examples),
        JSON.stringify(register),
        JSON.stringify(aliases),
        JSON.stringify(interestTags),
        compiledHash,
        isBuiltin ? 1 : 0,
        now,
      )

    return this.getById(id)!
  }

  delete(id: string): boolean {
    if (id === "default") return false
    const existing = this.getById(id)
    if (existing?.isBuiltin) return false
    this.sqlite.db.prepare("DELETE FROM persona_bindings WHERE persona_id = ?").run(id)
    const res = this.sqlite.db.prepare("DELETE FROM personas WHERE id = ?").run(id)
    return Number(res.changes) > 0
  }

  listBindings(scopeType?: PersonaBindingScopeType): PersonaBindingRecord[] {
    const rows = scopeType
      ? (this.sqlite.db
          .prepare("SELECT * FROM persona_bindings WHERE scope_type = ? ORDER BY updated_at DESC")
          .all(scopeType) as Array<Record<string, any>>)
      : (this.sqlite.db
          .prepare("SELECT * FROM persona_bindings ORDER BY updated_at DESC")
          .all() as Array<Record<string, any>>)
    return rows.map(r => ({
      scopeType: String(r.scope_type) as PersonaBindingScopeType,
      scopeId: String(r.scope_id),
      personaId: String(r.persona_id),
      updatedBy: String(r.updated_by ?? ""),
      updatedAt: Number(r.updated_at ?? 0),
    }))
  }

  getBinding(
    scopeType: PersonaBindingScopeType,
    scopeId: string,
  ): PersonaBindingRecord | undefined {
    const row = this.sqlite.db
      .prepare("SELECT * FROM persona_bindings WHERE scope_type = ? AND scope_id = ?")
      .get(scopeType, scopeId) as Record<string, any> | undefined
    if (!row) return undefined
    return {
      scopeType: String(row.scope_type) as PersonaBindingScopeType,
      scopeId: String(row.scope_id),
      personaId: String(row.persona_id),
      updatedBy: String(row.updated_by ?? ""),
      updatedAt: Number(row.updated_at ?? 0),
    }
  }

  setBinding(input: {
    scopeType: PersonaBindingScopeType
    scopeId: string
    personaId: string
    updatedBy?: string
  }): PersonaBindingRecord {
    const now = Date.now()
    this.sqlite.db
      .prepare(
        `INSERT INTO persona_bindings (scope_type, scope_id, persona_id, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(scope_type, scope_id) DO UPDATE SET
           persona_id = excluded.persona_id,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(input.scopeType, input.scopeId, input.personaId, input.updatedBy ?? "", now)
    return this.getBinding(input.scopeType, input.scopeId)!
  }

  deleteBinding(scopeType: PersonaBindingScopeType, scopeId: string): boolean {
    const res = this.sqlite.db
      .prepare("DELETE FROM persona_bindings WHERE scope_type = ? AND scope_id = ?")
      .run(scopeType, scopeId)
    return Number(res.changes) > 0
  }

  resolveForTurn(opts: {
    scene: "group" | "private"
    groupId?: string
    userId: string
    policyPersonaId?: string
    fallbackName: string
    fallbackPrompt: string
  }): PersonaRecord {
    const all = this.list()
    const byId = (id?: string) => (id ? all.find(p => p.id === id) : undefined)

    if (opts.scene === "group" && opts.groupId) {
      const groupBound = this.getBinding("group", opts.groupId)
      const hit = byId(opts.policyPersonaId) || byId(groupBound?.personaId)
      if (hit) return hit
    } else {
      const userBound = this.getBinding("user", opts.userId)
      const hit = byId(userBound?.personaId)
      if (hit) return hit
    }

    const globalBound = this.getBinding("global", "default")
    return (
      byId(globalBound?.personaId) ||
      byId("default") ||
      all[0] || {
        id: "default",
        name: opts.fallbackName,
        prompt: opts.fallbackPrompt,
        temperature: 0.7,
        voiceEnabled: false,
        tagline: "",
        identity: {},
        voice: {},
        examples: [],
        register: {},
        aliases: [],
        interestTags: [],
        compiledHash: "",
        isBuiltin: false,
        updatedAt: 0,
      }
    )
  }
}
