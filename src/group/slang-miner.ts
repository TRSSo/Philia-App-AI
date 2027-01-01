import type { LlmGateway } from "../llm/gateway.js"
import type { AiSqliteDb } from "../storage/db.js"
import { isPoisonedMemoryContent, type ScopedMemoryStore } from "../storage/scoped-memory.js"
import { extractOutermostJsonObject } from "../util.js"
import type { GroupMessageLogStore } from "./message-log.js"

interface ProposedSlangCandidate {
  phrase?: string
  meaning?: string
  messageIds?: string[]
}

export class GroupSlangMiner {
  private msgCounters = new Map<string, number>()
  private runningGroups = new Set<string>()

  constructor(
    private readonly sqlite: AiSqliteDb,
    private readonly messageLog: GroupMessageLogStore,
    private readonly memories: ScopedMemoryStore,
    private readonly gateway: LlmGateway,
    private readonly sampleEveryNMessages = 35,
  ) {}

  notifyHumanMessage(groupId: string): void {
    if (!this.msgCounters.has(groupId) && this.msgCounters.size >= 2048) {
      const oldestKey = this.msgCounters.keys().next().value
      if (oldestKey !== undefined) this.msgCounters.delete(oldestKey)
    }
    const next = (this.msgCounters.get(groupId) ?? 0) + 1
    this.msgCounters.set(groupId, next)
    if (next >= this.sampleEveryNMessages) {
      this.msgCounters.set(groupId, 0)
      void this.mineRecentBatch(groupId)
    }
  }

  async mineRecentBatch(
    groupId: string,
    now = Date.now(),
  ): Promise<{ verifiedOccurrences: number; promotedCount: number }> {
    if (this.runningGroups.has(groupId)) {
      return { verifiedOccurrences: 0, promotedCount: 0 }
    }
    const humanMsgs = this.messageLog.listRecent(groupId, {
      limit: 60,
      onlyHuman: true,
    })
    if (humanMsgs.length < 6) {
      return { verifiedOccurrences: 0, promotedCount: 0 }
    }

    this.runningGroups.add(groupId)
    try {
      const byMsgId = new Map(humanMsgs.map(m => [m.messageId, m]))
      const transcript = humanMsgs
        .map(m => `[msg_id=${m.messageId} uid=${m.userId}] ${m.text.slice(0, 140)}`)
        .join("\n")

      const res = await this.gateway.complete({
        tier: "auxiliary",
        lane: "background",
        reasoningEffort: "off",
        maxOutputTokens: 320,
        temperature: 0,
        systemPrompt: [
          "你是群组专属黑话/梗词挖掘器。请从群友原话中找出重复出现的本群特定简称、暗号或内部梗（长度 2~14 字，排除普通日常词汇）。",
          '必须附带真实出现过该词的 `messageIds` 列表供服务端逐字核验；若无明显群梗则返回 `{"slang":[]}`。',
          '严格输出 JSON：{"slang":[{"phrase":"群梗原词","meaning":"简短释义","messageIds":["m1","m2"]}]}',
        ].join("\n"),
        messages: [{ role: "user", content: transcript }],
      })

      if (res.finishReason === "length" || !res.text.trim()) {
        return { verifiedOccurrences: 0, promotedCount: 0 }
      }

      const jsonSlice = extractOutermostJsonObject(res.text)
      if (!jsonSlice) return { verifiedOccurrences: 0, promotedCount: 0 }
      const parsed = JSON.parse(jsonSlice) as {
        slang?: ProposedSlangCandidate[]
      }
      const candidates = Array.isArray(parsed.slang) ? parsed.slang : []

      let verifiedOccurrences = 0
      let promotedCount = 0

      for (const cand of candidates) {
        const phrase = String(cand.phrase ?? "").trim()
        const meaning = String(cand.meaning ?? "")
          .trim()
          .slice(0, 120)
        if (phrase.length < 2 || phrase.length > 18) continue
        if (isPoisonedMemoryContent(phrase) || (meaning && isPoisonedMemoryContent(meaning))) {
          continue
        }

        const claimedIds = Array.isArray(cand.messageIds)
          ? [...new Set(cand.messageIds.map(String))]
          : []

        const prevRow = this.sqlite.db
          .prepare(
            "SELECT authors_json, message_ids_json FROM group_slang_candidates WHERE group_id = ? AND phrase = ?",
          )
          .get(groupId, phrase) as { authors_json?: string; message_ids_json?: string } | undefined
        const alreadyCountedIds = new Set<string>(
          prevRow?.message_ids_json ? JSON.parse(prevRow.message_ids_json) : [],
        )
        const unionAuthors = new Set<string>(
          prevRow?.authors_json ? JSON.parse(prevRow.authors_json) : [],
        )

        const newlyVerifiedMsgs = claimedIds
          .map(id => byMsgId.get(id))
          .filter((m): m is NonNullable<typeof m> =>
            Boolean(
              m &&
                !m.isBot &&
                !alreadyCountedIds.has(m.messageId) &&
                m.text.toLowerCase().includes(phrase.toLowerCase()),
            ),
          )

        if (newlyVerifiedMsgs.length === 0) continue

        const contentEntry = meaning
          ? `群高频黑话「${phrase}」：${meaning}`
          : `群高频黑话「${phrase}」`
        let latestStatus = "staged"

        for (const msg of newlyVerifiedMsgs) {
          alreadyCountedIds.add(msg.messageId)
          unionAuthors.add(msg.userId)
          verifiedOccurrences++
          const memRec = this.memories.ingest({
            scope: `group:${groupId}`,
            kind: "slang",
            content: contentEntry,
            sourceUserId: msg.userId,
            sourceRole: "member",
            sourceMessageId: msg.messageId,
            importance: 0.5,
            now,
          })
          if (memRec.status === "active" && latestStatus !== "active") {
            latestStatus = "active"
            promotedCount++
          } else {
            latestStatus = memRec.status
          }
        }

        const allAuthors = [...unionAuthors]
        this.sqlite.db
          .prepare(
            `INSERT INTO group_slang_candidates (
              group_id, phrase, meaning, authors_json, message_ids_json, occurrences, status, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(group_id, phrase) DO UPDATE SET
              meaning = CASE WHEN excluded.meaning != '' THEN excluded.meaning ELSE group_slang_candidates.meaning END,
              authors_json = excluded.authors_json,
              message_ids_json = excluded.message_ids_json,
              occurrences = excluded.occurrences,
              status = excluded.status,
              updated_at = excluded.updated_at`,
          )
          .run(
            groupId,
            phrase,
            meaning,
            JSON.stringify(allAuthors),
            JSON.stringify([...alreadyCountedIds]),
            alreadyCountedIds.size,
            latestStatus,
            now,
          )
      }

      return { verifiedOccurrences, promotedCount }
    } catch {
      return { verifiedOccurrences: 0, promotedCount: 0 }
    } finally {
      this.runningGroups.delete(groupId)
    }
  }
}
