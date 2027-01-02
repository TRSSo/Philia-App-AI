import type { LlmGateway } from "../llm/gateway.js"
import type { AiSqliteDb } from "../storage/db.js"
import {
  isPoisonedMemoryContent,
  type MemoryKind,
  type MemoryScope,
  type ScopedMemoryStore,
} from "../storage/scoped-memory.js"
import type { UserProfileStore } from "../storage/user-profile.js"
import { extractOutermostJsonObject, makeId } from "../util.js"

export interface MemoryTurnCandidate {
  scope: MemoryScope
  scene: "group" | "private"
  groupId?: string
  userId: string
  userName?: string
  userRole?: string
  messageId: string
  userText: string
  assistantText: string
  now?: number
}

interface ExtractedFactItem {
  kind?: string
  slotKey?: string
  subjectUserId?: string
  sourceMessageId?: string
  content?: string
  importance?: number
  ttlDays?: number | null
  supersedesIds?: string[]
}

const LOW_SIGNAL_PHRASES = [
  "[图片消息]",
  "[图片]",
  "[表情]",
  "okay",
  "thanks",
  "thx",
  "lol",
  "ok",
  "好的",
  "收到",
  "谢谢",
  "多谢",
  "笑死",
  "嘿嘿",
  "哈哈",
] as const

const LOW_SIGNAL_SINGLE_CHARS = new Set([
  "嗯",
  "哦",
  "好",
  "哈",
  "嘿",
  "6",
  "？",
  "?",
  ".",
  "。",
  "!",
  "！",
  "~",
  "～",
  ",",
  "，",
  " ",
  "\t",
  "\n",
  "\r",
])

export function isLowSignalAcknowledgement(text: string): boolean {
  const lower = text.trim().toLowerCase()
  if (!lower) return true
  let i = 0
  while (i < lower.length) {
    let matchedPhrase = false
    for (const phrase of LOW_SIGNAL_PHRASES) {
      if (lower.startsWith(phrase, i)) {
        i += phrase.length
        matchedPhrase = true
        break
      }
    }
    if (matchedPhrase) continue
    const ch = lower[i] ?? ""
    if (LOW_SIGNAL_SINGLE_CHARS.has(ch)) {
      i++
      continue
    }
    return false
  }
  return true
}

const HIGH_SIGNAL_CUE_RE =
  /(我(是|在|用|喜欢|讨厌|习惯|偏好|住在|打算|准备|叫|不吃|过敏|负责|主修|平时)|记住|别忘了|以后叫我|我的(生日|电脑|系统|工作|猫|狗|目标|项目)|prefer|favorite|my\s+(name|os|job|project))/i

export function shouldConsiderForMemoryExtraction(userText: string): {
  eligible: boolean
  highSignal: boolean
} {
  const trimmed = userText.trim()
  if (trimmed.length < 5) return { eligible: false, highSignal: false }
  if (/^[/#]/.test(trimmed)) return { eligible: false, highSignal: false }
  if (isLowSignalAcknowledgement(trimmed)) return { eligible: false, highSignal: false }
  const highSignal = HIGH_SIGNAL_CUE_RE.test(trimmed)
  if (!highSignal && trimmed.length < 14) {
    return { eligible: false, highSignal: false }
  }
  return { eligible: true, highSignal }
}

export class MemoryLifecycleWorker {
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private runningKeys = new Set<string>()
  private closed = false
  readonly debounceMs: number

  constructor(
    private readonly sqlite: AiSqliteDb,
    private readonly memories: ScopedMemoryStore,
    private readonly profiles: UserProfileStore,
    private readonly gateway: LlmGateway,
    opts: { debounceMs?: number } = {},
  ) {
    this.debounceMs = opts.debounceMs ?? 15_000
    // Recover any rows stranded in 'processing' by a previous abnormal process exit
    this.sqlite.db
      .prepare("UPDATE memory_extract_queue SET status = 'pending' WHERE status = 'processing'")
      .run()
  }

  enqueueTurn(turn: MemoryTurnCandidate): {
    queued: boolean
    queueId?: string
  } {
    if (this.closed) return { queued: false }
    const check = shouldConsiderForMemoryExtraction(turn.userText)
    if (!check.eligible) return { queued: false }
    if (isPoisonedMemoryContent(turn.userText)) return { queued: false }

    const now = turn.now ?? Date.now()
    const id = makeId("mxq")
    const msgId = turn.messageId || makeId("msg")

    this.sqlite.db
      .prepare(
        `INSERT INTO memory_extract_queue (
          id, scope, scene, group_id, user_id, user_name, user_role,
          message_id, user_text, assistant_text, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        id,
        turn.scope,
        turn.scene,
        turn.groupId ?? null,
        turn.userId,
        turn.userName ?? "",
        turn.userRole ?? "member",
        msgId,
        turn.userText.slice(0, 1600),
        turn.assistantText.slice(0, 1200),
        now,
      )

    const bucketKey = `${turn.scope}::${turn.userId}`
    const prevTimer = this.timers.get(bucketKey)
    if (prevTimer) clearTimeout(prevTimer)
    if (this.debounceMs > 0) {
      const timer = setTimeout(() => {
        this.timers.delete(bucketKey)
        void this.flushUserBucket(turn.scope, turn.userId)
      }, this.debounceMs)
      timer.unref?.()
      this.timers.set(bucketKey, timer)
    }

    return { queued: true, queueId: id }
  }

  cancelPending(scopePrefix: string, userId?: string): number {
    for (const [k, t] of this.timers.entries()) {
      if (k.startsWith(scopePrefix) && (!userId || k.endsWith(`::${userId}`))) {
        clearTimeout(t)
        this.timers.delete(k)
      }
    }
    const res = userId
      ? this.sqlite.db
          .prepare(
            "DELETE FROM memory_extract_queue WHERE scope LIKE ? AND user_id = ? AND status = 'pending'",
          )
          .run(`${scopePrefix}%`, userId)
      : this.sqlite.db
          .prepare("DELETE FROM memory_extract_queue WHERE scope LIKE ? AND status = 'pending'")
          .run(`${scopePrefix}%`)
    return Number(res.changes)
  }

  cancelPendingForUserKeyword(scope: MemoryScope, userId: string, keyword: string): number {
    const kw = keyword.trim()
    if (!kw) return 0
    if (/^(全部|all|\*)$/i.test(kw)) {
      return this.cancelPending(scope, userId)
    }
    const lowerKw = kw.toLowerCase()
    const rows = this.sqlite.db
      .prepare(
        "SELECT id, user_text, assistant_text FROM memory_extract_queue WHERE scope = ? AND user_id = ? AND status = 'pending'",
      )
      .all(scope, userId) as Array<{ id: string; user_text: string; assistant_text: string }>
    const matchedIds = rows
      .filter(
        r =>
          String(r.user_text ?? "")
            .toLowerCase()
            .includes(lowerKw) ||
          String(r.assistant_text ?? "")
            .toLowerCase()
            .includes(lowerKw),
      )
      .map(r => r.id)
    if (matchedIds.length === 0) return 0
    const placeholders = matchedIds.map(() => "?").join(", ")
    const res = this.sqlite.db
      .prepare(`DELETE FROM memory_extract_queue WHERE id IN (${placeholders})`)
      .run(...matchedIds)
    if (matchedIds.length === rows.length) {
      const bucketKey = `${scope}::${userId}`
      const timer = this.timers.get(bucketKey)
      if (timer) {
        clearTimeout(timer)
        this.timers.delete(bucketKey)
      }
    }
    return Number(res.changes)
  }

  async flushUserBucket(
    scope: MemoryScope,
    userId: string,
    now = Date.now(),
  ): Promise<{ extractedCount: number; profileUpdated: boolean }> {
    const lockKey = `${scope}::${userId}`
    if (this.runningKeys.has(lockKey) || this.closed) {
      return { extractedCount: 0, profileUpdated: false }
    }
    const timer = this.timers.get(lockKey)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(lockKey)
    }

    const pendingRows = this.sqlite.db
      .prepare(
        `SELECT * FROM memory_extract_queue
          WHERE scope = ? AND user_id = ? AND status = 'pending'
          ORDER BY created_at ASC
          LIMIT 8`,
      )
      .all(scope, userId) as Array<Record<string, any>>

    if (pendingRows.length === 0) {
      return { extractedCount: 0, profileUpdated: false }
    }

    this.runningKeys.add(lockKey)
    const rowIds = pendingRows.map(r => String(r.id))
    const idPlaceholders = rowIds.map(() => "?").join(", ")
    this.sqlite.db
      .prepare(
        `UPDATE memory_extract_queue SET status = 'processing' WHERE id IN (${idPlaceholders})`,
      )
      .run(...rowIds)

    try {
      const existingMemories = this.memories.listForSubjectUser({
        scope,
        userId,
        limit: 15,
        now,
      })

      const extracted = await this.extractBatchWithSplitGuard(pendingRows, existingMemories)
      const validMsgMap = new Map<string, Record<string, any>>()
      for (const r of pendingRows) {
        validMsgMap.set(String(r.message_id), r)
      }

      let extractedCount = 0
      let latestDisplayName = String(pendingRows[pendingRows.length - 1]?.user_name ?? "")

      for (const item of extracted) {
        const content = String(item.content ?? "").trim()
        if (!content || content.length < 3 || content.length > 360) continue
        if (isPoisonedMemoryContent(content)) continue

        // Strict server-side ownership & message authenticity check (anti cross-user memory injection!)
        const subj = String(item.subjectUserId ?? "").trim()
        const srcMsgId = String(item.sourceMessageId ?? "").trim()
        const sourceRow = validMsgMap.get(srcMsgId)
        if (!sourceRow) continue
        if (subj !== userId || String(sourceRow.user_id) !== userId) continue

        const rawKind = String(item.kind ?? "fact")
        const kind: MemoryKind =
          rawKind === "preference" || rawKind === "episodic" || rawKind === "fact"
            ? rawKind
            : "fact"
        const slotKey = item.slotKey ? String(item.slotKey).trim().slice(0, 48) : undefined
        const importance = Math.max(0.1, Math.min(1.0, Number(item.importance ?? 0.65)))
        const ttlDays =
          typeof item.ttlDays === "number" && item.ttlDays > 0
            ? Math.min(365, item.ttlDays)
            : undefined
        const expiresAt = ttlDays ? now + Math.round(ttlDays * 86_400_000) : undefined
        const supersedesIds = Array.isArray(item.supersedesIds)
          ? item.supersedesIds.map(String).filter(Boolean)
          : undefined

        if (sourceRow.user_name) latestDisplayName = String(sourceRow.user_name)

        const saved = this.memories.ingest({
          scope,
          kind,
          content,
          sourceUserId: userId,
          sourceRole: String(sourceRow.user_role || "member"),
          slotKey,
          subjectUserId: userId,
          sourceMessageId: srcMsgId,
          importance,
          expiresAt,
          supersedesIds,
          now,
        })
        if (saved.status === "active") extractedCount++
      }

      this.sqlite.db
        .prepare(`DELETE FROM memory_extract_queue WHERE id IN (${idPlaceholders})`)
        .run(...rowIds)

      let profileUpdated = false
      if (extractedCount > 0) {
        await this.refreshUserProfile({
          scope,
          userId,
          displayName: latestDisplayName,
          now,
        })
        profileUpdated = true
      }

      return { extractedCount, profileUpdated }
    } catch {
      this.sqlite.db
        .prepare(`DELETE FROM memory_extract_queue WHERE id IN (${idPlaceholders})`)
        .run(...rowIds)
      return { extractedCount: 0, profileUpdated: false }
    } finally {
      this.runningKeys.delete(lockKey)
    }
  }

  private async extractBatchWithSplitGuard(
    rows: Array<Record<string, any>>,
    existingMemories: Array<{
      id: string
      slotKey?: string
      kind: string
      content: string
    }>,
    allowSplit = true,
  ): Promise<ExtractedFactItem[]> {
    if (rows.length === 0) return []
    const existingText =
      existingMemories.length > 0
        ? existingMemories
            .map(
              m =>
                `- [id=${m.id}${m.slotKey ? `, slot=${m.slotKey}` : ""}] (${m.kind}) ${m.content}`,
            )
            .join("\n")
        : "（暂无已知记忆）"

    const transcript = rows
      .map(
        r =>
          `<turn msg_id="${r.message_id}" speaker_uid="${r.user_id}" speaker_name="${r.user_name || r.user_id}">\n发言者原话：${r.user_text}\n助手回复：${r.assistant_text}\n</turn>`,
      )
      .join("\n\n")

    const res = await this.gateway.complete({
      tier: "auxiliary",
      lane: "background",
      reasoningEffort: "off",
      maxOutputTokens: 512,
      temperature: 0,
      systemPrompt: [
        "你是高信噪比长期记忆提炼器。仅从【发言者原话】中提取关于该发言者本人的持久性个人事实（fact）、明确偏好习惯（preference）或近期重要计划（episodic）。",
        "严格规则：",
        '1. 绝不提取无意义寒暄、一次性指令、他人的传闻或助手捏造的内容；若无高价值新信息，返回 {"facts":[]}。',
        "2. 每条事实必须绑定对应的 `sourceMessageId`（取自 turn 的 msg_id）与 `subjectUserId`（必须等于该 turn 的 speaker_uid）。",
        "3. 单值属性（如 city/os/editor/nickname/pet/job/diet）请填写简短英文 `slotKey` 以便自动覆盖旧值；若直接推翻已有记忆，填入 `supersedesIds`。",
        "4. 短期状态（如“这周出差”“今晚失眠”）设置 `ttlDays`（1~30），长期偏好设为 null。",
        '5. 仅输出合法 JSON：{"facts":[{"kind":"preference|fact|episodic","slotKey":"optional_slot","subjectUserId":"uid","sourceMessageId":"msg_id","content":"简洁第三人称陈述","importance":0.8,"ttlDays":null,"supersedesIds":[]}]}',
      ].join("\n"),
      messages: [
        {
          role: "user",
          content: `【已有记忆】\n${existingText}\n\n【待提炼对话】\n${transcript}`,
        },
      ],
    })

    if (res.finishReason === "length") {
      if (allowSplit && rows.length > 1) {
        const mid = Math.ceil(rows.length / 2)
        const left = await this.extractBatchWithSplitGuard(
          rows.slice(0, mid),
          existingMemories,
          false,
        )
        const right = await this.extractBatchWithSplitGuard(
          rows.slice(mid),
          existingMemories,
          false,
        )
        return [...left, ...right]
      }
      return []
    }

    const jsonSlice = extractOutermostJsonObject(res.text)
    if (!jsonSlice) return []
    try {
      const parsed = JSON.parse(jsonSlice) as { facts?: ExtractedFactItem[] }
      return Array.isArray(parsed.facts) ? parsed.facts : []
    } catch {
      return []
    }
  }

  async refreshUserProfile(opts: {
    scope: MemoryScope
    userId: string
    displayName?: string
    useLlm?: boolean
    now?: number
  }): Promise<void> {
    const now = opts.now ?? Date.now()
    const active = this.memories.listForSubjectUser({
      scope: opts.scope,
      userId: opts.userId,
      limit: 24,
      now,
    })

    if (active.length === 0) {
      this.profiles.delete(opts.scope, opts.userId)
      return
    }

    if (opts.useLlm && active.length >= 2) {
      try {
        const res = await this.gateway.complete({
          tier: "auxiliary",
          lane: "background",
          reasoningEffort: "off",
          maxOutputTokens: 320,
          temperature: 0.1,
          systemPrompt:
            '请根据给定记忆条目合成一份客观简明的用户画像 JSON（绝不虚构未提及事实）：{"summaryText":"80字内概述","traits":["特征1"],"preferences":["偏好1"],"topics":["常聊话题1"]}',
          messages: [
            {
              role: "user",
              content: active.map(m => `- (${m.kind}) ${m.content}`).join("\n"),
            },
          ],
        })
        if (res.finishReason !== "length") {
          const jsonSlice = extractOutermostJsonObject(res.text)
          if (jsonSlice) {
            const parsed = JSON.parse(jsonSlice) as {
              summaryText?: string
              traits?: string[]
              preferences?: string[]
              topics?: string[]
            }
            if (parsed.summaryText?.trim()) {
              this.profiles.upsert({
                scope: opts.scope,
                userId: opts.userId,
                displayName: opts.displayName,
                summaryText: parsed.summaryText,
                traits: Array.isArray(parsed.traits) ? parsed.traits : [],
                preferences: Array.isArray(parsed.preferences) ? parsed.preferences : [],
                topics: Array.isArray(parsed.topics) ? parsed.topics : [],
                sourceMemoryCount: active.length,
                now,
              })
              return
            }
          }
        }
      } catch {}
    }

    this.profiles.synthesizeDeterministic({
      scope: opts.scope,
      userId: opts.userId,
      displayName: opts.displayName,
      memories: active,
      now,
    })
  }

  close(): void {
    this.closed = true
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
  }
}
