import type { Client } from "philia/connect/common"
import { normalizeRole } from "../capability/types.js"
import type { AiRuntime } from "../runtime.js"

export function createAiManagerHandles(
  runtime: AiRuntime,
): Record<string, (data: any, client: Client) => Promise<unknown>> {
  return {
    "ai.getOverview": async () => runtime.getOverview(),

    "ai.listProviders": async () => ({ providers: runtime.listProvidersMasked() }),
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

    "ai.getBuiltinConfig": async () => ({ config: runtime.getBuiltinConfigMasked() }),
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
    "ai.upsertPersona": async (data: any) => ({
      persona: runtime.upsertPersona(data ?? {}),
    }),
    "ai.deletePersona": async (data: any) => ({
      deleted: runtime.deletePersona(String(data?.id ?? "")),
    }),
    "ai.listGroupPolicies": async () => ({ policies: runtime.listGroupPolicies() }),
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

    "ai.listMcpServers": async () => ({ servers: runtime.listMcpServersMasked() }),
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
        limit: data?.limit,
      }),
    }),
    "ai.deleteMemory": async (data: any) => ({
      deleted: runtime.memories.delete(String(data?.id ?? "")),
    }),

    "ai.listStickers": async (data: any) => ({
      stickers: runtime.stickers.list({ scope: data?.scope, status: data?.status }),
    }),
    "ai.upsertSticker": async (data: any) => ({
      ...runtime.stickers.upsert(data ?? {}),
    }),
    "ai.deleteSticker": async (data: any) => ({
      deleted: runtime.stickers.delete(String(data?.id ?? "")),
    }),

    "ai.listArtifacts": async (data: any) => ({
      artifacts: runtime.artifacts.list({ scope: data?.scope, limit: data?.limit }),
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
