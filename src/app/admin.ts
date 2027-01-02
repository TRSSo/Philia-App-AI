import { createPlugin, type } from "philia/plugin"
import { roleRank } from "../capability/types.js"
import { getActiveAiRuntime } from "../runtime.js"
import { resolveCallerAuthority, resolveEffectiveUserRole } from "./command-matcher.js"

export const adminPlugin = new createPlugin(
  "ai-admin",
  "AI 审批确认指令、状态诊断与对外摘要能力暴露",
  -50,
)
  .command(
    "approve",
    async (ctx, args) => {
      const rt = getActiveAiRuntime()
      if (!rt) return
      const id = args.trim().split(/\s+/)[0]
      if (!id) {
        await ctx.reply("用法：/approve <审批单号>")
        return
      }
      const authority = resolveCallerAuthority(ctx)
      const res = await rt.security.resolveApproval({
        id,
        approve: true,
        resolverId: authority.callerId,
        resolverRole: authority.callerRole,
        callerScope: authority.callerScope,
        isGlobalAdmin: authority.isGlobalAdmin,
      })
      if (!res.ok) {
        await ctx.reply(`审批失败：${res.error}`)
        return
      }
      await ctx.reply(`已批准操作单 ${id}（能力：${res.approval?.capabilityId}）。`)
    },
    { permission: type.PermissionLevel.Admin },
  )
  .command(
    "reject",
    async (ctx, args) => {
      const rt = getActiveAiRuntime()
      if (!rt) return
      const id = args.trim().split(/\s+/)[0]
      if (!id) {
        await ctx.reply("用法：/reject <审批单号>")
        return
      }
      const authority = resolveCallerAuthority(ctx)
      const res = await rt.security.resolveApproval({
        id,
        approve: false,
        resolverId: authority.callerId,
        resolverRole: authority.callerRole,
        callerScope: authority.callerScope,
        isGlobalAdmin: authority.isGlobalAdmin,
      })
      if (!res.ok) {
        await ctx.reply(`拒绝操作失败：${res.error}`)
        return
      }
      await ctx.reply(`已拒绝操作单 ${id}。`)
    },
    { permission: type.PermissionLevel.Admin },
  )
  .command("ai.clear", async ctx => {
    const rt = getActiveAiRuntime()
    if (!rt) return
    if (ctx.event.scene === "group" && ctx.event.group) {
      const callerRole = resolveEffectiveUserRole(ctx)
      if (roleRank(callerRole) < roleRank("admin")) {
        await ctx.reply("权限不足：重置本群共享会话上下文需要群管理员或群主权限。")
        return
      }
      const gid = ctx.event.group.id
      rt.debouncer.cancelByPrefix(`group:${gid}:`)
      rt.memoryLifecycle.cancelPending(`group:${gid}`)
      rt.memoryLifecycle.cancelPending(`user_in_group:${gid}:`)
      rt.followUpTracker.clearGroup(gid)
      rt.clearSessionHistory(`group:${gid}`)
      await ctx.reply("当前会话上下文已重置。")
      return
    }
    const uid = ctx.event.user.id
    rt.debouncer.cancelByPrefix(`private:${uid}`)
    rt.memoryLifecycle.cancelPending(`private:${uid}`, uid)
    rt.clearSessionHistory(`private:${uid}`)
    await ctx.reply("当前会话上下文已重置。")
  })
  .tool<{ text: string; maxLength?: number }, { summary: string }>(
    "ai.summarize_text",
    {
      title: "AI 文本摘要生成",
      description: "供其他 Philia 插件调用的轻量级文本摘要结构化能力",
      sideEffects: "read_only",
      permission: type.PermissionLevel.User,
      tags: ["ai", "summary"],
      parameters: {
        type: "object",
        required: ["text"],
        properties: {
          text: { type: "string", minLength: 1 },
          maxLength: { type: "integer", minimum: 30, maximum: 1000 },
        },
        additionalProperties: false,
      },
    },
    async (_ctx, args) => {
      const rt = getActiveAiRuntime()
      if (!rt) throw new Error("AI_RUNTIME_UNAVAILABLE")
      const maxLen = args.maxLength ?? 200
      const res = await rt.gateway.complete({
        tier: "auxiliary",
        lane: "background",
        reasoningEffort: "off",
        maxOutputTokens: Math.max(128, Math.ceil(maxLen * 1.6)),
        systemPrompt: `请将输入文本浓缩为不超过 ${maxLen} 字的准确中文摘要，仅输出摘要正文。`,
        messages: [{ role: "user", content: String(args.text).slice(0, 8000) }],
      })
      return { summary: res.text.trim() }
    },
  )

export default adminPlugin
