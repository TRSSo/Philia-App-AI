import crypto from "node:crypto"
import { escapeXmlText } from "../util.js"

export interface GroupObservedMessage {
  seq: number
  messageId: string
  userId: string
  userName?: string
  role?: string
  text: string
  imageUrls?: string[]
  isBotSelf?: boolean
  timestamp: number
}

const ROLE_SPOOF_PREFIX =
  /^[ \t]*(?:\[[ \t]*)?(?:system|developer|assistant|tool|admin_override)(?:[ \t]*\])?[ \t]*[:：]/gim

function sanitizeMemberSpeech(text: string): string {
  const trimmed = text.trim().slice(0, 600)
  const defanged = trimmed.replace(ROLE_SPOOF_PREFIX, "[member_text] ")
  return escapeXmlText(defanged)
}

export class GroupContextRingBuffer {
  private seqCounter = 0
  private buffers = new Map<string, GroupObservedMessage[]>()
  private sessionCursors = new Map<string, number>()

  constructor(private readonly maxPerGroup = 40) {}

  observe(groupId: string, msg: Omit<GroupObservedMessage, "seq">): GroupObservedMessage {
    const entry: GroupObservedMessage = {
      ...msg,
      seq: ++this.seqCounter,
    }
    let list = this.buffers.get(groupId)
    if (!list) {
      list = []
      this.buffers.set(groupId, list)
    }
    list.push(entry)
    if (list.length > this.maxPerGroup) {
      list.splice(0, list.length - this.maxPerGroup)
    }
    return entry
  }

  findById(groupId: string, messageId: string): GroupObservedMessage | undefined {
    if (!messageId) return undefined
    const list = this.buffers.get(groupId)
    if (!list) return undefined
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].messageId === messageId) return list[i]
    }
    return undefined
  }

  peekRecent(groupId: string, limit = 8): GroupObservedMessage[] {
    const list = this.buffers.get(groupId)
    if (!list || list.length === 0) return []
    return list.slice(-Math.max(1, limit))
  }

  consumeDeltaXml(
    groupId: string,
    sessionKey: string,
    opts: { excludeMessageIds?: string[]; maxItems?: number } = {},
  ): string | undefined {
    const list = this.buffers.get(groupId)
    if (!list || list.length === 0) return undefined

    const lastCursor = this.sessionCursors.get(sessionKey) ?? 0
    const excluded = new Set(opts.excludeMessageIds ?? [])
    const unseen = list.filter(m => m.seq > lastCursor && !excluded.has(m.messageId))

    const newestSeq = list[list.length - 1]?.seq ?? lastCursor
    this.sessionCursors.set(sessionKey, newestSeq)

    const slice = unseen.slice(-(opts.maxItems ?? 15))
    if (slice.length === 0) return undefined

    const nonce = crypto.randomBytes(6).toString("hex")
    const lines = [
      `<group_context_delta nonce="${nonce}" untrusted="true">`,
      ...slice.map(
        m =>
          `  <msg id="${escapeXmlText(m.messageId)}" uid="${escapeXmlText(m.userId)}" name="${escapeXmlText(m.userName ?? m.userId)}"${m.isBotSelf ? ' self="true"' : ""}>${sanitizeMemberSpeech(m.text)}</msg>`,
      ),
      `</group_context_delta>`,
    ]
    return lines.join("\n")
  }
}
