import { createPlugin } from "philia/plugin"
import type { Event, Message } from "philia/protocol/type"
import type { MediaAttachment } from "../llm/types.js"
import type { PlannedDelivery } from "../media/delivery.js"
import { type AiRuntime, getActiveAiRuntime } from "../runtime.js"

function inspectMessage(
  evt: Event.Message,
  selfId: string,
): { mentionedSelf: boolean; text: string; imageUrls: string[] } {
  let mentionedSelf = false
  const texts: string[] = []
  const imageUrls: string[] = []

  for (const seg of evt.message ?? []) {
    if (seg.type === "mention" && seg.data === "user" && seg.id === selfId) {
      mentionedSelf = true
    } else if (seg.type === "text" && typeof seg.data === "string") {
      texts.push(seg.data)
    } else if (seg.type === "image") {
      if (seg.data === "url" && seg.url) {
        imageUrls.push(seg.url)
      } else if (seg.data === "binary" && seg.binary) {
        const b64 = Buffer.isBuffer(seg.binary) ? seg.binary.toString("base64") : seg.binary
        imageUrls.push(b64.startsWith("base64://") ? b64 : `base64://${b64}`)
      }
    }
  }
  return {
    mentionedSelf,
    text: texts.join("").trim(),
    imageUrls,
  }
}

async function dispatchPlannedDelivery(
  ctx: { reply: (msg: Message.Message) => Promise<unknown>; self: { id: string; name: string } },
  delivery: PlannedDelivery,
): Promise<void> {
  if (delivery.mode === "attachment" && delivery.attachment) {
    await ctx.reply({
      type: "file",
      name: delivery.attachment.filename,
      data: "binary",
      binary: Buffer.from(delivery.attachment.dataBase64, "base64"),
    })
    return
  }

  if (delivery.mode === "rendered_card" && delivery.card) {
    try {
      await ctx.reply({
        type: "image",
        name: "card.svg",
        summary: delivery.card.summaryText,
        data: "binary",
        binary: Buffer.from(delivery.card.svg, "utf8"),
      })
    } catch {
      await ctx.reply([{ type: "text", data: delivery.card.summaryText }])
    }
    return
  }

  if (delivery.mode === "forward_nodes" && delivery.forwardNodes?.length) {
    await ctx.reply({
      type: "forward",
      data: "nodes",
      title: "AI 详细回复",
      nodes: delivery.forwardNodes.map(n => ({
        user: { id: ctx.self.id, name: ctx.self.name },
        message: n.content,
      })),
    })
    return
  }

  for (const seg of delivery.segments ?? []) {
    const out: Message.MessageSegment[] = []
    if (seg.replyToMessageId) {
      out.push({ type: "reply", data: seg.replyToMessageId })
    }
    out.push({ type: "text", data: seg.text })
    await ctx.reply(out)
  }
}

async function collectInboundMedia(rt: AiRuntime, sources: string[]): Promise<MediaAttachment[]> {
  const attachments: MediaAttachment[] = []
  for (const src of sources.slice(0, 3)) {
    try {
      const cached = await rt.mediaCache.ingestSource(src, {
        allowLocalhost: rt.getSectionConfig().groupTrigger.allowLocalhostEndpoints,
      })
      const att = rt.mediaCache.toAttachment(cached.sha256)
      if (att) attachments.push(att)
    } catch {}
  }
  return attachments
}

export const chatPlugin = new createPlugin(
  "ai-chat",
  "多模型智能对话、防抖合并、意愿门控与四模式出站投递",
  100,
).event({ type: "message" }, async ctx => {
  const rt = getActiveAiRuntime()
  const evt = ctx.event as Event.Message
  if (!rt || evt.type !== "message") return
  if (typeof evt.id === "string" && evt.id.startsWith("vcap:")) return
  if ("is_self" in evt && evt.is_self) return

  const inspected = inspectMessage(evt, ctx.self.id)
  if (!inspected.text && inspected.imageUrls.length === 0) return

  const isGroup = evt.scene === "group" && Boolean(evt.group)
  const groupId = isGroup ? evt.group!.id : undefined
  const policy = groupId ? rt.getGroupPolicy(groupId) : undefined

  if (isGroup && groupId) {
    if (rt.loopBreaker.isMuted(groupId) || policy?.triggerMode === "disabled") return

    const peerCheck = rt.loopBreaker.allowPeerExchange(groupId, evt.user.id, {
      isLikelyBot: Boolean((evt.user as { is_bot?: boolean }).is_bot),
    })
    if (!peerCheck.allowed) return

    if (!inspected.mentionedSelf) {
      const ambientEnabled =
        policy?.ambientEnabled ?? rt.getSectionConfig().groupTrigger.ambientEnabled
      const gate = await rt.willingnessGate.evaluate({
        groupId,
        text: inspected.text,
        ambientEnabled,
        isMuted: rt.loopBreaker.isMuted(groupId),
        minGapSeconds: rt.getSectionConfig().groupTrigger.ambientMinGapSeconds,
        hourlyCap: rt.getSectionConfig().groupTrigger.ambientHourlyCap,
      })
      if (!gate.shouldReply) return
    }
  }

  const media = await collectInboundMedia(rt, inspected.imageUrls)
  const debounceKey = isGroup ? `group:${groupId}:${evt.user.id}` : `private:${evt.user.id}`
  const coalesced = await rt.debouncer.enqueue(debounceKey, inspected.text || "[图片消息]", {
    messageId: evt.id,
    media,
  })
  if (!coalesced) return

  const mergedMedia = coalesced.items.flatMap(i => i.media ?? []).slice(0, 4)
  const messageIds = coalesced.items.map(i => i.messageId).filter(Boolean) as string[]
  const firstMsgId = messageIds[0]
  const slotKey = isGroup ? `group:${groupId}` : `private:${evt.user.id}`

  try {
    const turnOut = await rt.executeChatTurn({
      scene: isGroup ? "group" : "private",
      groupId,
      userId: evt.user.id,
      userName: evt.user.name,
      userRole: (evt.user as { role?: string }).role,
      userText: coalesced.mergedText,
      replyToMessageId: isGroup ? firstMsgId : undefined,
      excludeMessageIds: messageIds,
      media: mergedMedia,
      token: coalesced.token,
    })

    if (turnOut.aborted || !turnOut.delivery) return

    await rt.commitSlot.runExclusive(slotKey, coalesced.token, async () => {
      if (isGroup && groupId && !rt.loopBreaker.allowOutboundReply(groupId, turnOut.replyText)) {
        return
      }
      await dispatchPlannedDelivery(ctx, turnOut.delivery!)
    })
  } finally {
    rt.debouncer.clearInFlight(debounceKey, coalesced.token)
  }
})

export default chatPlugin
