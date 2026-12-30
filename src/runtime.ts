import path from "node:path"
import type { Client } from "philia/connect/common"
import type { BaseContext } from "philia/plugin/context.js"
import {
  BUILTIN_PRESETS,
  type BuiltinCapabilitiesConfig,
  type BuiltinPresetItem,
  DEFAULT_BUILTIN_CONFIG,
  executeTimeAndCalc,
  extractReadableMarkdown,
  fetchTextWithCap,
  generateImageViaProvider,
  isEligibleForTtsVoice,
  listEnabledBuiltinCapabilityViews,
  normalizeBuiltinConfig,
  ReminderScheduler,
  runBuiltinWebSearch,
  synthesizeTtsSpeechViaProvider,
} from "./builtin/index.js"
import { DomainDelegateManager, type PeerCapabilityView } from "./capability/delegate.js"
import { McpStdioPool } from "./capability/mcp/stdio.js"
import { McpStreamableHttpClient } from "./capability/mcp/streamable-http.js"
import { FROZEN_META_TOOLS } from "./capability/meta-tools.js"
import { DualGateSecurityManager } from "./capability/security.js"
import { SkillStore } from "./capability/skills.js"
import {
  type ExecutionSecurityContext,
  type McpServerRecord,
  type McpToolItem,
  normalizeRole,
  type RoleLevel,
  roleRank,
  type SideEffectLevel,
} from "./capability/types.js"
import {
  type AISectionConfig,
  type ProviderConfig,
  type ProviderProtocol,
  type RoutingConfig,
  resolveAISectionConfig,
} from "./config.js"
import { GroupCommitSlot } from "./group/commit-slot.js"
import { UserMessageDebouncer } from "./group/debounce.js"
import { GroupContextRingBuffer } from "./group/delta-envelope.js"
import { GroupLoopBreaker } from "./group/loop-breaker.js"
import { AmbientWillingnessGate } from "./group/willingness-gate.js"
import { LlmGateway } from "./llm/gateway.js"
import { assembleDynamicUserTurn, buildStableSystemPrompt } from "./llm/prompt-assembler.js"
import type { ChatMessage, MediaAttachment, TokenUsage } from "./llm/types.js"
import { ArtifactStore } from "./media/artifact-store.js"
import { MediaCache } from "./media/cache.js"
import {
  type OutboundRasterAttachment,
  type OutboundVoiceBubble,
  type PlannedDelivery,
  planOutboundDelivery,
} from "./media/delivery.js"
import { decodeWireBinary, inspectRasterImage } from "./media/sniff.js"
import { AiSqliteDb } from "./storage/db.js"
import { KnowledgeRagStore } from "./storage/knowledge-rag.js"
import {
  type MemoryKind,
  type MemoryScope,
  resolveReadableScopes,
  ScopedMemoryStore,
} from "./storage/scoped-memory.js"
import { StickerVault } from "./storage/sticker-vault.js"
import { type CancelToken, isRedactedPlaceholder, makeId, maskSecret, SECRET_MASK } from "./util.js"

export interface PersonaRecord {
  id: string
  name: string
  prompt: string
  temperature: number
  voiceEnabled: boolean
  updatedAt: number
}

export interface GroupPolicyRecord {
  groupId: string
  personaId?: string
  triggerMode: "mention" | "prefix" | "ambient" | "disabled"
  ambientEnabled: boolean
  enabledDelegates: string[]
  enabledSkills: string[]
  rateLimitPerMin: number
  updatedAt: number
}

export interface AiTraceEvent {
  id: string
  ts: number
  sessionId: string
  scene: string
  stage: "route" | "context" | "llm" | "tool" | "delegate" | "artifact" | "reply" | "error"
  summary: string
  durationMs?: number
  providerId?: string
  model?: string
  tokenUsage?: TokenUsage
  payloadJson?: string
}

export interface MaskedBuiltinCapabilitiesConfig
  extends Omit<BuiltinCapabilitiesConfig, "webSearch"> {
  webSearch: Omit<BuiltinCapabilitiesConfig["webSearch"], "apiKey"> & {
    hasApiKey: boolean
    apiKeyPreview?: string
  }
}

interface TurnMediaBag {
  outboundImages: OutboundRasterAttachment[]
  stickerSent: boolean
  imageGenCount: number
  toolTainted: boolean
}

const SENSITIVE_HEADER_RE = /(authorization|api[-_]?key|token|secret|cookie)/i

let latestRuntime: AiRuntime | undefined

export function setActiveAiRuntime(rt?: AiRuntime): void {
  latestRuntime = rt
}

export function getActiveAiRuntime(): AiRuntime | undefined {
  return latestRuntime
}

export class AiRuntime {
  readonly dataDir: string
  readonly sqlite: AiSqliteDb
  readonly memories: ScopedMemoryStore
  readonly knowledge: KnowledgeRagStore
  readonly stickers: StickerVault
  readonly mediaCache: MediaCache
  readonly artifacts: ArtifactStore
  readonly skills: SkillStore
  readonly delegates: DomainDelegateManager
  readonly reminders: ReminderScheduler
  readonly mcpStdio: McpStdioPool
  readonly mcpHttp: McpStreamableHttpClient
  readonly security: DualGateSecurityManager
  readonly gateway: LlmGateway
  readonly ringBuffer: GroupContextRingBuffer
  readonly debouncer: UserMessageDebouncer<{ messageId?: string; media?: MediaAttachment[] }>
  readonly commitSlot: GroupCommitSlot
  readonly loopBreaker: GroupLoopBreaker
  readonly willingnessGate: AmbientWillingnessGate

  private aiSection: AISectionConfig
  private getImplContexts: () => BaseContext[]
  private fetchImpl?: typeof fetch
  private sessionHistories = new Map<string, ChatMessage[]>()
  private traceFollowers = new Map<Client, string>()
  private closed = false

  constructor(opts: {
    dataDir?: string
    aiConfig?: Partial<AISectionConfig>
    getImplContexts?: () => BaseContext[]
    fetchImpl?: typeof fetch
  }) {
    this.dataDir = opts.dataDir || path.resolve(process.cwd(), "data", "Philia-App-AI")
    this.aiSection = resolveAISectionConfig(opts.aiConfig)
    this.getImplContexts = opts.getImplContexts ?? (() => [])
    this.fetchImpl = opts.fetchImpl
    this.sqlite = new AiSqliteDb(this.dataDir)
    this.memories = new ScopedMemoryStore(this.sqlite)
    this.knowledge = new KnowledgeRagStore(this.sqlite)
    this.stickers = new StickerVault(this.sqlite)
    this.mediaCache = new MediaCache(this.sqlite, this.dataDir)
    this.artifacts = new ArtifactStore(this.sqlite, this.dataDir)
    this.skills = new SkillStore(this.sqlite)
    this.delegates = new DomainDelegateManager(this.sqlite, this.getImplContexts, {
      allowLocalhost: () => this.aiSection.groupTrigger.allowLocalhostEndpoints,
      fetchImpl: opts.fetchImpl,
    })
    this.mcpStdio = new McpStdioPool()
    this.mcpHttp = new McpStreamableHttpClient({
      allowLocalhost: () => this.aiSection.groupTrigger.allowLocalhostEndpoints,
      fetchImpl: opts.fetchImpl,
    })
    this.security = new DualGateSecurityManager(this.sqlite)

    const savedRouting = this.loadSavedRouting()
    this.gateway = new LlmGateway({
      routing: savedRouting,
      providers: this.listProvidersRaw(),
      allowLocalhostGlobal: this.aiSection.groupTrigger.allowLocalhostEndpoints,
      fetchImpl: opts.fetchImpl,
    })

    this.ringBuffer = new GroupContextRingBuffer(40)
    this.debouncer = new UserMessageDebouncer({
      idleMs: this.aiSection.groupTrigger.debounceIdleMs,
      maxWaitMs: this.aiSection.groupTrigger.debounceMaxWaitMs,
    })
    this.commitSlot = new GroupCommitSlot()
    this.loopBreaker = new GroupLoopBreaker(this.aiSection.groupTrigger.botLoopMaxExchangesPerMin)
    this.willingnessGate = new AmbientWillingnessGate(this.gateway)
    this.reminders = new ReminderScheduler(this.sqlite, {
      isGroupMuted: gid => this.loopBreaker.isMuted(gid),
      dispatcher: async (rec, delayed) => {
        const ctx = this.getImplContexts()[0]
        if (!ctx?.api?.sendMsg) return
        const prefix = delayed ? "⏰ [补发定时提醒] " : "⏰ [定时提醒] "
        const data =
          rec.scene === "group"
            ? [
                { type: "mention" as const, data: "user" as const, id: rec.creatorId },
                { type: "text" as const, data: ` ${prefix}${rec.message}` },
              ]
            : [{ type: "text" as const, data: `${prefix}${rec.message}` }]
        await ctx.api.sendMsg({
          scene: rec.scene === "group" ? "group" : "user",
          id: rec.targetId,
          data,
        })
      },
    })
    this.reminders.recoverAndRearm()
    this.ensureDefaultPersona()
  }

  private ensureDefaultPersona(): void {
    const existing = this.listPersonas()
    if (existing.length === 0) {
      this.upsertPersona({
        id: "default",
        name: this.aiSection.defaultPersonaName,
        prompt: this.aiSection.systemPrompt,
        temperature: 0.7,
        voiceEnabled: false,
      })
    }
  }

  getSectionConfig(): AISectionConfig {
    return this.aiSection
  }

  loadBuiltinConfigRaw(): BuiltinCapabilitiesConfig {
    const raw = this.sqlite.getMeta("builtin_config")
    if (!raw) return normalizeBuiltinConfig(DEFAULT_BUILTIN_CONFIG)
    try {
      const parsed = JSON.parse(raw) as Partial<BuiltinCapabilitiesConfig>
      return normalizeBuiltinConfig(parsed)
    } catch {
      return normalizeBuiltinConfig(DEFAULT_BUILTIN_CONFIG)
    }
  }

  getBuiltinConfigMasked(): MaskedBuiltinCapabilitiesConfig {
    const cfg = this.loadBuiltinConfigRaw()
    const { apiKey, ...restWeb } = cfg.webSearch
    return {
      ...cfg,
      webSearch: {
        ...restWeb,
        ...maskSecret(apiKey),
      },
    }
  }

  saveBuiltinConfig(
    next: Partial<BuiltinCapabilitiesConfig> & {
      webSearch?: Partial<BuiltinCapabilitiesConfig["webSearch"]>
    },
  ): MaskedBuiltinCapabilitiesConfig {
    const current = this.loadBuiltinConfigRaw()
    let resolvedSearchKey = current.webSearch.apiKey
    if (next.webSearch && typeof next.webSearch.apiKey === "string") {
      if (next.webSearch.apiKey === "") {
        resolvedSearchKey = undefined
      } else if (!isRedactedPlaceholder(next.webSearch.apiKey)) {
        resolvedSearchKey = next.webSearch.apiKey.trim()
      }
    }

    const merged = normalizeBuiltinConfig({
      tools: {
        ...current.tools,
        ...(next.tools ?? {}),
      },
      webSearch: {
        ...current.webSearch,
        ...(next.webSearch ?? {}),
        apiKey: resolvedSearchKey,
      },
      imageRoute:
        next.imageRoute === null
          ? undefined
          : next.imageRoute !== undefined
            ? next.imageRoute
            : current.imageRoute,
      ttsRoute:
        next.ttsRoute === null
          ? undefined
          : next.ttsRoute !== undefined
            ? next.ttsRoute
            : current.ttsRoute,
    })
    this.sqlite.setMeta("builtin_config", JSON.stringify(merged))
    return this.getBuiltinConfigMasked()
  }

  listPresets(): Array<BuiltinPresetItem & { installed: boolean }> {
    const existingDelegates = new Set(this.delegates.list().map(d => d.id))
    const existingSkills = new Set(this.skills.list().map(s => s.id))
    return BUILTIN_PRESETS.map(p => ({
      ...p,
      installed:
        p.kind === "delegate" && p.delegatePayload
          ? existingDelegates.has(p.delegatePayload.id)
          : p.kind === "skill" && p.skillPayload
            ? existingSkills.has(p.skillPayload.id)
            : false,
    }))
  }

  applyPreset(presetId: string): {
    ok: boolean
    presetId: string
    kind?: "delegate" | "skill"
    targetId?: string
    error?: string
  } {
    const found = BUILTIN_PRESETS.find(p => p.id === presetId)
    if (!found) {
      return { ok: false, presetId, error: "PRESET_NOT_FOUND" }
    }
    if (found.kind === "delegate" && found.delegatePayload) {
      const dlg = this.delegates.upsert(found.delegatePayload)
      return { ok: true, presetId, kind: "delegate", targetId: dlg.id }
    }
    if (found.kind === "skill" && found.skillPayload) {
      const skl = this.skills.upsert(found.skillPayload)
      return { ok: true, presetId, kind: "skill", targetId: skl.id }
    }
    return { ok: false, presetId, error: "INVALID_PRESET_PAYLOAD" }
  }

  listProvidersRaw(): ProviderConfig[] {
    const rows = this.sqlite.db
      .prepare("SELECT * FROM providers ORDER BY updated_at ASC")
      .all() as Array<Record<string, any>>
    return rows.map(r => {
      let models: string[] = []
      try {
        models = JSON.parse(r.models_json)
      } catch {
        models = []
      }
      return {
        id: String(r.id),
        name: String(r.name),
        protocol: String(r.protocol) as ProviderProtocol,
        baseUrl: String(r.base_url),
        apiKey: r.api_key ? String(r.api_key) : undefined,
        defaultModel: String(r.default_model),
        models,
        enabled: Boolean(r.enabled),
        allowLocalhost: Boolean(r.allow_localhost),
        timeoutMs: Number(r.timeout_ms ?? 60_000),
      }
    })
  }

  listProvidersMasked(): Array<
    Omit<ProviderConfig, "apiKey"> & {
      hasApiKey: boolean
      apiKeyPreview?: string
      cooldown?: { untilMs: number; reason: string }
    }
  > {
    const now = Date.now()
    return this.listProvidersRaw().map(p => {
      const { apiKey, ...rest } = p
      const masked = maskSecret(apiKey)
      const cooldown = this.gateway.getCooldown(p.id, now)
      return {
        ...rest,
        ...masked,
        ...(cooldown ? { cooldown } : {}),
      }
    })
  }

  upsertProvider(
    input: Partial<ProviderConfig> & {
      id?: string
      name: string
      baseUrl: string
      defaultModel: string
    },
  ): Omit<ProviderConfig, "apiKey"> & { hasApiKey: boolean; apiKeyPreview?: string } {
    const id = input.id?.trim() || makeId("prv")
    const existing = this.sqlite.db.prepare("SELECT api_key FROM providers WHERE id = ?").get(id) as
      | { api_key: string }
      | undefined

    let resolvedKey = existing?.api_key ?? ""
    if (typeof input.apiKey === "string") {
      if (input.apiKey === "") {
        resolvedKey = ""
      } else if (!isRedactedPlaceholder(input.apiKey)) {
        resolvedKey = input.apiKey.trim()
      }
    }

    const protocol: ProviderProtocol = input.protocol || "openai"
    const models = Array.isArray(input.models) ? input.models.map(String).filter(Boolean) : []
    const now = Date.now()

    this.sqlite.db
      .prepare(
        `INSERT INTO providers (
          id, name, protocol, base_url, api_key, default_model, models_json,
          enabled, allow_localhost, timeout_ms, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          protocol = excluded.protocol,
          base_url = excluded.base_url,
          api_key = excluded.api_key,
          default_model = excluded.default_model,
          models_json = excluded.models_json,
          enabled = excluded.enabled,
          allow_localhost = excluded.allow_localhost,
          timeout_ms = excluded.timeout_ms,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.name.trim(),
        protocol,
        input.baseUrl.trim(),
        resolvedKey,
        input.defaultModel.trim(),
        JSON.stringify(models),
        (input.enabled ?? true) ? 1 : 0,
        input.allowLocalhost ? 1 : 0,
        Math.max(3000, input.timeoutMs ?? 60_000),
        now,
      )

    this.gateway.setProviders(this.listProvidersRaw())
    this.gateway.clearCooldown(id)
    return this.listProvidersMasked().find(p => p.id === id)!
  }

  deleteProvider(id: string): boolean {
    const res = this.sqlite.db.prepare("DELETE FROM providers WHERE id = ?").run(id)
    this.gateway.setProviders(this.listProvidersRaw())
    return Number(res.changes) > 0
  }

  async probeProvider(input: {
    providerId?: string
    provider?: Partial<ProviderConfig>
  }): Promise<{ ok: boolean; latencyMs: number; models: string[]; error?: string }> {
    const rawList = this.listProvidersRaw()
    let target: ProviderConfig | undefined
    if (input.providerId) {
      target = rawList.find(p => p.id === input.providerId)
    }
    if (input.provider) {
      const base = target
      const candidateKey =
        input.provider.apiKey && !isRedactedPlaceholder(input.provider.apiKey)
          ? input.provider.apiKey
          : base?.apiKey
      target = {
        id: input.provider.id || base?.id || "probe",
        name: input.provider.name || base?.name || "Probe",
        protocol: (input.provider.protocol || base?.protocol || "openai") as ProviderProtocol,
        baseUrl: input.provider.baseUrl || base?.baseUrl || "",
        apiKey: candidateKey,
        defaultModel: input.provider.defaultModel || base?.defaultModel || "gpt-4.1-mini",
        enabled: true,
        allowLocalhost: Boolean(input.provider.allowLocalhost ?? base?.allowLocalhost),
      }
    }
    if (!target?.baseUrl) {
      return { ok: false, latencyMs: 0, models: [], error: "PROVIDER_NOT_FOUND" }
    }
    return this.gateway.probeProvider(target)
  }

  loadSavedRouting(): RoutingConfig {
    const raw = this.sqlite.getMeta("routing_config")
    if (!raw) return this.aiSection.routing
    try {
      const parsed = JSON.parse(raw) as Partial<RoutingConfig>
      return resolveAISectionConfig({ routing: parsed as RoutingConfig }).routing
    } catch {
      return this.aiSection.routing
    }
  }

  saveRouting(next: Partial<RoutingConfig>): RoutingConfig {
    const merged = resolveAISectionConfig({
      routing: { ...this.loadSavedRouting(), ...next },
    }).routing
    this.sqlite.setMeta("routing_config", JSON.stringify(merged))
    this.aiSection.routing = merged
    this.gateway.setRouting(merged)
    return merged
  }

  listPersonas(): PersonaRecord[] {
    const rows = this.sqlite.db
      .prepare("SELECT * FROM personas ORDER BY updated_at ASC")
      .all() as Array<Record<string, any>>
    return rows.map(r => ({
      id: String(r.id),
      name: String(r.name),
      prompt: String(r.prompt),
      temperature: Number(r.temperature ?? 0.7),
      voiceEnabled: Boolean(r.voice_enabled),
      updatedAt: Number(r.updated_at),
    }))
  }

  upsertPersona(input: {
    id?: string
    name: string
    prompt: string
    temperature?: number
    voiceEnabled?: boolean
  }): PersonaRecord {
    const id = input.id?.trim() || makeId("prs")
    const now = Date.now()
    this.sqlite.db
      .prepare(
        `INSERT INTO personas (id, name, prompt, temperature, voice_enabled, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           prompt = excluded.prompt,
           temperature = excluded.temperature,
           voice_enabled = excluded.voice_enabled,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.name.trim(),
        input.prompt.trim(),
        Math.max(0, Math.min(2, Number(input.temperature ?? 0.7))),
        input.voiceEnabled ? 1 : 0,
        now,
      )
    return this.listPersonas().find(p => p.id === id)!
  }

  deletePersona(id: string): boolean {
    if (id === "default") return false
    const res = this.sqlite.db.prepare("DELETE FROM personas WHERE id = ?").run(id)
    return Number(res.changes) > 0
  }

  listGroupPolicies(): GroupPolicyRecord[] {
    const rows = this.sqlite.db
      .prepare("SELECT * FROM group_policies ORDER BY updated_at DESC")
      .all() as Array<Record<string, any>>
    return rows.map(r => ({
      groupId: String(r.group_id),
      personaId: r.persona_id ? String(r.persona_id) : undefined,
      triggerMode: (r.trigger_mode || "mention") as GroupPolicyRecord["triggerMode"],
      ambientEnabled: Boolean(r.ambient_enabled),
      enabledDelegates: JSON.parse(r.enabled_delegates_json || '["*"]'),
      enabledSkills: JSON.parse(r.enabled_skills_json || '["*"]'),
      rateLimitPerMin: Number(r.rate_limit_per_min ?? 15),
      updatedAt: Number(r.updated_at),
    }))
  }

  getGroupPolicy(groupId: string): GroupPolicyRecord | undefined {
    return this.listGroupPolicies().find(g => g.groupId === groupId)
  }

  saveGroupPolicy(input: {
    groupId: string
    personaId?: string
    triggerMode?: GroupPolicyRecord["triggerMode"]
    ambientEnabled?: boolean
    enabledDelegates?: string[]
    enabledSkills?: string[]
    rateLimitPerMin?: number
  }): GroupPolicyRecord {
    const now = Date.now()
    const gid = input.groupId.trim()
    this.sqlite.db
      .prepare(
        `INSERT INTO group_policies (
          group_id, persona_id, trigger_mode, ambient_enabled,
          enabled_delegates_json, enabled_skills_json, rate_limit_per_min, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(group_id) DO UPDATE SET
          persona_id = excluded.persona_id,
          trigger_mode = excluded.trigger_mode,
          ambient_enabled = excluded.ambient_enabled,
          enabled_delegates_json = excluded.enabled_delegates_json,
          enabled_skills_json = excluded.enabled_skills_json,
          rate_limit_per_min = excluded.rate_limit_per_min,
          updated_at = excluded.updated_at`,
      )
      .run(
        gid,
        input.personaId || null,
        input.triggerMode || "mention",
        input.ambientEnabled ? 1 : 0,
        JSON.stringify(input.enabledDelegates ?? ["*"]),
        JSON.stringify(input.enabledSkills ?? ["*"]),
        Math.max(1, Math.min(120, input.rateLimitPerMin ?? 15)),
        now,
      )
    return this.getGroupPolicy(gid)!
  }

  deleteGroupPolicy(groupId: string): boolean {
    const res = this.sqlite.db.prepare("DELETE FROM group_policies WHERE group_id = ?").run(groupId)
    return Number(res.changes) > 0
  }

  listMcpServersRaw(): McpServerRecord[] {
    const rows = this.sqlite.db
      .prepare("SELECT * FROM mcp_servers ORDER BY updated_at DESC")
      .all() as Array<Record<string, any>>
    return rows.map(r => ({
      id: String(r.id),
      name: String(r.name),
      transport: r.transport === "stdio" ? "stdio" : "streamable_http",
      endpointOrCmd: String(r.endpoint_or_cmd),
      args: JSON.parse(r.args_json || "[]"),
      headers: JSON.parse(r.headers_json || "{}"),
      requiredRole: normalizeRole(String(r.required_role || "member")),
      enabled: Boolean(r.enabled),
      lastStatus: String(r.last_status || "idle"),
      toolCount: Number(r.tool_count ?? 0),
      lastError: r.last_error ? String(r.last_error) : undefined,
      updatedAt: Number(r.updated_at),
    }))
  }

  listMcpServersMasked(): McpServerRecord[] {
    return this.listMcpServersRaw().map(s => {
      const maskedHeaders: Record<string, string> = {}
      for (const [hk, hv] of Object.entries(s.headers)) {
        maskedHeaders[hk] = SENSITIVE_HEADER_RE.test(hk) && hv ? SECRET_MASK : hv
      }
      return { ...s, headers: maskedHeaders }
    })
  }

  upsertMcpServer(input: {
    id?: string
    name: string
    transport: "stdio" | "streamable_http"
    endpointOrCmd: string
    args?: string[]
    headers?: Record<string, string>
    requiredRole?: RoleLevel
    enabled?: boolean
  }): McpServerRecord {
    const id = input.id?.trim() || makeId("mcp")
    const existing = this.listMcpServersRaw().find(s => s.id === id)
    const mergedHeaders: Record<string, string> = {}
    for (const [hk, hv] of Object.entries(input.headers ?? existing?.headers ?? {})) {
      if (isRedactedPlaceholder(hv) && existing?.headers?.[hk]) {
        mergedHeaders[hk] = existing.headers[hk]
      } else {
        mergedHeaders[hk] = hv
      }
    }

    const now = Date.now()
    this.sqlite.db
      .prepare(
        `INSERT INTO mcp_servers (
          id, name, transport, endpoint_or_cmd, args_json, headers_json,
          required_role, enabled, last_status, tool_count, last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'idle', 0, NULL, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          transport = excluded.transport,
          endpoint_or_cmd = excluded.endpoint_or_cmd,
          args_json = excluded.args_json,
          headers_json = excluded.headers_json,
          required_role = excluded.required_role,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.name.trim(),
        input.transport === "stdio" ? "stdio" : "streamable_http",
        input.endpointOrCmd.trim(),
        JSON.stringify(input.args ?? []),
        JSON.stringify(mergedHeaders),
        input.requiredRole ?? "member",
        (input.enabled ?? true) ? 1 : 0,
        now,
      )
    return this.listMcpServersMasked().find(s => s.id === id)!
  }

  async deleteMcpServer(id: string): Promise<boolean> {
    await this.mcpStdio.removeServer(id)
    this.mcpHttp.removeServer(id)
    const res = this.sqlite.db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(id)
    return Number(res.changes) > 0
  }

  async syncMcpServer(id: string): Promise<{ ok: boolean; tools: McpToolItem[]; error?: string }> {
    const srv = this.listMcpServersRaw().find(s => s.id === id)
    if (!srv) return { ok: false, tools: [], error: "MCP_SERVER_NOT_FOUND" }
    try {
      const tools =
        srv.transport === "stdio"
          ? await this.mcpStdio.syncServer(srv)
          : await this.mcpHttp.syncServer(srv)
      this.sqlite.db
        .prepare(
          "UPDATE mcp_servers SET last_status = 'connected', tool_count = ?, last_error = NULL, updated_at = ? WHERE id = ?",
        )
        .run(tools.length, Date.now(), id)
      return { ok: true, tools }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.sqlite.db
        .prepare(
          "UPDATE mcp_servers SET last_status = 'error', last_error = ?, updated_at = ? WHERE id = ?",
        )
        .run(msg.slice(0, 240), Date.now(), id)
      return { ok: false, tools: [], error: msg }
    }
  }

  recordTrace(input: Omit<AiTraceEvent, "id" | "ts"> & { ts?: number }): AiTraceEvent {
    const evt: AiTraceEvent = {
      id: makeId("trc"),
      ts: input.ts ?? Date.now(),
      ...input,
    }
    this.sqlite.db
      .prepare(
        `INSERT INTO traces (
          id, ts, session_id, scene, stage, summary, duration_ms,
          provider_id, model, token_usage_json, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        evt.id,
        evt.ts,
        evt.sessionId,
        evt.scene,
        evt.stage,
        evt.summary,
        evt.durationMs ?? null,
        evt.providerId ?? null,
        evt.model ?? null,
        evt.tokenUsage ? JSON.stringify(evt.tokenUsage) : null,
        evt.payloadJson ?? null,
      )

    for (const [client, handle] of this.traceFollowers.entries()) {
      if (!client.open) {
        this.traceFollowers.delete(client)
        continue
      }
      client.request(handle, evt).catch(() => {})
    }
    return evt
  }

  listTraces(filter: { sessionId?: string; limit?: number } = {}): AiTraceEvent[] {
    const limit = Math.max(1, Math.min(200, filter.limit ?? 80))
    const rows = filter.sessionId
      ? (this.sqlite.db
          .prepare("SELECT * FROM traces WHERE session_id = ? ORDER BY ts DESC LIMIT ?")
          .all(filter.sessionId, limit) as Array<Record<string, any>>)
      : (this.sqlite.db
          .prepare("SELECT * FROM traces ORDER BY ts DESC LIMIT ?")
          .all(limit) as Array<Record<string, any>>)
    return rows.map(r => ({
      id: String(r.id),
      ts: Number(r.ts),
      sessionId: String(r.session_id),
      scene: String(r.scene),
      stage: String(r.stage) as AiTraceEvent["stage"],
      summary: String(r.summary),
      durationMs: r.duration_ms !== null ? Number(r.duration_ms) : undefined,
      providerId: r.provider_id ? String(r.provider_id) : undefined,
      model: r.model ? String(r.model) : undefined,
      tokenUsage: r.token_usage_json ? JSON.parse(r.token_usage_json) : undefined,
      payloadJson: r.payload_json ? String(r.payload_json) : undefined,
    }))
  }

  followTrace(client: Client, handle = "receiveAiTrace"): void {
    this.traceFollowers.set(client, handle)
  }

  unfollowTrace(client: Client): void {
    this.traceFollowers.delete(client)
  }

  getOverview(): Record<string, unknown> {
    const providers = this.listProvidersMasked()
    const gatewayCounts = this.gateway.getActiveCounts()
    const pendingApprovals = this.security.listApprovals({ status: "pending" }).length
    const builtinCfg = this.loadBuiltinConfigRaw()
    return {
      providersCount: providers.length,
      enabledProvidersCount: providers.filter(p => p.enabled).length,
      cooldownProvidersCount: gatewayCounts.cooldownCount,
      interactiveActive: gatewayCounts.interactive,
      backgroundActive: gatewayCounts.background,
      personasCount: this.listPersonas().length,
      groupPoliciesCount: this.listGroupPolicies().length,
      delegatesCount: this.delegates.list().length,
      mcpServersCount: this.listMcpServersRaw().length,
      skillsCount: this.skills.list().length,
      knowledgeDocsCount: this.knowledge.count(),
      activeMemoriesCount: this.memories.countActive(),
      stickersCount: this.stickers.list().length,
      artifactsCount: this.artifacts.count(),
      pendingApprovalsCount: pendingApprovals,
      pendingRemindersCount: this.reminders.countPending(),
      enabledBuiltinsCount: listEnabledBuiltinCapabilityViews(builtinCfg).length,
      routing: this.loadSavedRouting(),
    }
  }

  private resolveStickerBuffer(urlOrPath: string): Buffer | undefined {
    const trimmed = urlOrPath.trim()
    if (!trimmed) return undefined
    if (trimmed.startsWith("base64://") || trimmed.startsWith("data:")) {
      return decodeWireBinary(trimmed, 8 * 1024 * 1024)
    }
    return undefined
  }

  private async executeBuiltinCapability(
    capId: string,
    callArgs: Record<string, unknown>,
    effectiveCtx: ExecutionSecurityContext,
    scopeKey: string,
    turnBag?: TurnMediaBag,
  ): Promise<{ output: string; becameTainted?: boolean; toolMedia?: MediaAttachment[] }> {
    const builtinCfg = this.loadBuiltinConfigRaw()
    const enabledViews = listEnabledBuiltinCapabilityViews(builtinCfg)
    const meta = enabledViews.find(v => v.id === capId)
    if (!meta) {
      return {
        output: JSON.stringify({
          ok: false,
          error: `BUILTIN_DISABLED_OR_NOT_FOUND: ${capId}`,
        }),
      }
    }

    const builtinGateCtx: ExecutionSecurityContext = {
      ...effectiveCtx,
      tainted: Boolean(turnBag?.toolTainted),
    }
    const gate = this.security.evaluateExecution(builtinGateCtx, {
      capabilityId: capId,
      args: callArgs,
      requiredRole: meta.requiredRole,
      sideEffects: meta.sideEffects,
      requiresApproval: meta.requiresApproval,
    })
    if (gate.status !== "allow") {
      return {
        output: JSON.stringify({ ok: false, status: gate.status, message: gate.message }),
      }
    }

    const allowLocal = this.aiSection.groupTrigger.allowLocalhostEndpoints

    if (capId === "builtin.time_and_calc") {
      const res = executeTimeAndCalc(callArgs)
      return { output: JSON.stringify(res) }
    }

    if (capId === "builtin.web_search") {
      const query = String(callArgs.query ?? "").trim()
      if (!query) {
        return { output: JSON.stringify({ ok: false, error: "EMPTY_SEARCH_QUERY" }) }
      }
      const maxResults =
        typeof callArgs.max_results === "number"
          ? Math.max(1, Math.min(10, Math.trunc(callArgs.max_results)))
          : builtinCfg.webSearch.maxResults
      try {
        const searchOut = await runBuiltinWebSearch(
          query,
          { ...builtinCfg.webSearch, maxResults },
          { allowLocalhost: allowLocal, fetchImpl: this.fetchImpl },
        )
        return {
          output: JSON.stringify({
            ok: true,
            provider: searchOut.provider,
            fallbackUsed: searchOut.fallbackUsed,
            results: searchOut.results,
          }),
          becameTainted: true,
        }
      } catch (err) {
        return {
          output: JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        }
      }
    }

    if (capId === "builtin.web_fetch") {
      const url = String(callArgs.url ?? "").trim()
      if (!url) {
        return { output: JSON.stringify({ ok: false, error: "EMPTY_URL" }) }
      }
      try {
        const fetched = await fetchTextWithCap(url, {
          maxBytes: 524_288,
          timeoutMs: 12_000,
          maxRedirects: 3,
          allowLocalhost: allowLocal,
          fetchImpl: this.fetchImpl,
        })
        const isHtml = /html|xhtml/i.test(fetched.contentType)
        const extracted = isHtml
          ? extractReadableMarkdown(fetched.text, fetched.finalUrl)
          : { title: "", markdown: fetched.text.trim() }
        const formatted = JSON.stringify({
          ok: true,
          url: fetched.finalUrl,
          title: extracted.title,
          truncatedAtByteCap: fetched.truncated,
          content: extracted.markdown,
        })
        const offloaded = this.artifacts.offloadIfLarge({
          scope: scopeKey,
          toolName: capId,
          output: formatted,
          thresholdChars: this.aiSection.groupTrigger.artifactOffloadThresholdChars,
        })
        return {
          output: offloaded.contextText,
          becameTainted: true,
        }
      } catch (err) {
        return {
          output: JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        }
      }
    }

    if (capId === "builtin.schedule_reminder") {
      const action = String(callArgs.action ?? "list").trim()
      const targetId =
        effectiveCtx.scene === "group" && effectiveCtx.groupId
          ? effectiveCtx.groupId
          : effectiveCtx.userId
      if (action === "list") {
        const list = this.reminders.list({ scope: scopeKey, status: "pending", limit: 20 })
        return {
          output: JSON.stringify({
            ok: true,
            reminders: list,
          }),
        }
      }
      if (action === "cancel") {
        const rmdId = String(callArgs.reminder_id ?? "").trim()
        const cancelled = this.reminders.cancel(rmdId, {
          callerId: effectiveCtx.userId,
          isAdmin: roleRank(effectiveCtx.callerRole) >= roleRank("admin"),
        })
        return { output: JSON.stringify(cancelled) }
      }
      if (action === "create") {
        const now = Date.now()
        const delaySec =
          typeof callArgs.delay_seconds === "number" ? callArgs.delay_seconds : undefined
        const fireAtMs =
          typeof callArgs.fire_at_ms === "number"
            ? callArgs.fire_at_ms
            : delaySec !== undefined
              ? now + Math.round(delaySec * 1000)
              : Number.NaN
        try {
          const created = this.reminders.create({
            scene: effectiveCtx.scene,
            targetId,
            creatorId: effectiveCtx.userId,
            message: String(callArgs.message ?? ""),
            fireAt: fireAtMs,
            now,
          })
          return {
            output: JSON.stringify({
              ok: true,
              reminder: created,
            }),
          }
        } catch (err) {
          return {
            output: JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
          }
        }
      }
      return { output: JSON.stringify({ ok: false, error: `UNKNOWN_REMINDER_ACTION: ${action}` }) }
    }

    if (capId === "builtin.send_sticker") {
      if (turnBag?.stickerSent) {
        return {
          output: JSON.stringify({ ok: false, error: "STICKER_LIMIT_PER_TURN_REACHED" }),
        }
      }
      const query = String(callArgs.query ?? "").trim()
      const matched = this.stickers.selectMatching({
        query,
        scene: effectiveCtx.scene,
        groupId: effectiveCtx.groupId,
      })
      if (!matched) {
        return { output: JSON.stringify({ ok: false, error: "NO_MATCHING_STICKER" }) }
      }
      let att = this.mediaCache.toAttachment(matched.sha256)
      if (!att && matched.urlOrPath) {
        const inlineBuf = this.resolveStickerBuffer(matched.urlOrPath)
        if (inlineBuf) {
          const info = inspectRasterImage(inlineBuf)
          if (info) {
            const cached = this.mediaCache.ingestBuffer(inlineBuf, info.mimeType)
            att = this.mediaCache.toAttachment(cached.sha256)
          }
        } else if (/^https?:\/\//i.test(matched.urlOrPath)) {
          try {
            const cached = await this.mediaCache.ingestSource(matched.urlOrPath, {
              allowLocalhost: allowLocal,
              fetchImpl: this.fetchImpl,
            })
            att = this.mediaCache.toAttachment(cached.sha256)
          } catch {}
        }
      }
      if (!att) {
        return { output: JSON.stringify({ ok: false, error: "STICKER_MEDIA_UNAVAILABLE" }) }
      }
      if (turnBag) {
        turnBag.stickerSent = true
        turnBag.outboundImages.push({
          name: `${matched.name || "sticker"}.png`,
          mimeType: att.mimeType,
          base64Data: att.base64Data,
          summary: matched.description || matched.name,
        })
      }
      return {
        output: JSON.stringify({
          ok: true,
          stickerId: matched.id,
          name: matched.name,
          tags: matched.tags,
        }),
      }
    }

    if (capId === "builtin.generate_image") {
      if (turnBag && turnBag.imageGenCount >= 1) {
        return {
          output: JSON.stringify({ ok: false, error: "IMAGE_GEN_LIMIT_PER_TURN_REACHED" }),
        }
      }
      const prompt = String(callArgs.prompt ?? "").trim()
      if (!prompt) {
        return { output: JSON.stringify({ ok: false, error: "EMPTY_IMAGE_PROMPT" }) }
      }
      const route = builtinCfg.imageRoute
      const provider = route
        ? this.listProvidersRaw().find(p => p.id === route.providerId && p.enabled)
        : undefined
      if (!route || !provider) {
        return {
          output: JSON.stringify({
            ok: false,
            error: "IMAGE_ROUTE_PROVIDER_NOT_CONFIGURED",
          }),
        }
      }
      try {
        const gen = await generateImageViaProvider(provider, route, prompt, {
          allowLocalhost: allowLocal,
          fetchImpl: this.fetchImpl,
        })
        const cached = this.mediaCache.ingestBuffer(gen.buffer, gen.mimeType)
        const ext =
          gen.mimeType === "image/jpeg" ? "jpg" : gen.mimeType === "image/webp" ? "webp" : "png"
        const filename = `generated-${cached.sha256.slice(0, 10)}.${ext}`
        const art = this.artifacts.storeBinary({
          scope: scopeKey,
          toolName: capId,
          kind: "generated_image",
          filename,
          mimeType: gen.mimeType,
          data: gen.buffer,
          summary: `生图产物：${prompt.slice(0, 120)}`,
        })
        if (turnBag) {
          turnBag.imageGenCount++
          turnBag.outboundImages.push({
            name: filename,
            mimeType: gen.mimeType,
            base64Data: gen.buffer.toString("base64"),
            summary: gen.revisedPrompt || prompt.slice(0, 80),
          })
        }
        return {
          output: JSON.stringify({
            ok: true,
            artifactId: art.id,
            mimeType: gen.mimeType,
            revisedPrompt: gen.revisedPrompt,
            deliveredToChat: true,
          }),
        }
      } catch (err) {
        return {
          output: JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        }
      }
    }

    return { output: JSON.stringify({ ok: false, error: `UNKNOWN_BUILTIN_CAPABILITY: ${capId}` }) }
  }

  private async executeMetaTool(
    toolName: string,
    args: Record<string, unknown>,
    secCtx: ExecutionSecurityContext,
    turnBag?: TurnMediaBag,
  ): Promise<{ output: string; becameTainted?: boolean; toolMedia?: MediaAttachment[] }> {
    const scopeKey =
      secCtx.scene === "group" && secCtx.groupId
        ? `group:${secCtx.groupId}`
        : `private:${secCtx.userId}`
    const readableScopes = resolveReadableScopes({
      scene: secCtx.scene,
      groupId: secCtx.groupId,
      userId: secCtx.userId,
    })

    if (toolName === "discover_capabilities") {
      const q = String(args.query ?? "")
        .trim()
        .toLowerCase()
      const domainFilter = String(args.domain ?? "")
        .trim()
        .toLowerCase()
      const builtinViews = listEnabledBuiltinCapabilityViews(this.loadBuiltinConfigRaw()).filter(
        c => {
          if (!this.security.canDiscover(secCtx, { id: c.id, requiredRole: c.requiredRole })) {
            return false
          }
          if (
            domainFilter &&
            !`${c.id} ${c.title} ${c.description}`.toLowerCase().includes(domainFilter)
          ) {
            return false
          }
          if (q && !`${c.id} ${c.title} ${c.description}`.toLowerCase().includes(q)) return false
          return true
        },
      )

      const peerCaps = await this.delegates.discoverLivePeerCapabilities()
      const visiblePeers = peerCaps.filter(c => {
        if (!this.security.canDiscover(secCtx, { id: c.id, requiredRole: c.requiredRole })) {
          return false
        }
        if (q && !`${c.id} ${c.title} ${c.description}`.toLowerCase().includes(q)) return false
        return true
      })

      const visibleDelegates = this.delegates
        .list({ onlyEnabled: true })
        .filter(d => {
          if (
            !this.security.canDiscover(secCtx, {
              id: `delegate:${d.id}`,
              requiredRole: d.requiredRole,
              delegateId: d.id,
            })
          ) {
            return false
          }
          if (domainFilter && !d.domain.toLowerCase().includes(domainFilter)) return false
          if (q && !`${d.id} ${d.domain} ${d.description}`.toLowerCase().includes(q)) return false
          return true
        })
        .map(d => ({
          id: `delegate:${d.id}`,
          domain: d.domain,
          mode: d.mode,
          description: d.description,
          requiredRole: d.requiredRole,
          forwardCapturedImages: d.forwardCapturedImages,
          injectCapturedImagesToVision: d.injectCapturedImagesToVision,
        }))

      const visibleMcp: Array<Record<string, unknown>> = []
      for (const srv of this.listMcpServersRaw().filter(s => s.enabled)) {
        if (roleRank(secCtx.callerRole) < roleRank(srv.requiredRole)) continue
        const tools =
          srv.transport === "stdio"
            ? this.mcpStdio.getCachedTools(srv.id)
            : this.mcpHttp.getCachedTools(srv.id)
        for (const t of tools) {
          if (q && !`${t.name} ${t.description}`.toLowerCase().includes(q)) continue
          visibleMcp.push({
            id: `mcp:${srv.id}:${t.name}`,
            server: srv.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })
        }
      }

      return {
        output: JSON.stringify({
          builtin_capabilities: builtinViews,
          peer_capabilities: [...builtinViews, ...visiblePeers],
          domain_delegates: visibleDelegates,
          mcp_tools: visibleMcp,
        }),
      }
    }

    if (toolName === "invoke_capability") {
      const capId = String(args.capability_id ?? "").trim()
      const callArgs =
        args.args && typeof args.args === "object" && !Array.isArray(args.args)
          ? (args.args as Record<string, unknown>)
          : {}
      const approvalId = typeof args.approval_id === "string" ? args.approval_id.trim() : undefined
      const effectiveCtx: ExecutionSecurityContext = {
        ...secCtx,
        ...(approvalId ? { approvedId: approvalId } : {}),
      }

      if (capId.startsWith("builtin.")) {
        return this.executeBuiltinCapability(capId, callArgs, effectiveCtx, scopeKey, turnBag)
      }

      if (capId.startsWith("delegate:")) {
        const dlgId = capId.slice("delegate:".length)
        const dlg = this.delegates.getById(dlgId)
        if (!dlg?.enabled) {
          return { output: JSON.stringify({ ok: false, error: "DELEGATE_NOT_FOUND" }) }
        }
        const gate = this.security.evaluateExecution(effectiveCtx, {
          capabilityId: capId,
          args: callArgs,
          requiredRole: dlg.requiredRole,
          sideEffects: dlg.mode === "sandbox_capture" ? "read_only" : "external_io",
          delegateId: dlg.id,
        })
        if (gate.status !== "allow") {
          return {
            output: JSON.stringify({ ok: false, status: gate.status, message: gate.message }),
          }
        }

        if (dlg.mode === "sandbox_capture") {
          const captured = await this.delegates.invokeSandboxDelegate(dlg, callArgs, effectiveCtx)
          const toolMedia: MediaAttachment[] = []
          const artifactIds: string[] = []

          for (const item of captured.capturedMedia) {
            this.mediaCache.ingestBuffer(item.data, item.mimeType)
            const art = this.artifacts.storeBinary({
              scope: scopeKey,
              toolName: capId,
              kind: "captured_panel",
              filename: item.name,
              mimeType: item.mimeType,
              data: item.data,
              summary: `沙箱捕获图片 (${dlg.appKey}): ${item.name}`,
            })
            artifactIds.push(art.id)
            const base64Data = item.data.toString("base64")
            if (dlg.injectCapturedImagesToVision) {
              toolMedia.push({
                sha256: item.sha256,
                mimeType: item.mimeType,
                base64Data,
              })
            }
            if (dlg.forwardCapturedImages && turnBag) {
              turnBag.outboundImages.push({
                name: item.name,
                mimeType: item.mimeType,
                base64Data,
                summary: item.summary || `${dlg.domain}面板`,
              })
            }
          }

          this.recordTrace({
            sessionId: secCtx.sessionId,
            scene: scopeKey,
            stage: "delegate",
            summary: `沙箱委派 ${dlg.domain} (${dlg.appKey}): 捕获图片 ${captured.capturedMedia.length} 张 | ${captured.output.slice(0, 96)}`,
          })

          return {
            output: JSON.stringify({
              ok: captured.ok,
              output: captured.output,
              capturedImageCount: captured.capturedMedia.length,
              artifactIds,
              forwardedToChat: dlg.forwardCapturedImages && captured.capturedMedia.length > 0,
              skippedReasons: captured.skippedReasons,
              blockedApis: captured.blockedApis,
            }),
            ...(toolMedia.length > 0 ? { toolMedia } : {}),
          }
        }

        const targetCap = String(callArgs.capability ?? dlg.allowedCapabilities[0] ?? "")
        const res = await this.delegates.invokePeerCapability(targetCap, callArgs, effectiveCtx)
        return { output: JSON.stringify(res) }
      }

      if (capId.startsWith("mcp:")) {
        const [, srvId, ...rest] = capId.split(":")
        const mcpToolName = rest.join(":")
        const srv = this.listMcpServersRaw().find(s => s.id === srvId && s.enabled)
        if (!srv || !mcpToolName) {
          return { output: JSON.stringify({ ok: false, error: "MCP_TOOL_NOT_FOUND" }) }
        }
        const gate = this.security.evaluateExecution(effectiveCtx, {
          capabilityId: capId,
          args: callArgs,
          requiredRole: srv.requiredRole,
          sideEffects: "external_io",
        })
        if (gate.status !== "allow") {
          return {
            output: JSON.stringify({ ok: false, status: gate.status, message: gate.message }),
          }
        }
        const rawOut =
          srv.transport === "stdio"
            ? await this.mcpStdio.callTool(srv, mcpToolName, callArgs)
            : await this.mcpHttp.callTool(srv, mcpToolName, callArgs)
        const offloaded = this.artifacts.offloadIfLarge({
          scope: scopeKey,
          toolName: capId,
          output: rawOut,
          thresholdChars: this.aiSection.groupTrigger.artifactOffloadThresholdChars,
        })
        if (offloaded.offloaded && offloaded.artifact) {
          this.recordTrace({
            sessionId: secCtx.sessionId,
            scene: scopeKey,
            stage: "artifact",
            summary: `MCP 大输出已落盘 ${offloaded.artifact.id} (${offloaded.artifact.sizeBytes} bytes)`,
          })
        }
        return { output: offloaded.contextText, becameTainted: true }
      }

      const livePeers = await this.delegates.discoverLivePeerCapabilities()
      const meta: PeerCapabilityView | undefined = livePeers.find(p => p.id === capId)
      const requiredRole: RoleLevel = meta?.requiredRole ?? "member"
      const sideEffects: SideEffectLevel = meta?.sideEffects ?? "external_io"

      const gate = this.security.evaluateExecution(effectiveCtx, {
        capabilityId: capId,
        args: callArgs,
        requiredRole,
        sideEffects,
        requiresApproval: meta?.requiresApproval,
      })
      if (gate.status !== "allow") {
        return { output: JSON.stringify({ ok: false, status: gate.status, message: gate.message }) }
      }

      const res = await this.delegates.invokePeerCapability(capId, callArgs, effectiveCtx)
      const serialized = JSON.stringify(res)
      const offloaded = this.artifacts.offloadIfLarge({
        scope: scopeKey,
        toolName: capId,
        output: serialized,
        thresholdChars: this.aiSection.groupTrigger.artifactOffloadThresholdChars,
      })
      return { output: offloaded.contextText }
    }

    if (toolName === "load_skill") {
      const skillId = String(args.skill_id ?? "").trim()
      const loaded = this.skills.loadSkillBody(skillId, {
        callerRole: secCtx.callerRole,
        enabledSkills: secCtx.enabledSkills,
      })
      if (!loaded.ok || !loaded.skill) {
        return { output: JSON.stringify({ ok: false, error: loaded.error || "SKILL_NOT_FOUND" }) }
      }
      return {
        output: JSON.stringify({
          ok: true,
          id: loaded.skill.id,
          name: loaded.skill.name,
          allowed_tools: loaded.skill.allowedTools,
          instructions: loaded.skill.bodyMarkdown,
        }),
      }
    }

    if (toolName === "read_artifact") {
      const artId = String(args.artifact_id ?? "").trim()
      const slice = this.artifacts.readSlice({
        id: artId,
        allowedScopes: readableScopes,
        offset: typeof args.offset === "number" ? args.offset : 0,
        limit: typeof args.limit === "number" ? args.limit : 1200,
      })
      return { output: JSON.stringify(slice) }
    }

    if (toolName === "save_scoped_memory") {
      const content = String(args.content ?? "").trim()
      const kind = (args.kind as MemoryKind) || "episodic"
      const targetReq = String(args.target_scope ?? "self")

      let targetScope: MemoryScope
      if (targetReq === "global_public") {
        if (roleRank(secCtx.callerRole) < roleRank("admin")) {
          return {
            output: JSON.stringify({
              ok: false,
              error: "MEMORY_SCOPE_DENIED: global_public 仅限管理员写入",
            }),
          }
        }
        targetScope = "global_public"
      } else if (targetReq === "group" && secCtx.scene === "group" && secCtx.groupId) {
        targetScope = `group:${secCtx.groupId}`
      } else if (secCtx.scene === "group" && secCtx.groupId) {
        targetScope = `user_in_group:${secCtx.groupId}:${secCtx.userId}`
      } else {
        targetScope = `private:${secCtx.userId}`
      }

      const rec = this.memories.ingest({
        scope: targetScope,
        kind,
        content,
        sourceUserId: secCtx.userId,
        sourceRole: secCtx.callerRole,
      })
      return {
        output: JSON.stringify({
          ok: rec.status !== "quarantined",
          id: rec.id,
          scope: rec.scope,
          status: rec.status,
          evidenceCount: rec.evidenceCount,
        }),
      }
    }

    if (toolName === "search_knowledge") {
      const query = String(args.query ?? "").trim()
      const limit = Math.max(1, Math.min(15, Number(args.limit ?? 5)))
      const docs = this.knowledge.search(query, { limit })
      const mems = this.memories.search(
        {
          scene: secCtx.scene,
          groupId: secCtx.groupId,
          userId: secCtx.userId,
        },
        query,
        { limit },
      )
      return {
        output: JSON.stringify({
          knowledge: docs.map(d => ({
            id: d.id,
            title: d.title,
            content: d.content.slice(0, 1000),
          })),
          memories: mems.map(m => ({
            id: m.id,
            scope: m.scope,
            kind: m.kind,
            content: m.content,
          })),
        }),
      }
    }

    return { output: JSON.stringify({ ok: false, error: `UNKNOWN_META_TOOL: ${toolName}` }) }
  }

  async executeChatTurn(input: {
    scene: "group" | "private"
    groupId?: string
    userId: string
    userName?: string
    userRole?: string
    userText: string
    replyToMessageId?: string
    excludeMessageIds?: string[]
    media?: MediaAttachment[]
    token?: CancelToken
  }): Promise<{ aborted: boolean; replyText: string; delivery?: PlannedDelivery }> {
    const sessionKey =
      input.scene === "group" && input.groupId
        ? `group:${input.groupId}`
        : `private:${input.userId}`
    const callerRole = normalizeRole(input.userRole)
    const policy =
      input.scene === "group" && input.groupId ? this.getGroupPolicy(input.groupId) : undefined

    const personas = this.listPersonas()
    const persona = (policy?.personaId
      ? personas.find(p => p.id === policy.personaId)
      : undefined) ||
      personas[0] || {
        id: "default",
        name: this.aiSection.defaultPersonaName,
        prompt: this.aiSection.systemPrompt,
        temperature: 0.7,
        voiceEnabled: false,
        updatedAt: 0,
      }

    const startTs = Date.now()
    this.recordTrace({
      sessionId: sessionKey,
      scene: sessionKey,
      stage: "route",
      summary: `开始会话回合 (${callerRole})：${input.userText.slice(0, 80)}`,
    })

    const recalledMemories = this.memories
      .search(
        { scene: input.scene, groupId: input.groupId, userId: input.userId },
        input.userText,
        { limit: 5 },
      )
      .map(m => m.content)
    const knowledgeSnippets = this.knowledge
      .search(input.userText, { limit: 3 })
      .map(d => ({ title: d.title, content: d.content }))
    const skillCatalog = this.skills.listCatalogForTurn({
      callerRole,
      enabledSkills: policy?.enabledSkills,
    })
    const groupDeltaXml =
      input.scene === "group" && input.groupId
        ? this.ringBuffer.consumeDeltaXml(input.groupId, sessionKey, {
            excludeMessageIds: input.excludeMessageIds,
          })
        : undefined

    const systemPrompt = buildStableSystemPrompt({
      personaName: persona.name,
      personaPrompt: persona.prompt,
      scene: input.scene,
    })

    const history = [...(this.sessionHistories.get(sessionKey) ?? [])]
    const userTurn = assembleDynamicUserTurn({
      userText: input.userText,
      senderName: input.userName,
      senderId: input.userId,
      groupDeltaXml,
      memories: recalledMemories,
      knowledgeSnippets,
      skillCatalog,
      media: input.media,
    })

    const workingMessages: ChatMessage[] = [...history, userTurn]
    const secCtx: ExecutionSecurityContext = {
      sessionId: sessionKey,
      scene: input.scene,
      groupId: input.groupId,
      userId: input.userId,
      userName: input.userName,
      callerRole,
      tainted: Boolean(groupDeltaXml),
      enabledDelegates: policy?.enabledDelegates,
      enabledSkills: policy?.enabledSkills,
    }
    const turnBag: TurnMediaBag = {
      outboundImages: [],
      stickerSent: false,
      imageGenCount: 0,
      toolTainted: false,
    }

    let stickyProviderId: string | undefined
    let stickyModel: string | undefined
    let finalReply = ""

    for (let step = 0; step < 6; step++) {
      if (input.token?.aborted) {
        return { aborted: true, replyText: "" }
      }

      const llmStart = Date.now()
      const res = await this.gateway.complete({
        sessionId: sessionKey,
        stickyProviderId,
        stickyModel,
        tier: step === 0 ? "chat" : "agent",
        lane: "interactive",
        systemPrompt,
        messages: workingMessages,
        tools: [...FROZEN_META_TOOLS],
        temperature: persona.temperature,
        signal: input.token?.signal,
      })

      stickyProviderId = res.providerId
      stickyModel = res.model
      this.recordTrace({
        sessionId: sessionKey,
        scene: sessionKey,
        stage: "llm",
        summary: `步骤 ${step + 1}: ${res.providerId}/${res.model} -> ${res.finishReason}`,
        durationMs: Date.now() - llmStart,
        providerId: res.providerId,
        model: res.model,
        tokenUsage: res.usage,
      })

      if (res.truncatedToolCall) {
        finalReply =
          res.text.trim() ||
          "模型输出达到单次长度上限，已安全拦截未完成的残缺工具调用，请缩小请求范围后重试。"
        break
      }

      if (res.toolCalls.length === 0) {
        finalReply = res.text.trim()
        workingMessages.push({
          role: "assistant",
          content: finalReply,
          ...(res.thinking ? { thinking: res.thinking } : {}),
        })
        break
      }

      workingMessages.push({
        role: "assistant",
        content: res.text,
        toolCalls: res.toolCalls,
        ...(res.thinking ? { thinking: res.thinking } : {}),
      })

      for (const tc of res.toolCalls) {
        const toolStart = Date.now()
        const execRes = await this.executeMetaTool(tc.name, tc.arguments, secCtx, turnBag)
        if (execRes.becameTainted) {
          secCtx.tainted = true
          turnBag.toolTainted = true
        }
        this.recordTrace({
          sessionId: sessionKey,
          scene: sessionKey,
          stage: "tool",
          summary: `调用 ${tc.name}: ${execRes.output.slice(0, 120)}`,
          durationMs: Date.now() - toolStart,
        })
        workingMessages.push({
          role: "tool",
          toolCallId: tc.id,
          toolName: tc.name,
          content: execRes.output,
          ...(execRes.toolMedia?.length ? { media: execRes.toolMedia } : {}),
        })
      }
    }

    if (input.token?.aborted) {
      return { aborted: true, replyText: "" }
    }

    if (!finalReply) {
      finalReply = "已完成工具执行，但未生成文本回复。"
    }

    const nextHistory = [
      ...history,
      { role: "user" as const, content: input.userText },
      { role: "assistant" as const, content: finalReply },
    ].slice(-12)
    this.sessionHistories.set(sessionKey, nextHistory)

    let voiceBubble: OutboundVoiceBubble | undefined
    const builtinCfg = this.loadBuiltinConfigRaw()
    if (
      persona.voiceEnabled &&
      builtinCfg.ttsRoute &&
      turnBag.outboundImages.length === 0 &&
      isEligibleForTtsVoice(finalReply)
    ) {
      const ttsProvider = this.listProvidersRaw().find(
        p => p.id === builtinCfg.ttsRoute?.providerId && p.enabled,
      )
      if (ttsProvider) {
        try {
          const synth = await synthesizeTtsSpeechViaProvider(
            ttsProvider,
            builtinCfg.ttsRoute,
            finalReply,
            {
              allowLocalhost: this.aiSection.groupTrigger.allowLocalhostEndpoints,
              fetchImpl: this.fetchImpl,
            },
          )
          voiceBubble = {
            name: `voice-reply.${synth.ext}`,
            base64Data: synth.buffer.toString("base64"),
          }
        } catch (err) {
          this.recordTrace({
            sessionId: sessionKey,
            scene: sessionKey,
            stage: "error",
            summary: `TTS 语音合成降级为纯文本: ${err instanceof Error ? err.message : String(err)}`,
          })
        }
      }
    }

    const delivery = planOutboundDelivery({
      text: finalReply,
      replyToMessageId: input.replyToMessageId,
      outboundImages: turnBag.outboundImages,
      voice: voiceBubble,
    })

    if (delivery.mode === "rendered_card" && delivery.card) {
      const art = this.artifacts.storeText({
        scope: sessionKey,
        toolName: "card_renderer",
        kind: "svg_card",
        filename: "structured-card.svg",
        mimeType: "image/svg+xml",
        content: delivery.card.svg,
        summary: `结构化卡片归档 (${delivery.card.width}x${delivery.card.height})`,
      })
      delivery.card.artifactId = art.id
    }

    this.recordTrace({
      sessionId: sessionKey,
      scene: sessionKey,
      stage: "reply",
      summary: `生成投递计划 (${delivery.mode}${turnBag.outboundImages.length ? `, +${turnBag.outboundImages.length}图` : ""}${voiceBubble ? ", +语音" : ""})，总耗时 ${Date.now() - startTs}ms`,
      durationMs: Date.now() - startTs,
    })

    return {
      aborted: false,
      replyText: finalReply,
      delivery,
    }
  }

  clearSessionHistory(sessionKey: string): void {
    this.sessionHistories.delete(sessionKey)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.reminders.close()
    this.debouncer.disposeAll()
    await this.mcpStdio.closeAll()
    this.sqlite.close()
  }
}
