import type { AiSqliteDb } from "../storage/db.js"
import {
  type AffinityStage,
  stageGuidanceLabel,
  type UserRelationshipRecord,
} from "../storage/relationship-store.js"
import { escapeXmlText } from "../util.js"

export type BotMoodKind = "calm" | "lively" | "focused" | "playful" | "tired"

export interface BotMoodRecord {
  scope: string
  mood: BotMoodKind
  socialBattery: number
  recentSpamScore: number
  updatedAt: number
}

const SERIOUS_CODE_OR_ERROR_RE =
  /(```|`[^`\n]{4,}`|traceback|exception|error:|typeerror|syntaxerror|referenceerror|segfault|panic:|stack[ \t]?trace|报错|崩溃|异常|排查|怎么修|挂了|死锁|内存泄漏|sql|dockerfile|nginx|systemd|权限拒绝|编译失败)/i

function hasSqlSelectFromClause(text: string): boolean {
  const lower = text.slice(0, 4096).toLowerCase()
  let searchFrom = 0
  while (searchFrom < lower.length) {
    const sel = lower.indexOf("select", searchFrom)
    if (sel < 0) return false
    const beforeOk = sel === 0 || !/[a-z0-9_]/.test(lower[sel - 1] ?? "")
    const afterChar = lower[sel + 6] ?? ""
    if (beforeOk && /\s/.test(afterChar)) {
      let cur = sel + 7
      while (cur < lower.length && /\s/.test(lower[cur] ?? "")) cur++
      if (cur < lower.length) {
        const frm = lower.indexOf("from", cur)
        if (
          frm > cur &&
          /\s/.test(lower[frm - 1] ?? "") &&
          (frm + 4 >= lower.length || /\s/.test(lower[frm + 4] ?? ""))
        ) {
          return true
        }
      }
    }
    searchFrom = sel + 6
  }
  return false
}

export function detectSeriousTurnOverride(userText: string, hasToolActivity = false): boolean {
  if (hasToolActivity) return true
  const trimmed = userText.trim()
  if (!trimmed) return false
  if (SERIOUS_CODE_OR_ERROR_RE.test(trimmed) || hasSqlSelectFromClause(trimmed)) return true
  if (trimmed.length >= 220 && trimmed.includes("\n")) return true
  return false
}

export function evaluateInteractionAffinityDelta(userText: string): {
  delta: number
  reason: string
  isSpamOrAbuse: boolean
} {
  const t = userText.trim()
  if (!t) return { delta: 0, reason: "empty", isSpamOrAbuse: false }
  if (/(傻逼|弱智|废物|滚蛋|智障|垃圾机器人|fuck\s+you|idiot)/i.test(t)) {
    return { delta: -4.0, reason: "hostile_language", isSpamOrAbuse: true }
  }
  if (/^(.)\1{10,}$/.test(t)) {
    return { delta: -1.0, reason: "repetitive_spam", isSpamOrAbuse: true }
  }
  if (/(谢谢|多谢|帮大忙|太强了|靠谱|好用|赞|辛苦了|nice|thanks)/i.test(t)) {
    return { delta: 1.8, reason: "appreciation", isSpamOrAbuse: false }
  }
  if (t.length >= 12) {
    return { delta: 1.0, reason: "meaningful_dialogue", isSpamOrAbuse: false }
  }
  return { delta: 0.5, reason: "casual_chat", isSpamOrAbuse: false }
}

export class BotMoodEngine {
  constructor(private readonly sqlite: AiSqliteDb) {}

  getState(scope: string, now = Date.now()): BotMoodRecord {
    const row = this.sqlite.db.prepare("SELECT * FROM bot_mood_state WHERE scope = ?").get(scope) as
      | Record<string, any>
      | undefined

    const hour = new Date(now).getHours()
    const isLateNight = hour >= 1 && hour < 6

    if (!row) {
      return {
        scope,
        mood: isLateNight ? "tired" : "calm",
        socialBattery: isLateNight ? 62 : 85,
        recentSpamScore: 0,
        updatedAt: now,
      }
    }

    const elapsedMin = Math.max(0, (now - Number(row.updated_at ?? now)) / 60_000)
    const recoveredBattery = Math.min(100, Number(row.social_battery ?? 85) + elapsedMin * 0.8)
    const cooledSpam = Math.max(0, Number(row.recent_spam_score ?? 0) - elapsedMin * 0.5)
    let mood = (row.mood || "calm") as BotMoodKind
    if (recoveredBattery < 25) {
      mood = "tired"
    } else if (isLateNight && mood === "lively") {
      mood = "calm"
    }

    return {
      scope,
      mood,
      socialBattery: Number(recoveredBattery.toFixed(1)),
      recentSpamScore: Number(cooledSpam.toFixed(2)),
      updatedAt: Number(row.updated_at ?? now),
    }
  }

  transitionOnTurn(opts: {
    scope: string
    userText: string
    seriousOverride: boolean
    isSpamOrAbuse?: boolean
    affinityStage?: AffinityStage
    batteryDrain?: number
    now?: number
  }): BotMoodRecord {
    const now = opts.now ?? Date.now()
    const cur = this.getState(opts.scope, now)
    const drain = opts.batteryDrain ?? (opts.isSpamOrAbuse ? 8 : 2.2)
    const nextBattery = Math.max(5, Math.min(100, Number((cur.socialBattery - drain).toFixed(1))))
    const nextSpam = opts.isSpamOrAbuse
      ? Math.min(20, cur.recentSpamScore + 3)
      : Math.max(0, cur.recentSpamScore - 0.3)

    const hour = new Date(now).getHours()
    let nextMood: BotMoodKind
    if (opts.seriousOverride) {
      nextMood = "focused"
    } else if (nextBattery < 25 || (hour >= 2 && hour < 6 && nextBattery < 55)) {
      nextMood = "tired"
    } else if (opts.isSpamOrAbuse || nextSpam >= 6) {
      nextMood = "calm"
    } else if (
      (opts.affinityStage === "banter" || opts.affinityStage === "close") &&
      nextBattery >= 55 &&
      /(哈哈|笑死|槽|梗|摸鱼|离谱|好玩)/.test(opts.userText)
    ) {
      nextMood = "playful"
    } else if (nextBattery >= 68 && hour >= 18 && hour <= 23) {
      nextMood = "lively"
    } else {
      nextMood = "calm"
    }

    this.sqlite.db
      .prepare(
        `INSERT INTO bot_mood_state (scope, mood, social_battery, recent_spam_score, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET
           mood = excluded.mood,
           social_battery = excluded.social_battery,
           recent_spam_score = excluded.recent_spam_score,
           updated_at = excluded.updated_at`,
      )
      .run(opts.scope, nextMood, nextBattery, nextSpam, now)

    return {
      scope: opts.scope,
      mood: nextMood,
      socialBattery: nextBattery,
      recentSpamScore: nextSpam,
      updatedAt: now,
    }
  }
}

export function formatInteractionStateXml(opts: {
  relationship: UserRelationshipRecord
  mood: BotMoodRecord
  seriousOverride: boolean
  triggerKind?: string
  allowNoReply?: boolean
}): string {
  const effectiveMood: BotMoodKind = opts.seriousOverride ? "focused" : opts.mood.mood
  const guidance = opts.seriousOverride
    ? "当前为技术/排障/工具严肃回合（骨在神先）：专注准确解答，暂停调侃、口癖与表情包标签。"
    : stageGuidanceLabel(opts.relationship.stage)
  const nickAttr = opts.relationship.customNickname
    ? ` preferred_nickname="${escapeXmlText(opts.relationship.customNickname)}"`
    : ""
  const triggerAttr = opts.triggerKind ? ` trigger="${escapeXmlText(opts.triggerKind)}"` : ""
  const noReplyAttr = opts.allowNoReply ? ' allow_no_reply="true"' : ' allow_no_reply="false"'

  return `<interaction_state affinity="${opts.relationship.affinity.toFixed(1)}" affinity_stage="${opts.relationship.stage}" mood="${effectiveMood}" social_battery="${opts.mood.socialBattery.toFixed(0)}" serious_override="${opts.seriousOverride ? "true" : "false"}"${nickAttr}${triggerAttr}${noReplyAttr}>${escapeXmlText(guidance)}</interaction_state>`
}
