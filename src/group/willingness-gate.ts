import type { LlmGateway } from "../llm/gateway.js"
import { extractOutermostJsonObject } from "../util.js"

export type GroupSocialStyle = "strict_helper" | "natural_peer" | "lively_companion"

export interface AmbientGateCheckInput {
  groupId: string
  text: string
  ambientEnabled: boolean
  isMuted: boolean
  minGapSeconds: number
  hourlyCap: number
  commandPrefix?: string
  groupStyle?: GroupSocialStyle
  recentLines?: string[]
  personaName?: string
  personaInterests?: string[]
  commitImmediately?: boolean
  now?: number
}

const STYLE_THRESHOLDS: Record<GroupSocialStyle, number> = {
  strict_helper: 0.78,
  natural_peer: 0.68,
  lively_companion: 0.58,
}

export class AmbientWillingnessGate {
  private lastAmbientAt = new Map<string, number>()
  private hourlyReplies = new Map<string, number[]>()

  constructor(private readonly gateway: LlmGateway) {}

  private pruneStaleBuckets(now: number): void {
    if (this.lastAmbientAt.size > 512) {
      for (const [gid, ts] of this.lastAmbientAt.entries()) {
        if (now - ts >= 3_600_000) this.lastAmbientAt.delete(gid)
      }
    }
    if (this.hourlyReplies.size > 512) {
      for (const [gid, list] of this.hourlyReplies.entries()) {
        const active = list.filter(ts => now - ts < 3_600_000)
        if (active.length === 0) {
          this.hourlyReplies.delete(gid)
        } else {
          this.hourlyReplies.set(gid, active)
        }
      }
    }
  }

  passesDeterministicStage(input: AmbientGateCheckInput): {
    pass: boolean
    reason?: string
  } {
    if (!input.ambientEnabled) return { pass: false, reason: "AMBIENT_DISABLED" }
    if (input.isMuted) return { pass: false, reason: "GROUP_MUTED" }

    const trimmed = input.text.trim()
    const minLen = input.groupStyle === "lively_companion" ? 4 : 6
    if (trimmed.length < minLen) return { pass: false, reason: "TOO_SHORT" }
    if (input.commandPrefix && trimmed.startsWith(input.commandPrefix)) {
      return { pass: false, reason: "COMMAND_MESSAGE" }
    }
    if (/^[/#]/.test(trimmed)) {
      return { pass: false, reason: "COMMAND_MESSAGE" }
    }
    if (/^(\[图片\]|\[图片消息\]|\[表情\]|[0-9\s.,!?~。，！？～]+)$/.test(trimmed)) {
      return { pass: false, reason: "LOW_SIGNAL" }
    }

    const now = input.now ?? Date.now()
    this.pruneStaleBuckets(now)
    const last = this.lastAmbientAt.get(input.groupId) ?? 0
    if (last > 0 && now - last < input.minGapSeconds * 1000) {
      return { pass: false, reason: "MIN_GAP_COOLDOWN" }
    }

    const recentHour = (this.hourlyReplies.get(input.groupId) ?? []).filter(
      ts => now - ts < 3_600_000,
    )
    if (recentHour.length === 0) {
      this.hourlyReplies.delete(input.groupId)
    } else {
      this.hourlyReplies.set(input.groupId, recentHour)
    }
    if (recentHour.length >= input.hourlyCap) {
      return { pass: false, reason: "HOURLY_CAP_REACHED" }
    }

    return { pass: true }
  }

  commitReply(groupId: string, now = Date.now()): void {
    this.pruneStaleBuckets(now)
    this.lastAmbientAt.set(groupId, now)
    const recentHour = (this.hourlyReplies.get(groupId) ?? []).filter(ts => now - ts < 3_600_000)
    recentHour.push(now)
    this.hourlyReplies.set(groupId, recentHour)
  }

  async evaluate(
    input: AmbientGateCheckInput,
  ): Promise<{ shouldReply: boolean; reason: string; score?: number }> {
    const stage1 = this.passesDeterministicStage(input)
    if (!stage1.pass) {
      return { shouldReply: false, reason: stage1.reason ?? "STAGE1_SKIP" }
    }

    const style: GroupSocialStyle = input.groupStyle ?? "strict_helper"
    const threshold = STYLE_THRESHOLDS[style] ?? 0.75
    const interestHint =
      input.personaInterests && input.personaInterests.length > 0
        ? `角色擅长/关注话题：${input.personaInterests.join("、")}。`
        : ""

    const styleInstruction =
      style === "strict_helper"
        ? "仅当群成员提出了明确且无人解答的技术/知识求助时才允许回复。"
        : style === "lively_companion"
          ? "当群内出现开放式提问、求助，或正在热烈讨论你关注的话题且自然插一句能增添价值/趣味时允许回复；若两人正在私密对聊则禁止打断。"
          : "当群内出现无人解答的提问求助，或公共话题恰好命中你的专长且插话自然不突兀时允许回复；两人一对一私聊对答时禁止打断。"

    const contextBlock =
      input.recentLines && input.recentLines.length > 0
        ? `【最近群聊脉络】\n${input.recentLines.slice(-8).join("\n")}\n\n【最新消息】\n${input.text.slice(0, 500)}`
        : input.text.slice(0, 500)

    try {
      const res = await this.gateway.complete({
        tier: "auxiliary",
        lane: "background",
        reasoningEffort: "off",
        maxOutputTokens: 80,
        temperature: 0,
        systemPrompt: `你是群聊旁听门控器。${styleInstruction}${interestHint}严格输出单行 JSON：{"reply":true,"score":0.9} 或 {"reply":false,"score":0.1}。`,
        messages: [{ role: "user", content: contextBlock }],
      })

      if (res.finishReason === "length" || !res.text.trim()) {
        return { shouldReply: false, reason: "STAGE2_TRUNCATED_OR_EMPTY" }
      }

      const jsonSlice = extractOutermostJsonObject(res.text)
      if (!jsonSlice) return { shouldReply: false, reason: "STAGE2_INVALID_JSON" }
      const parsed = JSON.parse(jsonSlice) as {
        reply?: boolean
        score?: number
      }
      const score = Number(parsed.score ?? 0)
      const should = Boolean(parsed.reply) && score >= threshold
      if (should) {
        if (input.commitImmediately !== false) {
          this.commitReply(input.groupId, input.now ?? Date.now())
        }
        return { shouldReply: true, reason: "STAGE2_APPROVED", score }
      }
      return { shouldReply: false, reason: "STAGE2_DECLINED", score }
    } catch {
      return { shouldReply: false, reason: "STAGE2_ERROR_DEFAULT_SKIP" }
    }
  }
}
