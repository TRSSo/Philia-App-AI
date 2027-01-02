import { createPlugin } from "philia/plugin"
import type { Event } from "philia/protocol/type"
import { decodeWireBinary } from "../media/sniff.js"
import { getActiveAiRuntime } from "../runtime.js"
import { isAiCommandText, resolveEffectiveUserRole } from "./command-matcher.js"

function extractGuardSummary(msg: Event.Message): {
  text: string
  imageUrls: string[]
} {
  const parts: string[] = []
  const imageUrls: string[] = []
  for (const seg of msg.message ?? []) {
    if (seg.type === "text" && typeof seg.data === "string") {
      parts.push(seg.data)
    } else if (seg.type === "image") {
      if (seg.data === "url" && seg.url) {
        imageUrls.push(seg.url)
      } else if (seg.data === "binary" && seg.binary) {
        const buf = decodeWireBinary(seg.binary)
        if (buf) imageUrls.push(`base64://${buf.toString("base64")}`)
      }
    } else if (seg.type === "forward") {
      parts.push(`[合并转发${seg.title ? `:${seg.title}` : ""}]`)
    }
  }
  const joined = parts.join("").trim()
  if (!joined && imageUrls.length > 0) {
    return { text: "[图片]", imageUrls }
  }
  return { text: joined, imageUrls }
}

export const guardPlugin = new createPlugin(
  "ai-guard",
  "群聊紧急静音开关前置守卫与被动增量观察缓冲",
  -100,
).middleware(
  async (ctx, next) => {
    const rt = getActiveAiRuntime()
    const evt = ctx.event as Event.Message
    if (!rt || evt.type !== "message") return next()

    if (typeof evt.id === "string" && evt.id.startsWith("vcap:")) {
      return next()
    }
    if ("is_self" in evt && evt.is_self) {
      return next()
    }

    const { text: plainText, imageUrls } = extractGuardSummary(evt)
    if (evt.scene === "group" && evt.group) {
      const gid = evt.group.id
      const effectiveRole = resolveEffectiveUserRole(ctx)
      const killAction = rt.loopBreaker.evaluateAdminKillSwitch(gid, plainText, effectiveRole)
      if (killAction === "muted") {
        rt.debouncer.cancelByPrefix(`group:${gid}:`)
        rt.followUpTracker.clearGroup(gid)
        await ctx.reply("已启用本群 AI 紧急静音。管理员可发送 #恢复 重新开启。")
        return true
      }
      if (killAction === "unmuted") {
        await ctx.reply("已解除本群 AI 静音状态。")
        return true
      }

      // Exclude slash/hash AI commands from ringBuffer, recap log, and slang mining!
      const customPrefix = (
        ctx.project as { config?: { command?: { prefix?: string } } } | undefined
      )?.config?.command?.prefix
      if (plainText && !isAiCommandText(plainText, customPrefix)) {
        const tsMs = (evt.time || Math.floor(Date.now() / 1000)) * 1000
        const isLikelyBot = Boolean((evt.user as { is_bot?: boolean }).is_bot)

        rt.ringBuffer.observe(gid, {
          messageId: evt.id,
          userId: evt.user.id,
          userName: evt.user.name,
          role: effectiveRole,
          text: plainText,
          ...(imageUrls.length > 0 ? { imageUrls } : {}),
          timestamp: tsMs,
        })

        rt.messageLog.append({
          groupId: gid,
          messageId: evt.id,
          userId: evt.user.id,
          userName: evt.user.name,
          isBot: isLikelyBot,
          text: plainText,
          ts: tsMs,
        })

        const policy = rt.getGroupPolicy(gid)
        if (!isLikelyBot && policy?.slangMiningEnabled !== false && plainText !== "[图片]") {
          rt.slangMiner.notifyHumanMessage(gid)
        }
      }
    }

    return next()
  },
  { type: "message" },
)

export default guardPlugin
