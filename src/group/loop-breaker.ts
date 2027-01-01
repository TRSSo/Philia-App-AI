import { sha256Hex } from "../util.js"

const MUTE_COMMANDS = new Set(["stop", "#静音", "/ai mute", "#ai静音"])
const UNMUTE_COMMANDS = new Set(["#恢复", "/ai unmute", "#ai恢复"])

export type KillSwitchAction = "muted" | "unmuted" | "none"

export class GroupLoopBreaker {
  private mutedGroups = new Set<string>()
  private exchangeTimestamps = new Map<string, number[]>()
  private recentReplyHashes = new Map<string, string[]>()

  constructor(private maxBotExchangesPerMin = 3) {}

  setMaxExchangesPerMin(limit: number): void {
    this.maxBotExchangesPerMin = Math.max(1, limit)
  }

  evaluateAdminKillSwitch(groupId: string, rawText: string, senderRole?: string): KillSwitchAction {
    const isAdmin = senderRole === "owner" || senderRole === "admin"
    if (!isAdmin) return "none"
    const normalized = rawText.trim().toLowerCase()
    if (MUTE_COMMANDS.has(normalized)) {
      this.mutedGroups.add(groupId)
      return "muted"
    }
    if (UNMUTE_COMMANDS.has(normalized)) {
      this.mutedGroups.delete(groupId)
      return "unmuted"
    }
    return "none"
  }

  isMuted(groupId: string): boolean {
    return this.mutedGroups.has(groupId)
  }

  setMuted(groupId: string, muted: boolean): void {
    if (muted) this.mutedGroups.add(groupId)
    else this.mutedGroups.delete(groupId)
  }

  allowPeerExchange(
    groupId: string,
    senderId: string,
    opts: { isLikelyBot?: boolean; now?: number } = {},
  ): { allowed: boolean; reason?: string } {
    if (this.mutedGroups.has(groupId)) {
      return { allowed: false, reason: "GROUP_MUTED" }
    }
    if (!opts.isLikelyBot) {
      return { allowed: true }
    }
    const now = opts.now ?? Date.now()
    const key = `${groupId}:${senderId}`
    const prev = (this.exchangeTimestamps.get(key) ?? []).filter(ts => now - ts < 60_000)
    if (prev.length >= this.maxBotExchangesPerMin) {
      return { allowed: false, reason: "BOT_LOOP_RATE_EXCEEDED" }
    }
    prev.push(now)
    this.exchangeTimestamps.set(key, prev)
    return { allowed: true }
  }

  allowOutboundReply(groupId: string, replyText: string): boolean {
    if (this.mutedGroups.has(groupId)) return false
    const normalized = replyText.trim().toLowerCase()
    if (!normalized) return false
    const hash = sha256Hex(normalized)
    const history = this.recentReplyHashes.get(groupId) ?? []
    if (
      history.length >= 2 &&
      history[history.length - 1] === hash &&
      history[history.length - 2] === hash
    ) {
      return false
    }
    history.push(hash)
    if (history.length > 6) history.shift()
    this.recentReplyHashes.set(groupId, history)
    return true
  }
}
