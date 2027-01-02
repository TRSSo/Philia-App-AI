import type { Client } from "philia/connect/common"
import { normalizeRole } from "../capability/types.js"
import type { PersonaBindingScopeType } from "../persona/types.js"
import type { AiRuntime } from "../runtime.js"
import type { MemoryKind, MemoryScope, MemoryStatus } from "../storage/scoped-memory.js"

export function createAiManagerHandles(
  runtime: AiRuntime,
): Record<string, (data: any, client: Client) => Promise<unknown>> {
  return {
    "ai.getOverview": async () => runtime.getOverview(),
    "ai.getTelemetrySummary": async (data: any) => ({
      telemetry: runtime.getTelemetrySummary({ limit: data?.limit }),
    }),

    "ai.listProviders": async () => ({
      providers: runtime.listProvidersMasked(),
    }),
    "ai.upsertProvider": async (data: any) => ({
      provider: runtime.upsertProvider(data ?? {}),
    }),
    "ai.deleteProvider": async (data: any) => ({
      deleted: runtime.deleteProvider(String(data?.id ?? "")),
    }),
    "ai.probeProvider": async (data: any) =>
      runtime.probeProvider({
        providerId: data?.providerId,
        provider: data?.provider,
      }),
    "ai.getRouting": async () => ({ routing: runtime.loadSavedRouting() }),
    "ai.saveRouting": async (data: any) => ({
      routing: runtime.saveRouting(data?.routing ?? data ?? {}),
    }),

    "ai.getBuiltinConfig": async () => ({
      config: runtime.getBuiltinConfigMasked(),
    }),
    "ai.saveBuiltinConfig": async (data: any) => ({
      config: runtime.saveBuiltinConfig(data?.config ?? data ?? {}),
    }),
    "ai.listPresets": async () => ({ presets: runtime.listPresets() }),
    "ai.applyPreset": async (data: any) =>
      runtime.applyPreset(String(data?.id ?? data?.presetId ?? "")),
    "ai.listReminders": async (data: any) => ({
      reminders: runtime.reminders.list({
        scope: data?.scope,
        status: data?.status,
        limit: data?.limit,
      }),
    }),
    "ai.deleteReminder": async (data: any) => ({
      deleted: runtime.reminders.delete(String(data?.id ?? "")),
    }),

    "ai.listPersonas": async () => ({ personas: runtime.listPersonas() }),
    "ai.listPersonaTemplates": async () => ({
      templates: runtime.listPersonaTemplates(),
    }),
    "ai.applyPersonaTemplate": async (data: any) =>
      runtime.applyPersonaTemplate({
        templateId: String(data?.templateId ?? data?.id ?? ""),
        targetId: data?.targetId ? String(data.targetId) : undefined,
        bindGlobal: Boolean(data?.bindGlobal),
      }),
    "ai.upsertPersona": async (data: any) => ({
      persona: runtime.upsertPersona(data ?? {}),
    }),
    "ai.deletePersona": async (data: any) => ({
      deleted: runtime.deletePersona(String(data?.id ?? "")),
    }),
    "ai.listPersonaBindings": async (data: any) => ({
      bindings: runtime.personas.listBindings(
        data?.scopeType ? (String(data.scopeType) as PersonaBindingScopeType) : undefined,
      ),
    }),
    "ai.setPersonaBinding": async (data: any) => ({
      binding: runtime.personas.setBinding({
        scopeType: (data?.scopeType || "global") as PersonaBindingScopeType,
        scopeId: String(data?.scopeId || "default"),
        personaId: String(data?.personaId ?? ""),
        updatedBy: String(data?.updatedBy ?? "webui_admin"),
      }),
    }),
    "ai.deletePersonaBinding": async (data: any) => ({
      deleted: runtime.personas.deleteBinding(
        (data?.scopeType || "global") as PersonaBindingScopeType,
        String(data?.scopeId || "default"),
      ),
    }),
    "ai.dryRunChat": async (data: any) =>
      runtime.dryRunChat({
        scene: data?.scene === "private" ? "private" : "group",
        groupId: data?.groupId ? String(data.groupId) : undefined,
        userId: data?.userId ? String(data.userId) : undefined,
        userName: data?.userName ? String(data.userName) : undefined,
        personaId: data?.personaId ? String(data.personaId) : undefined,
        userText: String(data?.userText ?? ""),
        executeLlm: Boolean(data?.executeLlm),
      }),

    "ai.listGroupPolicies": async () => ({
      policies: runtime.listGroupPolicies(),
    }),
    "ai.saveGroupPolicy": async (data: any) => ({
      policy: runtime.saveGroupPolicy(data ?? {}),
    }),
    "ai.deleteGroupPolicy": async (data: any) => ({
      deleted: runtime.deleteGroupPolicy(String(data?.groupId ?? "")),
    }),

    "ai.listDelegates": async () => ({ delegates: runtime.delegates.list() }),
    "ai.upsertDelegate": async (data: any) => ({
      delegate: runtime.delegates.upsert(data ?? {}),
    }),
    "ai.deleteDelegate": async (data: any) => ({
      deleted: runtime.delegates.delete(String(data?.id ?? "")),
    }),
    "ai.discoverPeerCapabilities": async () => ({
      capabilities: await runtime.delegates.discoverLivePeerCapabilities(),
    }),

    "ai.listMcpServers": async () => ({
      servers: runtime.listMcpServersMasked(),
    }),
    "ai.upsertMcpServer": async (data: any) => ({
      server: runtime.upsertMcpServer(data ?? {}),
    }),
    "ai.deleteMcpServer": async (data: any) => ({
      deleted: await runtime.deleteMcpServer(String(data?.id ?? "")),
    }),
    "ai.syncMcpServer": async (data: any) => runtime.syncMcpServer(String(data?.id ?? "")),

    "ai.listSkills": async () => ({ skills: runtime.skills.list() }),
    "ai.upsertSkill": async (data: any) => ({
      skill: runtime.skills.upsert(data ?? {}),
    }),
    "ai.deleteSkill": async (data: any) => ({
      deleted: runtime.skills.delete(String(data?.id ?? "")),
    }),
    "ai.setSkillEnabled": async (data: any) => ({
      updated: runtime.skills.setEnabled(String(data?.id ?? ""), Boolean(data?.enabled)),
    }),

    "ai.listKnowledge": async () => ({ documents: runtime.knowledge.list() }),
    "ai.upsertKnowledge": async (data: any) => ({
      document: runtime.knowledge.upsert(data ?? {}),
    }),
    "ai.deleteKnowledge": async (data: any) => ({
      deleted: runtime.knowledge.delete(String(data?.id ?? "")),
    }),
    "ai.ragReindex": async () => runtime.knowledge.reindexAll(),

    "ai.listMemory": async (data: any) => ({
      memories: runtime.memories.list({
        scope: data?.scope,
        status: data?.status,
        kind: data?.kind,
        limit: data?.limit,
      }),
    }),
    "ai.upsertMemory": async (data: any) => {
      if (data?.id) {
        const updated = runtime.memories.updateContent({
          id: String(data.id),
          content: data.content ? String(data.content) : undefined,
          kind: data.kind ? (String(data.kind) as MemoryKind) : undefined,
          slotKey: data.slotKey === null ? null : data.slotKey ? String(data.slotKey) : undefined,
          importance: typeof data.importance === "number" ? data.importance : undefined,
          status: data.status ? (String(data.status) as MemoryStatus) : undefined,
        })
        if (updated) return { memory: updated }
      }
      const created = runtime.memories.ingest({
        id: data?.id ? String(data.id) : undefined,
        scope: (data?.scope || "global_public") as MemoryScope,
        kind: (data?.kind || "fact") as MemoryKind,
        content: String(data?.content ?? ""),
        slotKey: data?.slotKey ? String(data.slotKey) : undefined,
        subjectUserId: data?.subjectUserId ? String(data.subjectUserId) : undefined,
        importance: typeof data?.importance === "number" ? data.importance : undefined,
        sourceUserId: String(data?.sourceUserId ?? "webui_admin"),
        sourceRole: "owner",
        forceActive: data?.status !== "staged",
      })
      return { memory: created }
    },
    "ai.setMemoryStatus": async (data: any) => {
      const updated = runtime.memories.setStatus(
        String(data?.id ?? ""),
        (data?.status || "active") as MemoryStatus,
      )
      if (!updated) throw new Error("MEMORY_NOT_FOUND")
      return { memory: updated }
    },
    "ai.deleteMemory": async (data: any) => ({
      deleted: runtime.memories.delete(String(data?.id ?? "")),
    }),

    "ai.listUserProfiles": async (data: any) => ({
      profiles: runtime.profiles.list({
        scope: data?.scope,
        userId: data?.userId,
        limit: data?.limit,
      }),
    }),
    "ai.upsertUserProfile": async (data: any) => ({
      profile: runtime.profiles.upsert({
        scope: (data?.scope || `private:${data?.userId ?? "unknown"}`) as MemoryScope,
        userId: String(data?.userId ?? ""),
        displayName: data?.displayName ? String(data.displayName) : undefined,
        summaryText: String(data?.summaryText ?? ""),
        traits: Array.isArray(data?.traits) ? data.traits.map(String) : undefined,
        preferences: Array.isArray(data?.preferences) ? data.preferences.map(String) : undefined,
        topics: Array.isArray(data?.topics) ? data.topics.map(String) : undefined,
      }),
    }),
    "ai.deleteUserProfile": async (data: any) => ({
      deleted: runtime.profiles.delete(String(data?.scope ?? ""), String(data?.userId ?? "")),
    }),

    "ai.listRelationships": async (data: any) => ({
      relationships: runtime.relationships.list({
        scope: data?.scope,
        limit: data?.limit,
      }),
    }),
    "ai.upsertRelationship": async (data: any) => ({
      relationship: runtime.relationships.upsertAdminOverride({
        scope: String(data?.scope ?? ""),
        userId: String(data?.userId ?? ""),
        userName: data?.userName ? String(data.userName) : undefined,
        affinity: typeof data?.affinity === "number" ? data.affinity : undefined,
        customNickname: typeof data?.customNickname === "string" ? data.customNickname : undefined,
        impressionTags: Array.isArray(data?.impressionTags)
          ? data.impressionTags.map(String)
          : undefined,
      }),
    }),
    "ai.getMoodState": async (data: any) => ({
      mood: runtime.moodEngine.getState(String(data?.scope || "global_public")),
    }),

    "ai.listStickers": async (data: any) => ({
      stickers: runtime.stickers.list({
        scope: data?.scope,
        status: data?.status,
      }),
    }),
    "ai.listStickerCandidates": async (data: any) => ({
      candidates: runtime.stickers.listCandidates({
        scope: data?.scope,
        status: data?.status,
      }),
    }),
    "ai.upsertSticker": async (data: any) => ({
      ...runtime.stickers.upsert(data ?? {}),
    }),
    "ai.deleteSticker": async (data: any) => ({
      deleted: runtime.stickers.delete(String(data?.id ?? "")),
    }),

    "ai.listArtifacts": async (data: any) => ({
      artifacts: runtime.artifacts.list({
        scope: data?.scope,
        limit: data?.limit,
      }),
    }),
    "ai.getArtifactContent": async (data: any) => {
      const found = runtime.artifacts.getContent(String(data?.id ?? ""))
      if (!found) throw new Error("ARTIFACT_NOT_FOUND")
      return found
    },
    "ai.deleteArtifact": async (data: any) => ({
      deleted: runtime.artifacts.delete(String(data?.id ?? "")),
    }),

    "ai.listApprovals": async (data: any) => ({
      approvals: runtime.security.listApprovals({
        status: data?.status,
        limit: data?.limit,
      }),
    }),
    "ai.resolveApproval": async (data: any) =>
      runtime.security.resolveApproval({
        id: String(data?.id ?? ""),
        approve: Boolean(data?.approve),
        resolverId: String(data?.resolverId ?? "webui_admin"),
        resolverRole: normalizeRole(String(data?.resolverRole ?? "owner")),
        isGlobalAdmin: true,
      }),

    "ai.listTraces": async (data: any) => ({
      traces: runtime.listTraces({
        sessionId: data?.sessionId,
        limit: data?.limit,
      }),
    }),
    "ai.followTrace": async (data: any, client: Client) => {
      const handle =
        typeof data?.handle === "string" && data.handle ? data.handle : "receiveAiTrace"
      runtime.followTrace(client, handle)
      return { subscribed: true, handle }
    },
    "ai.unfollowTrace": async (_data: any, client: Client) => {
      runtime.unfollowTrace(client)
      return { subscribed: false }
    },
  }
}
