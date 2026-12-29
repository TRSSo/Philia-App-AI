import type { LlmGateway } from "../llm/gateway.js"

export interface AmbientGateCheckInput {
  groupId: string
  text: string
  ambientEnabled: boolean
  isMuted: boolean
  minGapSeconds: number
  hourlyCap: number
  commandPrefix?: string
  now?: number
}

export class AmbientWillingnessGate {
  private lastAmbientAt = new Map<string, number>()
  private hourlyReplies = new Map<string, number[]>()

  constructor(private readonly gateway: LlmGateway) {}

  passesDeterministicStage(input: AmbientGateCheckInput): { pass: boolean; reason?: string } {
    if (!input.ambientEnabled) return { pass: false, reason: "AMBIENT_DISABLED" }
    if (input.isMuted) return { pass: false, reason: "GROUP_MUTED" }

    const trimmed = input.text.trim()
    if (trimmed.length < 6) return { pass: false, reason: "TOO_SHORT" }
    if (input.commandPrefix && trimmed.startsWith(input.commandPrefix)) {
      return { pass: false, reason: "COMMAND_MESSAGE" }
    }
    if (/^(\[图片\]|\[表情\]|[0-9\s.,!?~。，！？～]+)$/.test(trimmed)) {
      return { pass: false, reason: "LOW_SIGNAL" }
    }

    const now = input.now ?? Date.now()
    const last = this.lastAmbientAt.get(input.groupId) ?? 0
    if (last > 0 && now - last < input.minGapSeconds * 1000) {
      return { pass: false, reason: "MIN_GAP_COOLDOWN" }
    }

    const recentHour = (this.hourlyReplies.get(input.groupId) ?? []).filter(
      ts => now - ts < 3_600_000,
    )
    this.hourlyReplies.set(input.groupId, recentHour)
    if (recentHour.length >= input.hourlyCap) {
      return { pass: false, reason: "HOURLY_CAP_REACHED" }
    }

    return { pass: true }
  }

  async evaluate(input: AmbientGateCheckInput): Promise<{ shouldReply: boolean; reason: string }> {
    const stage1 = this.passesDeterministicStage(input)
    if (!stage1.pass) {
      return { shouldReply: false, reason: stage1.reason ?? "STAGE1_SKIP" }
    }

    try {
      const res = await this.gateway.complete({
        tier: "auxiliary",
        lane: "background",
        reasoningEffort: "off",
        maxOutputTokens: 64,
        temperature: 0,
        systemPrompt:
          '你是群聊旁听门控器。仅当群成员提出了明确且无人解答的技术/知识求助时才允许回复。严格输出单行 JSON：{"reply":true,"score":0.9} 或 {"reply":false,"score":0.1}。',
        messages: [{ role: "user", content: input.text.slice(0, 500) }],
      })

      if (res.finishReason === "length" || !res.text.trim()) {
        return { shouldReply: false, reason: "STAGE2_TRUNCATED_OR_EMPTY" }
      }

      const jsonMatch = /\{[\s\S]*\}/.exec(res.text)
      if (!jsonMatch) return { shouldReply: false, reason: "STAGE2_INVALID_JSON" }
      const parsed = JSON.parse(jsonMatch[0]) as { reply?: boolean; score?: number }
      const should = Boolean(parsed.reply) && Number(parsed.score ?? 0) >= 0.75
      if (should) {
        const now = input.now ?? Date.now()
        this.lastAmbientAt.set(input.groupId, now)
        const list = this.hourlyReplies.get(input.groupId) ?? []
        list.push(now)
        this.hourlyReplies.set(input.groupId, list)
        return { shouldReply: true, reason: "STAGE2_APPROVED" }
      }
      return { shouldReply: false, reason: "STAGE2_DECLINED" }
    } catch {
      return { shouldReply: false, reason: "STAGE2_ERROR_DEFAULT_SKIP" }
    }
  }
}
