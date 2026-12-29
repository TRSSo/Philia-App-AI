import { createPlugin } from "philia/plugin"
import type { Event } from "philia/protocol/type"
import { getActiveAiRuntime } from "../runtime.js"

function extractPlainText(msg: Event.Message): string {
  const parts: string[] = []
  for (const seg of msg.message ?? []) {
    if (seg.type === "text" && typeof seg.data === "string") {
      parts.push(seg.data)
    }
  }
  return parts.join("").trim()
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

    const plainText = extractPlainText(evt)
    if (evt.scene === "group" && evt.group) {
      const userRole = (evt.user as { role?: string }).role
      const killAction = rt.loopBreaker.evaluateAdminKillSwitch(evt.group.id, plainText, userRole)
      if (killAction === "muted") {
        rt.debouncer.cancelByPrefix(`group:${evt.group.id}:`)
        await ctx.reply("已启用本群 AI 紧急静音。管理员可发送 #恢复 重新开启。")
        return true
      }
      if (killAction === "unmuted") {
        await ctx.reply("已解除本群 AI 静音状态。")
        return true
      }

      if (plainText) {
        rt.ringBuffer.observe(evt.group.id, {
          messageId: evt.id,
          userId: evt.user.id,
          userName: evt.user.name,
          role: userRole,
          text: plainText,
          timestamp: (evt.time || Math.floor(Date.now() / 1000)) * 1000,
        })
      }
    }

    return next()
  },
  { type: "message" },
)

export default guardPlugin
