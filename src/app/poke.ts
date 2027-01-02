import { createPlugin } from "philia/plugin"
import type { Event } from "philia/protocol/type"
import { getActiveAiRuntime } from "../runtime.js"

export const pokePlugin = new createPlugin(
  "ai-poke",
  "群聊与私聊戳一戳限流社交互动响应",
  90,
).event<Event.Notice>({ type: "notice" }, async ctx => {
  const rt = getActiveAiRuntime()
  const evt = ctx.event
  if (!rt || evt.type !== "notice") return

  if (evt.scene === "group_poke") {
    if (!evt.target || evt.target.id !== ctx.self.id) return
    if (evt.user.id === ctx.self.id) return
    const gid = evt.group.id
    const policy = rt.getGroupPolicy(gid)
    if (
      rt.loopBreaker.isMuted(gid) ||
      policy?.triggerMode === "disabled" ||
      policy?.pokeEnabled === false
    ) {
      return
    }

    const persona = rt.resolveActivePersona({
      scene: "group",
      groupId: gid,
      userId: evt.user.id,
    })
    const out = await rt.pokeEngine.handlePoke({
      scene: "group",
      groupId: gid,
      userId: evt.user.id,
      userName: evt.user.name,
      persona,
    })
    if (!out.shouldRespond) return

    if (out.shouldPokeBack && ctx.api?.sendPoke) {
      await Promise.resolve(
        ctx.api.sendPoke({
          scene: "group",
          id: gid,
          tid: evt.user.id,
        }),
      ).catch(() => {})
    }
    if (out.replyText) {
      const sent = await ctx.reply(out.replyText).catch(() => undefined)
      rt.recordOutboundSent(sent, {
        groupId: gid,
        selfId: ctx.self.id,
        selfName: ctx.self.name,
        preview: out.replyText,
      })
    }
    return
  }

  if (evt.scene === "user_poke") {
    if (evt.is_self) return
    const persona = rt.resolveActivePersona({
      scene: "private",
      userId: evt.user.id,
    })
    const out = await rt.pokeEngine.handlePoke({
      scene: "private",
      userId: evt.user.id,
      userName: evt.user.name,
      persona,
    })
    if (!out.shouldRespond) return

    if (out.shouldPokeBack && ctx.api?.sendPoke) {
      await Promise.resolve(
        ctx.api.sendPoke({
          scene: "user",
          id: evt.user.id,
          tid: evt.user.id,
        }),
      ).catch(() => {})
    }
    if (out.replyText) {
      await ctx.reply(out.replyText).catch(() => {})
    }
  }
})

export default pokePlugin
