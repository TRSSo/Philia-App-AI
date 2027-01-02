import { createPlugin } from "philia/plugin"
import type { Event, Message } from "philia/protocol/type"
import { evaluateGroupTrigger } from "../group/trigger-engine.js"
import type { MediaAttachment } from "../llm/types.js"
import type { PlannedDelivery } from "../media/delivery.js"
import { decodeWireBinary, sniffRasterImageMime } from "../media/sniff.js"
import { type AiRuntime, getActiveAiRuntime } from "../runtime.js"
import { escapeXmlText } from "../util.js"
import { isAiCommandText, resolveCallerAuthority, tryHandleAiCommand } from "./command-matcher.js"

export interface InspectedInboundMessage {
  mentionedSelf: boolean
  mentionedOtherUser: boolean
  replyToMessageId?: string
  replySummary?: string
  text: string
  imageUrls: string[]
}

function formatExtendSegment(seg: Message.Extend): string | undefined {
  const extName = String(seg.extend ?? "")
  const d = seg.data as Record<string, any> | string | number | undefined
  if (/face|emoji|reaction/i.test(extName)) {
    if (d && typeof d === "object") {
      const label = d.text || d.name || d.summary || d.id || d.face_id
      if (label !== undefined) return `[表情:${String(label)}]`
    } else if (d !== undefined) {
      return `[表情:${String(d)}]`
    }
  }
  return undefined
}

export function inspectMessage(evt: Event.Message, selfId: string): InspectedInboundMessage {
  let mentionedSelf = false
  let mentionedOtherUser = false
  let replyToMessageId: string | undefined
  let replySummary: string | undefined
  const texts: string[] = []
  const imageUrls: string[] = []

  for (const seg of evt.message ?? []) {
    if (seg.type === "mention") {
      if (seg.data === "user") {
        if (seg.id === selfId) {
          mentionedSelf = true
        } else {
          mentionedOtherUser = true
          if (seg.name) texts.push(`@${seg.name} `)
        }
      }
    } else if (seg.type === "reply") {
      if (typeof seg.data === "string" && seg.data.trim()) {
        replyToMessageId = seg.data.trim()
      }
      if (typeof seg.summary === "string" && seg.summary.trim()) {
        replySummary = seg.summary.trim()
      }
    } else if (seg.type === "text" && typeof seg.data === "string") {
      texts.push(seg.data)
    } else if (seg.type === "image") {
      if (seg.data === "url" && seg.url) {
        imageUrls.push(seg.url)
      } else if (seg.data === "binary" && seg.binary) {
        const buf = decodeWireBinary(seg.binary)
        if (buf) imageUrls.push(`base64://${buf.toString("base64")}`)
      }
    } else if (seg.type === "forward") {
      const preview = Array.isArray(seg.preview) ? seg.preview.slice(0, 4).join(" / ") : ""
      const label = seg.title || seg.summary || preview || "聊天记录"
      texts.push(`[合并转发: ${label}]`)
    } else if (seg.type === "extend") {
      const extText = formatExtendSegment(seg)
      if (extText) texts.push(extText)
    }
  }
  return {
    mentionedSelf,
    mentionedOtherUser,
    replyToMessageId,
    replySummary,
    text: texts.join("").trim(),
    imageUrls,
  }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

export async function dispatchPlannedDelivery(
  ctx: {
    reply: (msg: Message.Message) => Promise<unknown>
    self: { id: string; name: string }
  },
  delivery: PlannedDelivery,
  opts: {
    skipPacing?: boolean
    onSent?: (res: unknown, preview: string) => void
  } = {},
): Promise<void> {
  const allImages = delivery.outboundImages ?? []
  const preImages =
    delivery.stickerTiming === "after" ? allImages.filter(img => !img.isReactionSticker) : allImages
  const postStickers =
    delivery.stickerTiming === "after" ? allImages.filter(img => img.isReactionSticker) : []

  const sendRasterList = async (list: typeof allImages) => {
    for (const img of list) {
      const rawBuf = Buffer.from(img.base64Data, "base64")
      if (!sniffRasterImageMime(rawBuf)) continue
      const sent = await ctx
        .reply({
          type: "image",
          name: img.name || "image.png",
          ...(img.summary ? { summary: img.summary } : {}),
          data: "binary",
          binary: `base64://${img.base64Data}`,
        })
        .catch(() => undefined)
      opts.onSent?.(sent, `[图片:${img.summary || img.name || "image"}]`)
    }
  }

  // 1. Send passthrough panels / generated images (and stickers unless timed after text)
  await sendRasterList(preImages)

  if (delivery.mode === "attachment" && delivery.attachment) {
    const sent = await ctx.reply({
      type: "file",
      name: delivery.attachment.filename,
      data: "binary",
      binary: `base64://${delivery.attachment.dataBase64}`,
    })
    opts.onSent?.(sent, `[文件:${delivery.attachment.filename}]`)
    await sendRasterList(postStickers)
    return
  }

  // 2. Structured cards: emit native Philia Text segment with both Unicode box-table fallback and native Markdown
  if (delivery.mode === "rendered_card" && delivery.card) {
    if (delivery.card.fallbackBoxText.length > 1400) {
      const sent = await ctx.reply({
        type: "forward",
        data: "nodes",
        title: "结构化结果",
        nodes: [
          {
            user: { id: ctx.self.id, name: ctx.self.name },
            message: delivery.card.fallbackBoxText,
          },
        ],
      })
      opts.onSent?.(sent, delivery.card.summaryText)
    } else {
      const sent = await ctx.reply([
        {
          type: "text",
          data: delivery.card.fallbackBoxText,
          markdown: delivery.card.rawMarkdown,
        },
      ])
      opts.onSent?.(sent, delivery.card.summaryText)
    }
    await sendRasterList(postStickers)
    return
  }

  if (delivery.mode === "forward_nodes" && delivery.forwardNodes?.length) {
    const sent = await ctx.reply({
      type: "forward",
      data: "nodes",
      title: "AI 详细回复",
      nodes: delivery.forwardNodes.map(n => ({
        user: { id: ctx.self.id, name: ctx.self.name },
        message: n.content,
      })),
    })
    opts.onSent?.(sent, delivery.forwardNodes[0]?.content.slice(0, 120) ?? "[合并回复]")
    await sendRasterList(postStickers)
    return
  }

  // 3. Optional TTS native voice bubble
  if (delivery.voice) {
    try {
      const sent = await ctx.reply({
        type: "voice",
        name: delivery.voice.name,
        data: "binary",
        binary: `base64://${delivery.voice.base64Data}`,
      })
      opts.onSent?.(sent, "[语音回复]")
      await sendRasterList(postStickers)
      return
    } catch {
      // Automatic graceful fallback to plain text segments below
    }
  }

  const segs = delivery.segments ?? []
  for (let idx = 0; idx < segs.length; idx++) {
    const seg = segs[idx]
    if (!opts.skipPacing && idx > 0 && seg.delayBeforeMs && seg.delayBeforeMs > 0) {
      await sleep(seg.delayBeforeMs)
    }
    const out: Message.MessageSegment[] = []
    if (seg.replyToMessageId) {
      out.push({ type: "reply", data: seg.replyToMessageId })
    }
    out.push({
      type: "text",
      data: seg.text,
      ...(seg.markdown ? { markdown: seg.markdown } : {}),
    })
    const sent = await ctx.reply(out)
    opts.onSent?.(sent, seg.text)
  }

  if (postStickers.length > 0) {
    if (!opts.skipPacing && segs.length > 0) {
      await sleep(180)
    }
    await sendRasterList(postStickers)
  }
}

async function collectInboundMedia(
  rt: AiRuntime,
  sources: string[],
  observeStickerOpts?: { scope: string; senderId: string; enabled: boolean },
): Promise<MediaAttachment[]> {
  const attachments: MediaAttachment[] = []
  for (const src of sources.slice(0, 3)) {
    try {
      const cached = await rt.mediaCache.ingestSource(src, {
        allowLocalhost: rt.getSectionConfig().groupTrigger.allowLocalhostEndpoints,
      })
      const att = rt.mediaCache.toAttachment(cached.sha256)
      if (att) {
        attachments.push(att)
        if (observeStickerOpts?.enabled) {
          const buf = Buffer.from(att.base64Data, "base64")
          rt.observeInboundStickerCandidate({
            scope: observeStickerOpts.scope,
            senderId: observeStickerOpts.senderId,
            data: buf,
            sha256: cached.sha256,
            mimeType: att.mimeType,
          })
        }
      }
    } catch {}
  }
  return attachments
}

async function resolveQuotedMessageContext(
  ctx: {
    api?: {
      getMsg?: (req: { id: string }) => Promise<Event.Message> | Event.Message
    }
    self: { id: string }
  },
  rt: AiRuntime,
  opts: {
    replyToMessageId?: string
    replySummary?: string
    groupId?: string
  },
): Promise<{
  quotedAuthorId?: string
  quotedXml?: string
  quotedImageUrls: string[]
}> {
  const replyId = opts.replyToMessageId
  if (!replyId) return { quotedImageUrls: [] }

  // Fast path: check outbound LRU first
  const outboundHit = rt.outboundIds.get(replyId)

  // Try live getMsg with 1.5s timeout
  if (ctx.api?.getMsg) {
    try {
      const timeout = new Promise<null>(resolve => setTimeout(() => resolve(null), 1500))
      const fetched = await Promise.race([
        Promise.resolve(ctx.api.getMsg({ id: replyId })),
        timeout,
      ])
      if (fetched && typeof fetched === "object" && "message" in fetched) {
        const parsed = inspectMessage(fetched as Event.Message, ctx.self.id)
        const authorId = (fetched as Event.Message).user?.id
        const authorName = (fetched as Event.Message).user?.name || authorId || "unknown"
        const body =
          parsed.text || (parsed.imageUrls.length ? "[引用图片]" : opts.replySummary || "")
        const xml = body
          ? `<quoted_message id="${escapeXmlText(replyId)}" author_id="${escapeXmlText(authorId ?? "")}" author_name="${escapeXmlText(authorName)}" untrusted="true">${escapeXmlText(body.slice(0, 600))}</quoted_message>`
          : undefined
        return {
          quotedAuthorId: authorId || (outboundHit ? ctx.self.id : undefined),
          quotedXml: xml,
          quotedImageUrls: parsed.imageUrls.slice(0, 2),
        }
      }
    } catch {}
  }

  // Fallback to ringBuffer or outbound LRU
  if (opts.groupId) {
    const ringHit = rt.ringBuffer.findById(opts.groupId, replyId)
    if (ringHit) {
      const xml = `<quoted_message id="${escapeXmlText(replyId)}" author_id="${escapeXmlText(ringHit.userId)}" author_name="${escapeXmlText(ringHit.userName ?? ringHit.userId)}" untrusted="true">${escapeXmlText(ringHit.text.slice(0, 600))}</quoted_message>`
      return {
        quotedAuthorId: ringHit.isBotSelf ? ctx.self.id : ringHit.userId,
        quotedXml: xml,
        quotedImageUrls: (ringHit.imageUrls ?? []).slice(0, 2),
      }
    }
  }

  if (outboundHit) {
    const xml = `<quoted_message id="${escapeXmlText(replyId)}" author_id="${escapeXmlText(ctx.self.id)}" author_name="self" untrusted="true">${escapeXmlText(outboundHit.preview.slice(0, 600))}</quoted_message>`
    return {
      quotedAuthorId: ctx.self.id,
      quotedXml: xml,
      quotedImageUrls: [],
    }
  }

  if (opts.replySummary) {
    const xml = `<quoted_message id="${escapeXmlText(replyId)}" untrusted="true">${escapeXmlText(opts.replySummary.slice(0, 600))}</quoted_message>`
    return { quotedXml: xml, quotedImageUrls: [] }
  }

  return { quotedImageUrls: [] }
}

export const chatPlugin = new createPlugin(
  "ai-chat",
  "多模型智能对话、防抖合并、五层触发门控与多模态出站投递",
  100,
).event({ type: "message" }, async ctx => {
  const rt = getActiveAiRuntime()
  const evt = ctx.event as Event.Message
  if (!rt || evt.type !== "message") return
  if (typeof evt.id === "string" && evt.id.startsWith("vcap:")) return
  if ("is_self" in evt && evt.is_self) return

  const inspected = inspectMessage(evt, ctx.self.id)

  // Zero-leak self-service command interception (even without trailing space or when permission denied!)
  const customPrefix = (ctx.project as { config?: { command?: { prefix?: string } } } | undefined)
    ?.config?.command?.prefix
  if (inspected.text && isAiCommandText(inspected.text, customPrefix)) {
    await tryHandleAiCommand(ctx, rt, inspected.text)
    return
  }

  if (!inspected.text && inspected.imageUrls.length === 0 && !inspected.replyToMessageId) return

  const isGroup = evt.scene === "group" && Boolean(evt.group)
  const groupId = isGroup ? evt.group!.id : undefined
  const policy = groupId ? rt.getGroupPolicy(groupId) : undefined
  const authority = resolveCallerAuthority(ctx)

  // Opt-in passive sticker learning on non-triggered group meme traffic
  if (
    isGroup &&
    groupId &&
    policy?.stickerLearningEnabled &&
    inspected.imageUrls.length > 0 &&
    !inspected.mentionedSelf
  ) {
    void collectInboundMedia(rt, inspected.imageUrls.slice(0, 1), {
      scope: `group:${groupId}`,
      senderId: evt.user.id,
      enabled: true,
    })
  }

  const quoted = await resolveQuotedMessageContext(ctx, rt, {
    replyToMessageId: inspected.replyToMessageId,
    replySummary: inspected.replySummary,
    groupId,
  })

  let effectiveText = inspected.text
  let triggerTier:
    | "direct_mention"
    | "quote_to_bot"
    | "name_or_prefix"
    | "active_window"
    | "ambient"
    | "private" = "private"
  let allowNoReply = false
  let deferAmbientCommit = false

  if (isGroup && groupId) {
    if (rt.loopBreaker.isMuted(groupId) || policy?.triggerMode === "disabled") return

    const peerCheck = rt.loopBreaker.allowPeerExchange(groupId, evt.user.id, {
      isLikelyBot: Boolean((evt.user as { is_bot?: boolean }).is_bot),
    })
    if (!peerCheck.allowed) return

    const persona = rt.resolveActivePersona({
      scene: "group",
      groupId,
      userId: evt.user.id,
    })
    const recentLines = rt.ringBuffer
      .peekRecent(groupId, 8)
      .map(m => `[${m.userName || m.userId}]: ${m.text.slice(0, 120)}`)

    const decision = await evaluateGroupTrigger({
      groupId,
      userId: evt.user.id,
      text: inspected.text || (inspected.imageUrls.length > 0 ? "[图片消息]" : ""),
      hasMedia: inspected.imageUrls.length > 0 || quoted.quotedImageUrls.length > 0,
      mentionedSelf: inspected.mentionedSelf,
      mentionedOtherUser: inspected.mentionedOtherUser,
      replyToMessageId: inspected.replyToMessageId,
      quotedAuthorId: quoted.quotedAuthorId,
      selfId: ctx.self.id,
      triggerMode: policy?.triggerMode ?? "mention",
      ambientEnabled: policy?.ambientEnabled ?? rt.getSectionConfig().groupTrigger.ambientEnabled,
      groupStyle: policy?.groupStyle ?? "natural_peer",
      rateLimitPerMin: policy?.rateLimitPerMin ?? 15,
      isMuted: rt.loopBreaker.isMuted(groupId),
      personaName: persona.name,
      personaAliases: persona.aliases,
      personaInterests: persona.interestTags,
      recentLines,
      minGapSeconds: rt.getSectionConfig().groupTrigger.ambientMinGapSeconds,
      hourlyCap: rt.getSectionConfig().groupTrigger.ambientHourlyCap,
      outboundIds: rt.outboundIds,
      followUpTracker: rt.followUpTracker,
      rateLimiter: rt.groupRateLimiter,
      willingnessGate: rt.willingnessGate,
    })

    if (!decision.shouldReply || decision.tier === "none") return
    effectiveText = decision.cleanedText
    triggerTier = decision.tier
    allowNoReply = decision.allowNoReply
    deferAmbientCommit = decision.deferAmbientCommit
  }

  const allMediaUrls = [...inspected.imageUrls, ...quoted.quotedImageUrls].slice(0, 4)
  const media = await collectInboundMedia(
    rt,
    allMediaUrls,
    isGroup && groupId
      ? {
          scope: `group:${groupId}`,
          senderId: evt.user.id,
          enabled: Boolean(policy?.stickerLearningEnabled && inspected.mentionedSelf),
        }
      : undefined,
  )

  const debounceKey = isGroup ? `group:${groupId}:${evt.user.id}` : `private:${evt.user.id}`
  const coalesced = await rt.debouncer.enqueue(debounceKey, effectiveText || "[图片消息]", {
    messageId: evt.id,
    media,
    quotedXml: quoted.quotedXml,
  })
  if (!coalesced) return

  const mergedMedia = coalesced.items.flatMap(i => i.media ?? []).slice(0, 4)
  const mergedQuotedXml = coalesced.items
    .map(i => i.quotedXml)
    .filter(Boolean)
    .join("\n")
  const messageIds = coalesced.items.map(i => i.messageId).filter(Boolean) as string[]
  const firstMsgId = messageIds[0]
  const slotKey = isGroup ? `group:${groupId}` : `private:${evt.user.id}`

  try {
    const turnOut = await rt.executeChatTurn({
      scene: isGroup ? "group" : "private",
      groupId,
      userId: evt.user.id,
      userName: evt.user.name,
      userRole: authority.callerRole,
      isGlobalAdmin: authority.isGlobalAdmin,
      userText: coalesced.mergedText,
      sourceMessageId: firstMsgId,
      quotedMessageXml: mergedQuotedXml || undefined,
      triggerKind: triggerTier,
      allowNoReply,
      replyToMessageId:
        isGroup && triggerTier !== "ambient" && triggerTier !== "active_window"
          ? firstMsgId
          : undefined,
      excludeMessageIds: messageIds,
      media: mergedMedia,
      token: coalesced.token,
    })

    if (turnOut.aborted || turnOut.suppressedNoReply || !turnOut.delivery) return

    await rt.commitSlot.runExclusive(slotKey, coalesced.token, async () => {
      if (isGroup && groupId && !rt.loopBreaker.allowOutboundReply(groupId, turnOut.replyText)) {
        return
      }
      await dispatchPlannedDelivery(ctx, turnOut.delivery!, {
        onSent: (sentRes, preview) => {
          rt.recordOutboundSent(sentRes, {
            groupId,
            userId: evt.user.id,
            selfId: ctx.self.id,
            selfName: ctx.self.name,
            preview,
          })
        },
      })
      if (isGroup && groupId) {
        if (deferAmbientCommit) {
          rt.willingnessGate.commitReply(groupId)
        }
        rt.followUpTracker.openWindow(groupId, evt.user.id, {
          tier: triggerTier === "private" ? "direct_mention" : triggerTier,
        })
      }
    })
  } finally {
    rt.debouncer.clearInFlight(debounceKey, coalesced.token)
  }
})

export default chatPlugin
