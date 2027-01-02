import type { AmbientWillingnessGate, GroupSocialStyle } from "./willingness-gate.js"

export type GroupTriggerTier =
  "direct_mention" | "quote_to_bot" | "name_or_prefix" | "active_window" | "ambient" | "none"

export interface OutboundMsgMeta {
  messageId: string
  groupId?: string
  userId?: string
  preview: string
  timestamp: number
}

export class OutboundMessageIdLru {
  private entries = new Map<string, OutboundMsgMeta>()

  constructor(private readonly maxEntries = 1024) {}

  record(meta: OutboundMsgMeta): void {
    const id = String(meta.messageId ?? "").trim()
    if (!id) return
    if (this.entries.has(id)) this.entries.delete(id)
    this.entries.set(id, meta)
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
  }

  has(messageId?: string): boolean {
    if (!messageId) return false
    return this.entries.has(String(messageId).trim())
  }

  get(messageId?: string): OutboundMsgMeta | undefined {
    if (!messageId) return undefined
    return this.entries.get(String(messageId).trim())
  }
}

interface ActiveWindowEntry {
  expiresAt: number
  lastTier: GroupTriggerTier
}

const EXIT_WINDOW_RE =
  /^(不用了|没事了|先这样|算了不用|退下吧?|闭嘴|别说了|好的谢谢先这样|ok\s*thanks\s*bye)[。！!～~]*$/i

export class ActiveFollowUpTracker {
  private windows = new Map<string, ActiveWindowEntry>()

  private pruneExpired(now: number): void {
    if (this.windows.size <= 512) return
    for (const [k, v] of this.windows.entries()) {
      if (now >= v.expiresAt) this.windows.delete(k)
    }
  }

  openWindow(
    groupId: string,
    userId: string,
    opts: { durationMs?: number; tier?: GroupTriggerTier; now?: number } = {},
  ): void {
    const now = opts.now ?? Date.now()
    this.pruneExpired(now)
    const duration = opts.durationMs ?? (opts.tier === "ambient" ? 45_000 : 60_000)
    this.windows.set(`${groupId}:${userId}`, {
      expiresAt: now + duration,
      lastTier: opts.tier ?? "direct_mention",
    })
  }

  closeWindow(groupId: string, userId: string): void {
    this.windows.delete(`${groupId}:${userId}`)
  }

  clearGroup(groupId: string): void {
    const prefix = `${groupId}:`
    for (const k of this.windows.keys()) {
      if (k.startsWith(prefix)) this.windows.delete(k)
    }
  }

  checkFollowUp(opts: {
    groupId: string
    userId: string
    text: string
    mentionedOtherUser: boolean
    repliedToOtherUser: boolean
    now?: number
  }): boolean {
    const now = opts.now ?? Date.now()
    const key = `${opts.groupId}:${opts.userId}`
    const entry = this.windows.get(key)
    if (!entry) return false
    if (now >= entry.expiresAt) {
      this.windows.delete(key)
      return false
    }
    const trimmed = opts.text.trim()
    if (opts.mentionedOtherUser || opts.repliedToOtherUser || EXIT_WINDOW_RE.test(trimmed)) {
      this.windows.delete(key)
      return false
    }
    if (trimmed.length < 2 || /^[/#]/.test(trimmed)) return false
    return true
  }
}

export class GroupMinuteRateLimiter {
  private buckets = new Map<string, number[]>()

  allow(groupId: string, limitPerMin: number, now = Date.now()): boolean {
    if (this.buckets.size > 512) {
      for (const [gid, list] of this.buckets.entries()) {
        const alive = list.filter(ts => now - ts < 60_000)
        if (alive.length === 0) this.buckets.delete(gid)
        else this.buckets.set(gid, alive)
      }
    }
    const cap = Math.max(1, limitPerMin)
    const recent = (this.buckets.get(groupId) ?? []).filter(ts => now - ts < 60_000)
    if (recent.length >= cap) {
      this.buckets.set(groupId, recent)
      return false
    }
    recent.push(now)
    this.buckets.set(groupId, recent)
    return true
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function matchBoundarySafeAlias(text: string, names: string[]): string | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined

  for (const raw of names) {
    const alias = raw.trim()
    if (alias.length < 2) continue
    const isAsciiWord = /^[a-z0-9_-]+$/i.test(alias)
    if (isAsciiWord) {
      const re = new RegExp(`(?:^|[^a-z0-9_/-])${escapeRegExp(alias)}(?:$|[^a-z0-9_/-])`, "i")
      if (re.test(trimmed)) return alias
    } else {
      // CJK / mixed name: avoid matching inside URLs or code identifiers
      const withoutUrls = trimmed.replace(/https?:\/\/\S+/gi, " ")
      if (withoutUrls.toLowerCase().includes(alias.toLowerCase())) {
        return alias
      }
    }
  }
  return undefined
}

export interface GroupTriggerEvalInput {
  groupId: string
  userId: string
  text: string
  hasMedia: boolean
  mentionedSelf: boolean
  mentionedOtherUser: boolean
  replyToMessageId?: string
  quotedAuthorId?: string
  selfId: string
  triggerMode: "mention" | "prefix" | "ambient" | "disabled"
  ambientEnabled: boolean
  groupStyle: GroupSocialStyle
  rateLimitPerMin: number
  isMuted: boolean
  personaName: string
  personaAliases: string[]
  personaInterests: string[]
  recentLines: string[]
  minGapSeconds: number
  hourlyCap: number
  outboundIds: OutboundMessageIdLru
  followUpTracker: ActiveFollowUpTracker
  rateLimiter: GroupMinuteRateLimiter
  willingnessGate: AmbientWillingnessGate
  now?: number
}

export interface GroupTriggerDecision {
  shouldReply: boolean
  tier: GroupTriggerTier
  reason: string
  cleanedText: string
  allowNoReply: boolean
  deferAmbientCommit: boolean
}

export async function evaluateGroupTrigger(
  input: GroupTriggerEvalInput,
): Promise<GroupTriggerDecision> {
  const now = input.now ?? Date.now()
  const baseText = input.text.trim()

  if (input.isMuted || input.triggerMode === "disabled") {
    return {
      shouldReply: false,
      tier: "none",
      reason: "DISABLED_OR_MUTED",
      cleanedText: baseText,
      allowNoReply: false,
      deferAmbientCommit: false,
    }
  }

  const isQuoteToBot = Boolean(
    input.replyToMessageId &&
      (input.outboundIds.has(input.replyToMessageId) ||
        (input.quotedAuthorId && input.quotedAuthorId === input.selfId)),
  )
  const repliedToOtherUser = Boolean(input.replyToMessageId && !isQuoteToBot)

  // P0: Direct @mention
  if (input.mentionedSelf) {
    if (!input.rateLimiter.allow(input.groupId, input.rateLimitPerMin, now)) {
      return {
        shouldReply: false,
        tier: "none",
        reason: "GROUP_RATE_LIMITED",
        cleanedText: baseText,
        allowNoReply: false,
        deferAmbientCommit: false,
      }
    }
    return {
      shouldReply: true,
      tier: "direct_mention",
      reason: "P0_MENTION_SELF",
      cleanedText: baseText,
      allowNoReply: false,
      deferAmbientCommit: false,
    }
  }

  // P1: Quote-reply to a bot message
  if (isQuoteToBot && !input.mentionedOtherUser) {
    if (!input.rateLimiter.allow(input.groupId, input.rateLimitPerMin, now)) {
      return {
        shouldReply: false,
        tier: "none",
        reason: "GROUP_RATE_LIMITED",
        cleanedText: baseText,
        allowNoReply: false,
        deferAmbientCommit: false,
      }
    }
    return {
      shouldReply: true,
      tier: "quote_to_bot",
      reason: "P1_QUOTE_REPLY_TO_BOT",
      cleanedText: baseText,
      allowNoReply: false,
      deferAmbientCommit: false,
    }
  }

  // P2: Prefix trigger or boundary-safe persona name / alias callout
  const candidateAliases = [input.personaName, ...input.personaAliases].filter(Boolean)
  if (input.triggerMode === "prefix") {
    const prefixes = ["ai ", "AI ", ...candidateAliases]
    for (const p of prefixes) {
      const cleanP = p.trim()
      if (!cleanP) continue
      const prefixRe = new RegExp(`^${escapeRegExp(cleanP)}[,，:：\\s]+([\\s\\S]*)$`, "i")
      const m = prefixRe.exec(baseText)
      if (m) {
        if (!input.rateLimiter.allow(input.groupId, input.rateLimitPerMin, now)) {
          return {
            shouldReply: false,
            tier: "none",
            reason: "GROUP_RATE_LIMITED",
            cleanedText: baseText,
            allowNoReply: false,
            deferAmbientCommit: false,
          }
        }
        return {
          shouldReply: true,
          tier: "name_or_prefix",
          reason: `P2_PREFIX:${cleanP}`,
          cleanedText: m[1].trim() || baseText,
          allowNoReply: false,
          deferAmbientCommit: false,
        }
      }
    }
  } else if (!input.mentionedOtherUser && !repliedToOtherUser) {
    const hitAlias = matchBoundarySafeAlias(baseText, candidateAliases)
    if (hitAlias) {
      if (!input.rateLimiter.allow(input.groupId, input.rateLimitPerMin, now)) {
        return {
          shouldReply: false,
          tier: "none",
          reason: "GROUP_RATE_LIMITED",
          cleanedText: baseText,
          allowNoReply: false,
          deferAmbientCommit: false,
        }
      }
      return {
        shouldReply: true,
        tier: "name_or_prefix",
        reason: `P2_ALIAS:${hitAlias}`,
        cleanedText: baseText,
        allowNoReply: false,
        deferAmbientCommit: false,
      }
    }
  }

  // P3: Active conversational follow-up window (45-60s for same user in same group)
  if (
    input.followUpTracker.checkFollowUp({
      groupId: input.groupId,
      userId: input.userId,
      text: baseText,
      mentionedOtherUser: input.mentionedOtherUser,
      repliedToOtherUser,
      now,
    })
  ) {
    if (!input.rateLimiter.allow(input.groupId, input.rateLimitPerMin, now)) {
      return {
        shouldReply: false,
        tier: "none",
        reason: "GROUP_RATE_LIMITED",
        cleanedText: baseText,
        allowNoReply: false,
        deferAmbientCommit: false,
      }
    }
    return {
      shouldReply: true,
      tier: "active_window",
      reason: "P3_ACTIVE_FOLLOWUP_WINDOW",
      cleanedText: baseText,
      allowNoReply: true,
      deferAmbientCommit: false,
    }
  }

  // P4: Context-aware Ambient Willingness Gate
  const effectiveAmbient = input.ambientEnabled || input.triggerMode === "ambient"
  if (effectiveAmbient && !input.mentionedOtherUser) {
    const gate = await input.willingnessGate.evaluate({
      groupId: input.groupId,
      text: baseText,
      ambientEnabled: true,
      isMuted: input.isMuted,
      minGapSeconds: input.minGapSeconds,
      hourlyCap: input.hourlyCap,
      groupStyle: input.groupStyle,
      recentLines: input.recentLines,
      personaName: input.personaName,
      personaInterests: input.personaInterests,
      commitImmediately: false,
      now,
    })
    if (gate.shouldReply) {
      if (!input.rateLimiter.allow(input.groupId, input.rateLimitPerMin, now)) {
        return {
          shouldReply: false,
          tier: "none",
          reason: "GROUP_RATE_LIMITED",
          cleanedText: baseText,
          allowNoReply: false,
          deferAmbientCommit: false,
        }
      }
      return {
        shouldReply: true,
        tier: "ambient",
        reason: gate.reason,
        cleanedText: baseText,
        allowNoReply: true,
        deferAmbientCommit: true,
      }
    }
    return {
      shouldReply: false,
      tier: "none",
      reason: gate.reason,
      cleanedText: baseText,
      allowNoReply: false,
      deferAmbientCommit: false,
    }
  }

  return {
    shouldReply: false,
    tier: "none",
    reason: "NO_TRIGGER_MATCH",
    cleanedText: baseText,
    allowNoReply: false,
    deferAmbientCommit: false,
  }
}
