import type { LlmGateway } from "../llm/gateway.js"
import type { GroupLoggedMessage, GroupMessageLogStore } from "./message-log.js"

function formatTimeHm(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
}

function formatTranscriptSlice(msgs: GroupLoggedMessage[]): string {
  return msgs
    .map(m => {
      const speaker = m.userName ? `${m.userName}(${m.userId})` : m.userId
      return `[${formatTimeHm(m.ts)} ${speaker}] ${m.text.replace(/\s+/g, " ").slice(0, 220)}`
    })
    .join("\n")
}

export class GroupRecapService {
  constructor(
    private readonly messageLog: GroupMessageLogStore,
    private readonly gateway: LlmGateway,
  ) {}

  async generateRecap(opts: { groupId: string; count?: number; focusTopic?: string }): Promise<{
    ok: boolean
    messageCount: number
    participantCount: number
    digest: string
  }> {
    const count = Math.max(10, Math.min(300, Math.trunc(opts.count ?? 80)))
    const msgs = this.messageLog.listRecent(opts.groupId, { limit: count })
    if (msgs.length === 0) {
      return {
        ok: true,
        messageCount: 0,
        participantCount: 0,
        digest: "近期群消息日志为空，暂时没有可供爬楼总结的聊天记录。",
      }
    }

    const participants = new Set(msgs.filter(m => !m.isBot).map(m => m.userId))
    const chunkSize = 75
    const chunks: GroupLoggedMessage[][] = []
    for (let i = 0; i < msgs.length; i += chunkSize) {
      chunks.push(msgs.slice(i, i + chunkSize))
    }

    const topicHint = opts.focusTopic?.trim() ? `重点关注话题：「${opts.focusTopic.trim()}」。` : ""

    try {
      let combinedNotes = ""
      if (chunks.length === 1) {
        combinedNotes = formatTranscriptSlice(chunks[0])
      } else {
        const partials: string[] = []
        for (let idx = 0; idx < chunks.length; idx++) {
          const res = await this.gateway.complete({
            tier: "auxiliary",
            lane: "background",
            reasoningEffort: "off",
            maxOutputTokens: 360,
            temperature: 0.2,
            systemPrompt: `请提炼这段群聊分片的核心话题、关键发言人观点与未决问题（150字内客观要点）。${topicHint}`,
            messages: [{ role: "user", content: formatTranscriptSlice(chunks[idx]) }],
          })
          if (res.text.trim()) {
            partials.push(`【分片 ${idx + 1}/${chunks.length}】\n${res.text.trim()}`)
          }
        }
        combinedNotes = partials.join("\n\n")
      }

      const finalRes = await this.gateway.complete({
        tier: "auxiliary",
        lane: "interactive",
        reasoningEffort: "off",
        maxOutputTokens: 700,
        temperature: 0.25,
        systemPrompt: [
          "你是群聊爬楼脉络整理员。请基于聊天记录生成一份简洁好读的中文爬楼摘要。",
          "格式要求：",
          "1. 按 2~4 个核心话题分条列出，点明关键参与者的核心观点或结论（不要编造未出现的发言）。",
          "2. 若有尚未解决的提问或待办约定，单独在最后用「待跟进」标出。",
          "3. 总字数控制在 380 字以内，干净利落，不要客服寒暄。",
          topicHint,
        ]
          .filter(Boolean)
          .join("\n"),
        messages: [{ role: "user", content: combinedNotes }],
      })

      const digest = finalRes.text.trim()
      if (digest) {
        return {
          ok: true,
          messageCount: msgs.length,
          participantCount: participants.size,
          digest,
        }
      }
    } catch {}

    // Deterministic fallback summary if LLM is unreachable
    const topSpeakers = new Map<string, number>()
    for (const m of msgs) {
      if (m.isBot) continue
      const label = m.userName || m.userId
      topSpeakers.set(label, (topSpeakers.get(label) ?? 0) + 1)
    }
    const rankedSpeakers = [...topSpeakers.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, cnt]) => `${name}(${cnt}条)`)
      .join("、")
    return {
      ok: true,
      messageCount: msgs.length,
      participantCount: participants.size,
      digest: `最近共记录 ${msgs.length} 条群聊消息，活跃发言成员：${rankedSpeakers || "暂无"}。最新话题片段：${msgs
        .slice(-3)
        .map(m => `${m.userName || m.userId}「${m.text.slice(0, 40)}」`)
        .join("；")}`,
    }
  }
}
