import { escapeXmlText, makeId } from "../util.js"
import type { AiSqliteDb } from "./db.js"
import { isPoisonedMemoryContent } from "./scoped-memory.js"

export type AffinityStage = "guarded" | "stranger" | "familiar" | "banter" | "close"

export interface UserRelationshipRecord {
  scope: string
  userId: string
  userName: string
  affinity: number
  stage: AffinityStage
  dailyDelta: number
  dailyBucket: string
  interactionCount: number
  interactionDays: number
  lastInteractionAt: number
  customNickname: string
  impressionTags: string[]
  updatedAt: number
}

const BASELINE_AFFINITY = 15.0
const DAILY_MAX_GAIN = 15.0
const DAILY_MAX_LOSS = -25.0

function formatLocalDayBucket(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

export function resolveAffinityStageWithHysteresis(
  score: number,
  prevStage?: AffinityStage,
): AffinityStage {
  const classifyRaw = (v: number): AffinityStage => {
    if (v < 10) return "guarded"
    if (v < 30) return "stranger"
    if (v < 55) return "familiar"
    if (v < 80) return "banter"
    return "close"
  }

  if (!prevStage) return classifyRaw(score)

  // +/- 3.0 hysteresis deadband across stage boundaries (10, 30, 55, 80)
  switch (prevStage) {
    case "guarded":
      return score >= 13 ? classifyRaw(score) : "guarded"
    case "stranger":
      if (score < 7) return "guarded"
      if (score >= 33) return classifyRaw(score)
      return "stranger"
    case "familiar":
      if (score < 27) return classifyRaw(score)
      if (score >= 58) return classifyRaw(score)
      return "familiar"
    case "banter":
      if (score < 52) return classifyRaw(score)
      if (score >= 83) return "close"
      return "banter"
    case "close":
      return score < 77 ? classifyRaw(score) : "close"
  }
}

export function sanitizeRelationshipLabel(raw: string, maxLen = 24): string {
  const stripped = raw
    .replace(/[\p{Cc}<>[\]`]/gu, "")
    .replace(/(system|developer|assistant|admin|owner|master)/gi, "")
    .trim()
    .slice(0, maxLen)
  if (!stripped || isPoisonedMemoryContent(stripped)) return ""
  return stripped
}

export class RelationshipStore {
  constructor(private readonly sqlite: AiSqliteDb) {}

  private applyLazyInactivityDecay(
    affinity: number,
    lastInteractionAt: number,
    now: number,
  ): number {
    if (!lastInteractionAt || now <= lastInteractionAt) return affinity
    const idleDays = (now - lastInteractionAt) / 86_400_000
    if (idleDays <= 7) return affinity
    const decayAmount = (idleDays - 7) * 0.5
    if (affinity > BASELINE_AFFINITY) {
      return Math.max(BASELINE_AFFINITY, Number((affinity - decayAmount).toFixed(2)))
    }
    if (affinity < BASELINE_AFFINITY) {
      return Math.min(BASELINE_AFFINITY, Number((affinity + decayAmount).toFixed(2)))
    }
    return affinity
  }

  private rowToRecord(r: Record<string, any>, now = Date.now()): UserRelationshipRecord {
    let tags: string[] = []
    try {
      const parsed = JSON.parse(r.impression_tags_json || "[]")
      if (Array.isArray(parsed)) tags = parsed.map(String).filter(Boolean)
    } catch {
      tags = []
    }
    const lastTs = Number(r.last_interaction_at ?? 0)
    const rawAffinity = Number(r.affinity ?? BASELINE_AFFINITY)
    const decayed = this.applyLazyInactivityDecay(rawAffinity, lastTs, now)
    const prevStage = (r.stage || "stranger") as AffinityStage
    const stage = resolveAffinityStageWithHysteresis(decayed, prevStage)
    const todayBucket = formatLocalDayBucket(now)
    const storedBucket = String(r.daily_bucket ?? "")
    return {
      scope: String(r.scope),
      userId: String(r.user_id),
      userName: String(r.user_name ?? ""),
      affinity: decayed,
      stage,
      dailyDelta: storedBucket === todayBucket ? Number(r.daily_delta ?? 0) : 0,
      dailyBucket: storedBucket === todayBucket ? storedBucket : todayBucket,
      interactionCount: Number(r.interaction_count ?? 0),
      interactionDays: Number(r.interaction_days ?? 0),
      lastInteractionAt: lastTs,
      customNickname: String(r.custom_nickname ?? ""),
      impressionTags: tags,
      updatedAt: Number(r.updated_at ?? 0),
    }
  }

  getOrDefault(
    scope: string,
    userId: string,
    userName = "",
    now = Date.now(),
  ): UserRelationshipRecord {
    const row = this.sqlite.db
      .prepare("SELECT * FROM user_relationships WHERE scope = ? AND user_id = ?")
      .get(scope, userId) as Record<string, any> | undefined
    if (row) return this.rowToRecord(row, now)
    return {
      scope,
      userId,
      userName,
      affinity: BASELINE_AFFINITY,
      stage: "stranger",
      dailyDelta: 0,
      dailyBucket: formatLocalDayBucket(now),
      interactionCount: 0,
      interactionDays: 0,
      lastInteractionAt: 0,
      customNickname: "",
      impressionTags: [],
      updatedAt: now,
    }
  }

  recordInteraction(input: {
    scope: string
    userId: string
    userName?: string
    delta: number
    reason: string
    customNickname?: string
    impressionTags?: string[]
    now?: number
  }): UserRelationshipRecord {
    const now = input.now ?? Date.now()
    const current = this.getOrDefault(input.scope, input.userId, input.userName ?? "", now)
    const todayBucket = formatLocalDayBucket(now)

    let effectiveDelta = input.delta
    if (effectiveDelta > 0) {
      const remainingGain = Math.max(0, DAILY_MAX_GAIN - Math.max(0, current.dailyDelta))
      effectiveDelta = Math.min(effectiveDelta, remainingGain)
    } else if (effectiveDelta < 0) {
      const remainingLoss = Math.min(0, DAILY_MAX_LOSS - Math.min(0, current.dailyDelta))
      effectiveDelta = Math.max(effectiveDelta, remainingLoss)
    }

    const nextAffinity = Math.max(
      0,
      Math.min(100, Number((current.affinity + effectiveDelta).toFixed(2))),
    )
    const nextStage = resolveAffinityStageWithHysteresis(nextAffinity, current.stage)
    const nextDailyDelta = Number((current.dailyDelta + effectiveDelta).toFixed(2))

    const prevRow = this.sqlite.db
      .prepare("SELECT last_day_bucket FROM user_relationships WHERE scope = ? AND user_id = ?")
      .get(input.scope, input.userId) as { last_day_bucket?: string } | undefined
    const isNewDay = prevRow?.last_day_bucket !== todayBucket
    const nextDays = current.interactionDays + (isNewDay ? 1 : 0)
    const nextCount = current.interactionCount + 1

    const nickname =
      input.customNickname !== undefined
        ? sanitizeRelationshipLabel(input.customNickname, 24)
        : current.customNickname
    const mergedTags =
      input.impressionTags !== undefined
        ? input.impressionTags
            .map(t => sanitizeRelationshipLabel(t, 18))
            .filter(Boolean)
            .slice(0, 8)
        : current.impressionTags

    this.sqlite.db
      .prepare(
        `INSERT INTO user_relationships (
          scope, user_id, user_name, affinity, stage, daily_delta, daily_bucket,
          interaction_count, interaction_days, last_day_bucket, last_interaction_at,
          custom_nickname, impression_tags_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope, user_id) DO UPDATE SET
          user_name = CASE WHEN excluded.user_name != '' THEN excluded.user_name ELSE user_relationships.user_name END,
          affinity = excluded.affinity,
          stage = excluded.stage,
          daily_delta = excluded.daily_delta,
          daily_bucket = excluded.daily_bucket,
          interaction_count = excluded.interaction_count,
          interaction_days = excluded.interaction_days,
          last_day_bucket = excluded.last_day_bucket,
          last_interaction_at = excluded.last_interaction_at,
          custom_nickname = excluded.custom_nickname,
          impression_tags_json = excluded.impression_tags_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.scope,
        input.userId,
        (input.userName ?? current.userName).trim(),
        nextAffinity,
        nextStage,
        nextDailyDelta,
        todayBucket,
        nextCount,
        nextDays,
        todayBucket,
        now,
        nickname,
        JSON.stringify(mergedTags),
        now,
      )

    if (Math.abs(effectiveDelta) >= 0.05) {
      this.sqlite.db
        .prepare(
          "INSERT INTO relationship_events (id, scope, user_id, delta, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          makeId("rel"),
          input.scope,
          input.userId,
          effectiveDelta,
          input.reason.slice(0, 120),
          now,
        )
    }

    return this.getOrDefault(input.scope, input.userId, input.userName ?? "", now)
  }

  upsertAdminOverride(input: {
    scope: string
    userId: string
    userName?: string
    affinity?: number
    customNickname?: string
    impressionTags?: string[]
    now?: number
  }): UserRelationshipRecord {
    const now = input.now ?? Date.now()
    const current = this.getOrDefault(input.scope, input.userId, input.userName ?? "", now)
    const affinity =
      input.affinity !== undefined
        ? Math.max(0, Math.min(100, Number(input.affinity)))
        : current.affinity
    const stage = resolveAffinityStageWithHysteresis(affinity)
    const nickname =
      input.customNickname !== undefined
        ? sanitizeRelationshipLabel(input.customNickname, 24)
        : current.customNickname
    const tags =
      input.impressionTags !== undefined
        ? input.impressionTags
            .map(t => sanitizeRelationshipLabel(t, 18))
            .filter(Boolean)
            .slice(0, 8)
        : current.impressionTags

    this.sqlite.db
      .prepare(
        `INSERT INTO user_relationships (
          scope, user_id, user_name, affinity, stage, daily_delta, daily_bucket,
          interaction_count, interaction_days, last_day_bucket, last_interaction_at,
          custom_nickname, impression_tags_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope, user_id) DO UPDATE SET
          user_name = CASE WHEN excluded.user_name != '' THEN excluded.user_name ELSE user_relationships.user_name END,
          affinity = excluded.affinity,
          stage = excluded.stage,
          custom_nickname = excluded.custom_nickname,
          impression_tags_json = excluded.impression_tags_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.scope,
        input.userId,
        (input.userName ?? current.userName).trim(),
        affinity,
        stage,
        current.dailyDelta,
        current.dailyBucket,
        current.interactionCount,
        current.interactionDays,
        current.dailyBucket,
        current.lastInteractionAt || now,
        nickname,
        JSON.stringify(tags),
        now,
      )
    return this.getOrDefault(input.scope, input.userId, input.userName ?? "", now)
  }

  list(filter: { scope?: string; limit?: number } = {}): UserRelationshipRecord[] {
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100))
    const rows = filter.scope
      ? (this.sqlite.db
          .prepare(
            "SELECT * FROM user_relationships WHERE scope = ? ORDER BY affinity DESC, updated_at DESC LIMIT ?",
          )
          .all(filter.scope, limit) as Array<Record<string, any>>)
      : (this.sqlite.db
          .prepare(
            "SELECT * FROM user_relationships ORDER BY affinity DESC, updated_at DESC LIMIT ?",
          )
          .all(limit) as Array<Record<string, any>>)
    const now = Date.now()
    return rows.map(r => this.rowToRecord(r, now))
  }
}

export function stageGuidanceLabel(stage: AffinityStage): string {
  switch (stage) {
    case "guarded":
      return "保持克制礼貌与边界感，简短客观回应，不开玩笑"
    case "stranger":
      return "自然友善的初识分寸，礼貌利落，不强行套近乎"
    case "familiar":
      return "熟络同桌语气，轻松自然，可偶尔接轻梗"
    case "banter":
      return "默契熟人损友感，可适度幽默吐槽，关键问题依然靠谱"
    case "close":
      return "高度信任的老搭档，真诚温暖、默契直白"
  }
}

export function formatRelationshipBadge(rec: UserRelationshipRecord): string {
  const stageMap: Record<AffinityStage, string> = {
    guarded: "保持距离",
    stranger: "初识群友",
    familiar: "熟络同伴",
    banter: "默契损友",
    close: "铁杆搭档",
  }
  return `${stageMap[rec.stage]} (${rec.affinity.toFixed(1)}/100 · 互动 ${rec.interactionDays} 天 / ${rec.interactionCount} 次)${rec.customNickname ? ` · 专属称呼「${escapeXmlText(rec.customNickname)}」` : ""}`
}
