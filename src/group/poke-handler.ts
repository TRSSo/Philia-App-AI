import type { LlmGateway } from "../llm/gateway.js"
import type { PersonaRecord } from "../persona/types.js"
import type { AffinityStage, RelationshipStore } from "../storage/relationship-store.js"
import { sanitizeOutboundText } from "../util.js"
import type { BotMoodEngine } from "./mood-engine.js"

const STATIC_POKE_LINES: Record<AffinityStage, string[]> = {
  guarded: ["在呢，有事直说就好。", "收到，请问有什么需要帮忙？"],
  stranger: ["在呢，怎么啦？", "我在，有什么事直接说就行~", "嗯？叫我有事吗？"],
  familiar: ["在呢在呢，别光戳不说话呀~", "捕获一只野生群友，怎么啦？", "刚喝口水就被你戳中了。"],
  banter: [
    "再戳我头都要秃了，说吧啥事！",
    "戳我干嘛，是不是又在摸鱼？",
    "反手记小本本上了，快说正事~",
  ],
  close: ["在呢老搭档，随时待命~", "不用戳也看着呢，想聊点啥？", "默契感应到了，反戳一下！"],
}

export class PokeInteractionEngine {
  private userCooldowns = new Map<string, number>()
  private groupCooldowns = new Map<string, number>()
  private repeatCounts = new Map<string, { count: number; ts: number }>()

  constructor(
    private readonly relationships: RelationshipStore,
    private readonly moodEngine: BotMoodEngine,
    private readonly gateway: LlmGateway,
  ) {}

  async handlePoke(opts: {
    scene: "group" | "private"
    groupId?: string
    userId: string
    userName?: string
    persona: PersonaRecord
    userCooldownMs?: number
    groupCooldownMs?: number
    useLlm?: boolean
    now?: number
  }): Promise<{
    shouldRespond: boolean
    replyText?: string
    shouldPokeBack: boolean
    reason: string
  }> {
    const now = opts.now ?? Date.now()
    const scope =
      opts.scene === "group" && opts.groupId ? `group:${opts.groupId}` : `private:${opts.userId}`
    const userKey = `${scope}:${opts.userId}`

    const userCd = opts.userCooldownMs ?? 20_000
    const groupCd = opts.groupCooldownMs ?? 8_000

    const lastUserTs = this.userCooldowns.get(userKey) ?? 0
    if (lastUserTs > 0 && now - lastUserTs < userCd) {
      return {
        shouldRespond: false,
        shouldPokeBack: false,
        reason: "USER_POKE_COOLDOWN",
      }
    }

    if (opts.scene === "group" && opts.groupId) {
      const lastGrpTs = this.groupCooldowns.get(opts.groupId) ?? 0
      if (lastGrpTs > 0 && now - lastGrpTs < groupCd) {
        return {
          shouldRespond: false,
          shouldPokeBack: false,
          reason: "GROUP_POKE_COOLDOWN",
        }
      }
      this.groupCooldowns.set(opts.groupId, now)
    }
    this.userCooldowns.set(userKey, now)

    const prevRepeat = this.repeatCounts.get(userKey)
    const streak = prevRepeat && now - prevRepeat.ts < 180_000 ? prevRepeat.count + 1 : 1
    this.repeatCounts.set(userKey, { count: streak, ts: now })

    const rel = this.relationships.recordInteraction({
      scope,
      userId: opts.userId,
      userName: opts.userName,
      delta: streak > 3 ? 0 : 0.4,
      reason: "poke_interaction",
      now,
    })

    const mood = this.moodEngine.transitionOnTurn({
      scope,
      userText: "[戳一戳]",
      seriousOverride: false,
      affinityStage: rel.stage,
      batteryDrain: streak > 2 ? 3.5 : 1.2,
      now,
    })

    const shouldPokeBack =
      (rel.stage === "banter" || rel.stage === "close") && mood.socialBattery >= 40 && streak <= 2

    if (opts.useLlm !== false) {
      try {
        const timeoutPromise = new Promise<null>(resolve => setTimeout(() => resolve(null), 2200))
        const llmPromise = this.gateway.complete({
          tier: "auxiliary",
          lane: "interactive",
          reasoningEffort: "off",
          maxOutputTokens: 48,
          temperature: 0.8,
          systemPrompt: `你是${opts.persona.name}（${opts.persona.tagline || opts.persona.prompt.slice(0, 80)}）。用户刚在即时通讯里“戳了戳”你（连续第 ${streak} 次），当前熟络度：${rel.stage}，电量：${mood.socialBattery}%。请用符合人设的一句自然短话回应（不超过 22 个字，不要加引号或动作括号）。`,
          messages: [
            {
              role: "user",
              content: `${opts.userName || opts.userId} 戳了戳你`,
            },
          ],
        })
        const res = await Promise.race([llmPromise, timeoutPromise])
        if (res && res.finishReason !== "length" && res.text.trim()) {
          const clean = sanitizeOutboundText(res.text.trim().replace(/^["'“”]|["'“”]$/g, "")).slice(
            0,
            60,
          )
          if (clean) {
            return {
              shouldRespond: true,
              replyText: clean,
              shouldPokeBack,
              reason: "LLM_POKE_REACTION",
            }
          }
        }
      } catch {}
    }

    const pool = STATIC_POKE_LINES[rel.stage] ?? STATIC_POKE_LINES.stranger
    const picked = pool[(streak + rel.interactionCount) % pool.length]
    return {
      shouldRespond: true,
      replyText: picked,
      shouldPokeBack,
      reason: "STATIC_POKE_REACTION",
    }
  }
}
