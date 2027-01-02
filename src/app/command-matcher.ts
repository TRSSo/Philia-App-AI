import type { Event, Message } from "philia/protocol/type"
import { normalizeRole, type RoleLevel, roleRank } from "../capability/types.js"
import type { AiRuntime } from "../runtime.js"
import { formatRelationshipBadge } from "../storage/relationship-store.js"
import type { MemoryScope } from "../storage/scoped-memory.js"

const AI_COMMAND_GUARD_RE =
  /^(?:[/#]ai(?:\.clear|帮助|状态|人格|画像|记忆|忘掉|好感|总结|重置|help|status|persona|profile|memory|forget|affinity|recap|reset)?(?=$|[\s:：])|#爬楼(?=$|[\s\d:：])|\/(?:approve|reject)(?=$|\s))/i

function normalizeWithCustomPrefix(trimmed: string, customPrefix?: string): string {
  if (!trimmed) return ""
  const p = customPrefix?.trim()
  if (p && p !== "/" && p !== "#" && trimmed.startsWith(p)) {
    return `/${trimmed.slice(p.length)}`
  }
  return trimmed
}

export function isAiCommandText(rawText: string, customPrefix?: string): boolean {
  const normalized = normalizeWithCustomPrefix(rawText.trim(), customPrefix)
  if (!normalized) return false
  return AI_COMMAND_GUARD_RE.test(normalized)
}

export function resolveEffectiveUserRole(ctx: {
  project?: {
    config?: {
      permission?: {
        owners?: Array<string | number>
        admins?: Array<string | number>
      }
    }
  }
  event: { user?: { id?: string; role?: string } }
}): RoleLevel {
  const uid = String(ctx.event?.user?.id ?? "")
  const perm = ctx.project?.config?.permission
  if (uid && perm?.owners?.map(String).includes(uid)) {
    return "owner"
  }
  if (uid && perm?.admins?.map(String).includes(uid)) {
    return "admin"
  }
  return normalizeRole(ctx.event?.user?.role)
}

export function resolveCallerAuthority(ctx: {
  project?: {
    config?: {
      permission?: {
        owners?: Array<string | number>
        admins?: Array<string | number>
      }
    }
  }
  event: { scene?: string; group?: { id?: string }; user?: { id?: string; role?: string } }
}): {
  callerId: string
  callerRole: RoleLevel
  isGlobalAdmin: boolean
  callerScope: string
} {
  const callerId = String(ctx.event?.user?.id ?? "")
  const perm = ctx.project?.config?.permission
  const isOwner = Boolean(callerId && perm?.owners?.map(String).includes(callerId))
  const isConfiguredAdmin = Boolean(callerId && perm?.admins?.map(String).includes(callerId))
  const isGlobalAdmin = isOwner || isConfiguredAdmin
  const callerRole: RoleLevel = isOwner
    ? "owner"
    : isConfiguredAdmin
      ? "admin"
      : normalizeRole(ctx.event?.user?.role)
  const callerScope =
    ctx.event?.scene === "group" && ctx.event?.group?.id
      ? `group:${ctx.event.group.id}`
      : `private:${callerId}`
  return { callerId, callerRole, isGlobalAdmin, callerScope }
}

export interface CommandReplyContext {
  reply: (msg: Message.Message) => Promise<unknown>
  self: { id: string; name: string }
  project?: {
    config?: {
      command?: {
        prefix?: string
        split?: string
      }
      permission?: {
        owners?: Array<string | number>
        admins?: Array<string | number>
      }
    }
  }
  event: Event.Message
}

const MOOD_CN: Record<string, string> = {
  calm: "平和",
  lively: "活跃",
  focused: "专注",
  playful: "俏皮",
  tired: "低电量",
}

export async function tryHandleAiCommand(
  ctx: CommandReplyContext,
  rt: AiRuntime,
  rawText: string,
): Promise<boolean> {
  const customPrefix = ctx.project?.config?.command?.prefix
  const trimmed = normalizeWithCustomPrefix(rawText.trim(), customPrefix)
  if (!isAiCommandText(trimmed)) return false

  // Let adminPlugin handle /approve & /reject when arguments are valid, or intercept unauthorized / malformed calls cleanly without leaking to LLM
  if (/^\/(?:approve|reject)(?=$|\s)/i.test(trimmed)) {
    const isApprove = /^\/approve/i.test(trimmed)
    const rest = trimmed.replace(/^\/(?:approve|reject)\s*/i, "").trim()
    const auth = resolveCallerAuthority(ctx)
    if (roleRank(auth.callerRole) < roleRank("admin")) {
      await ctx.reply("权限不足：审批操作仅限管理员或群主执行。")
      return true
    }
    if (!rest) {
      await ctx.reply(`用法：/${isApprove ? "approve" : "reject"} <审批单号>`)
      return true
    }
    const id = rest.split(/\s+/)[0]
    const res = await rt.security.resolveApproval({
      id,
      approve: isApprove,
      resolverId: auth.callerId,
      resolverRole: auth.callerRole,
      callerScope: auth.callerScope,
      isGlobalAdmin: auth.isGlobalAdmin,
    })
    if (!res.ok) {
      await ctx.reply(`${isApprove ? "审批" : "拒绝"}失败：${res.error}`)
      return true
    }
    await ctx.reply(
      isApprove
        ? `已批准操作单 ${id}（能力：${res.approval?.capabilityId}）。`
        : `已拒绝操作单 ${id}。`,
    )
    return true
  }

  const evt = ctx.event
  const isGroup = evt.scene === "group" && Boolean(evt.group)
  const groupId = isGroup ? evt.group!.id : undefined
  const userId = evt.user.id
  const userName = evt.user.name
  const callerRole = resolveEffectiveUserRole(ctx)
  const sessionKey = isGroup && groupId ? `group:${groupId}` : `private:${userId}`
  const policy = isGroup && groupId ? rt.getGroupPolicy(groupId) : undefined

  // Normalize #爬楼 [count] [topic] -> recap
  if (/^#爬楼(?=$|[\s\d:：])/i.test(trimmed)) {
    const argsText = trimmed.replace(/^#爬楼[\s:：]*/, "").trim()
    await handleRecapCommand(ctx, rt, isGroup, groupId, argsText)
    return true
  }

  // Normalize /ai.clear -> reset
  if (/^[/#]ai\.clear(?=$|\s)/i.test(trimmed)) {
    await handleResetCommand(ctx, rt, isGroup, groupId, userId, callerRole, sessionKey)
    return true
  }

  const body = trimmed.replace(/^[/#]ai[\s:：]*/i, "").trim()
  if (!body || /^(帮助|help|\?)$/i.test(body)) {
    await ctx.reply(
      [
        "▍Philia AI 自助指令",
        "• /ai状态 — 查看当前人格、模型路由、情绪电量与会话状态",
        "• /ai人格 [列表 | 切换 <名称或ID> | 重置] — 查看或切换会话人格",
        "• /ai画像 [刷新] — 查看当前作用域下的个人画像与活跃记忆",
        "• /ai忘掉 <关键词 | 全部> — 删除本人相关的指定或全部记忆",
        "• /ai好感 — 查看互动熟络度与当前状态",
        "• /ai总结 [条数]（或 #爬楼 [条数]）— 梳理群聊近期话题脉络",
        "• /ai重置 — 清空当前会话上下文并取消待处理队列",
      ].join("\n"),
    )
    return true
  }

  if (/^(状态|status)(?=$|\s)/i.test(body)) {
    const persona = rt.resolveActivePersona({
      scene: isGroup ? "group" : "private",
      groupId,
      userId,
    })
    const chatTarget = rt.gateway.resolvePrimaryTargetForTier("chat")
    const agentTarget = rt.gateway.resolvePrimaryTargetForTier("agent")
    const mood = rt.moodEngine.getState(sessionKey)
    const msgCount = rt.sessions.countActiveMessages(sessionKey)
    const lines = [
      `▍Philia AI 运行状态 (${isGroup ? `群 ${groupId}` : "私聊"})`,
      `• 当前人格：${persona.name} (${persona.id})${persona.tagline ? ` — ${persona.tagline}` : ""}`,
      `• 对话路由：${chatTarget ? `${chatTarget.providerId}/${chatTarget.model}` : "未配置"}`,
      `• 工具路由：${agentTarget ? `${agentTarget.providerId}/${agentTarget.model}` : "跟随默认"}`,
      `• 状态电量：${MOOD_CN[mood.mood] ?? mood.mood} · 社交电量 ${mood.socialBattery.toFixed(0)}%`,
      `• 活跃上下文：${msgCount} 条消息${rt.sessions.getSummary(sessionKey) ? "（含滚动摘要）" : ""}`,
      ...(isGroup
        ? [
            `• 群触发策略：${policy?.triggerMode ?? "mention"} | 风格：${policy?.groupStyle ?? "natural_peer"} | 旁听：${(policy?.ambientEnabled ?? rt.getSectionConfig().groupTrigger.ambientEnabled) ? "开启" : "关闭"}`,
          ]
        : []),
    ]
    await ctx.reply(lines.join("\n"))
    return true
  }

  if (/^(人格|persona)(?=$|[\s:：])/i.test(body)) {
    const sub = body.replace(/^(人格|persona)[\s:：]*/i, "").trim()
    const current = rt.resolveActivePersona({
      scene: isGroup ? "group" : "private",
      groupId,
      userId,
    })
    if (!sub || /^(列表|list)$/i.test(sub)) {
      const list = rt.listPersonas()
      const lines = [
        `▍可用人格列表（当前生效：${current.name} [${current.id}]）`,
        ...list.map(
          p =>
            `${p.id === current.id ? "▸ " : "• "}${p.name} [${p.id}]${p.isBuiltin ? " (官方模板)" : ""}${p.tagline ? `：${p.tagline}` : ""}`,
        ),
        isGroup
          ? "提示：群管理员可发送「/ai人格 切换 <名称或ID>」切换本群人格；普通群友可私聊切换个人专属人格。"
          : "提示：发送「/ai人格 切换 <名称或ID>」切换你的专属对话人格。",
      ]
      await ctx.reply(lines.join("\n"))
      return true
    }

    if (/^(重置|默认|reset)$/i.test(sub)) {
      if (isGroup && groupId) {
        if (roleRank(callerRole) < roleRank("admin")) {
          await ctx.reply("权限不足：重置本群人格需要群管理员或群主权限。")
          return true
        }
        rt.personas.deleteBinding("group", groupId)
        if (policy?.personaId) {
          rt.saveGroupPolicy({ groupId, personaId: "" })
        }
        await ctx.reply("已恢复本群为全局默认人格。")
        return true
      }
      rt.personas.deleteBinding("user", userId)
      await ctx.reply("已恢复你的私聊人格为全局默认设置。")
      return true
    }

    const targetToken = sub.replace(/^(切换|switch|set)[\s:：]*/i, "").trim()
    const matched = rt.personas.findByIdOrName(targetToken)
    if (!matched) {
      await ctx.reply(`未找到名称或 ID 为「${targetToken}」的人格，请发送 /ai人格 查看可用列表。`)
      return true
    }

    if (isGroup && groupId) {
      if (roleRank(callerRole) < roleRank("admin")) {
        await ctx.reply(
          `权限不足：切换群聊人格需要群管理员或群主权限（你可在私聊发送「/ai人格 切换 ${matched.name}」单独绑定个人对话人格）。`,
        )
        return true
      }
      rt.personas.setBinding({
        scopeType: "group",
        scopeId: groupId,
        personaId: matched.id,
        updatedBy: userId,
      })
      rt.saveGroupPolicy({ groupId, personaId: matched.id })
      await ctx.reply(`已将本群人格切换为「${matched.name}」(${matched.tagline || matched.id})。`)
      return true
    }

    rt.personas.setBinding({
      scopeType: "user",
      scopeId: userId,
      personaId: matched.id,
      updatedBy: userId,
    })
    await ctx.reply(`已将你的私聊人格切换为「${matched.name}」(${matched.tagline || matched.id})。`)
    return true
  }

  if (/^(画像|记忆|profile|memory)(?=$|[\s:：])/i.test(body)) {
    const sub = body.replace(/^(画像|记忆|profile|memory)[\s:：]*/i, "").trim()
    // Strict scope isolation: NEVER touch private:* in group chats!
    const targetScope: MemoryScope =
      isGroup && groupId ? `user_in_group:${groupId}:${userId}` : `private:${userId}`

    if (/^(刷新|refresh)$/i.test(sub)) {
      await rt.memoryLifecycle.flushUserBucket(targetScope, userId)
      await rt.memoryLifecycle.refreshUserProfile({
        scope: targetScope,
        userId,
        displayName: userName,
        useLlm: true,
      })
    }

    const profile = rt.profiles.get(targetScope, userId)
    const userMems = rt.memories.listForSubjectUser({
      scope: targetScope,
      userId,
      limit: 8,
    })

    if (isGroup && !policy?.showProfileInGroup) {
      if (!profile && userMems.length === 0) {
        await ctx.reply("本群内暂无关于你的已记录记忆（私聊专属记忆不会在群聊中展示）。")
        return true
      }
      const briefTopics =
        profile?.preferences.slice(0, 2).join("；") || `${userMems.length} 条本群互动偏好`
      await ctx.reply(
        `▍本群印象摘要 (${userName || userId})\n• 已记录本群专属记忆：${userMems.length} 条（${briefTopics}）\n• 为保护群内隐私，详细画像已折叠；可私聊发送 /ai画像 查看完整个人档案，或由群管理在控制台开启群画像展示。`,
      )
      return true
    }

    if (!profile && userMems.length === 0) {
      await ctx.reply("当前作用域下暂无关于你的记忆档案，多聊几句有价值的话题我就会自动记住啦。")
      return true
    }

    const lines = [`▍用户画像与记忆 (${userName || userId})`]
    if (profile?.summaryText) lines.push(`• 画像概述：${profile.summaryText}`)
    if (profile?.preferences.length) lines.push(`• 偏好习惯：${profile.preferences.join("；")}`)
    if (userMems.length) {
      lines.push("• 近期活跃记忆：")
      for (const m of userMems.slice(0, 5)) {
        lines.push(`  - [${m.kind}${m.slotKey ? `:${m.slotKey}` : ""}] ${m.content}`)
      }
    }
    lines.push("提示：发送「/ai忘掉 <关键词|全部>」可随时擦除你的相关记忆。")
    await ctx.reply(lines.join("\n"))
    return true
  }

  if (/^(忘掉|forget)(?=$|[\s:：])/i.test(body)) {
    const kw = body.replace(/^(忘掉|forget)[\s:：]*/i, "").trim()
    if (!kw) {
      await ctx.reply("用法：/ai忘掉 <关键词> 或 /ai忘掉 全部")
      return true
    }
    const targetScope: MemoryScope =
      isGroup && groupId ? `user_in_group:${groupId}:${userId}` : `private:${userId}`
    const canceledQueued = rt.memoryLifecycle.cancelPendingForUserKeyword(targetScope, userId, kw)
    const removed = rt.memories.forgetForUser({
      scopes: [targetScope],
      userId,
      keyword: kw,
    })
    await rt.memoryLifecycle.refreshUserProfile({
      scope: targetScope,
      userId,
      displayName: userName,
      useLlm: false,
    })
    await ctx.reply(
      removed > 0 || canceledQueued > 0
        ? `已为你清除 ${removed} 条匹配「${kw}」的记忆${canceledQueued > 0 ? `（并拦截 ${canceledQueued} 条待提炼队列）` : ""}并同步更新画像。`
        : `未找到与「${kw}」相关的本人记忆条目。`,
    )
    return true
  }

  if (/^(好感|affinity)(?=$|\s)/i.test(body)) {
    const rel = rt.relationships.getOrDefault(sessionKey, userId, userName ?? "")
    const mood = rt.moodEngine.getState(sessionKey)
    await ctx.reply(
      [
        `▍互动关系状态 (${userName || userId})`,
        `• 熟络度：${formatRelationshipBadge(rel)}`,
        `• 当前状态：${MOOD_CN[mood.mood] ?? mood.mood}（社交电量 ${mood.socialBattery.toFixed(0)}%）`,
      ].join("\n"),
    )
    return true
  }

  if (/^(总结|recap)(?=$|[\s:：])/i.test(body)) {
    const argsText = body.replace(/^(总结|recap)[\s:：]*/i, "").trim()
    await handleRecapCommand(ctx, rt, isGroup, groupId, argsText)
    return true
  }

  if (/^(重置|清空|reset|clear)(?=$|\s)/i.test(body)) {
    await handleResetCommand(ctx, rt, isGroup, groupId, userId, callerRole, sessionKey)
    return true
  }

  await ctx.reply("未识别的 AI 指令，请发送 /ai帮助 查看完整命令列表。")
  return true
}

async function handleRecapCommand(
  ctx: CommandReplyContext,
  rt: AiRuntime,
  isGroup: boolean,
  groupId: string | undefined,
  argsText: string,
): Promise<void> {
  if (!isGroup || !groupId) {
    await ctx.reply("爬楼总结功能仅在群聊中可用。")
    return
  }
  const parts = argsText.split(/\s+/).filter(Boolean)
  let count = 80
  let focusTopic: string | undefined
  if (parts.length > 0 && /^\d+$/.test(parts[0])) {
    count = Math.max(10, Math.min(300, Number(parts[0])))
    focusTopic = parts.slice(1).join(" ") || undefined
  } else if (parts.length > 0) {
    focusTopic = parts.join(" ")
  }

  const res = await rt.recapService.generateRecap({
    groupId,
    count,
    focusTopic,
  })
  await ctx.reply(
    `▍本群爬楼摘要（回溯 ${res.messageCount} 条消息 · ${res.participantCount} 人参与）\n${res.digest}`,
  )
}

async function handleResetCommand(
  ctx: CommandReplyContext,
  rt: AiRuntime,
  isGroup: boolean,
  groupId: string | undefined,
  userId: string,
  callerRole: RoleLevel,
  sessionKey: string,
): Promise<void> {
  if (isGroup && groupId) {
    if (roleRank(callerRole) < roleRank("admin")) {
      await ctx.reply("权限不足：重置本群共享会话上下文需要群管理员或群主权限。")
      return
    }
    rt.debouncer.cancelByPrefix(`group:${groupId}:`)
    rt.memoryLifecycle.cancelPending(`group:${groupId}`)
    rt.memoryLifecycle.cancelPending(`user_in_group:${groupId}:`)
    rt.followUpTracker.clearGroup(groupId)
    rt.clearSessionHistory(sessionKey)
    await ctx.reply("已重置本群对话上下文并清空待处理队列。")
    return
  }

  rt.debouncer.cancelByPrefix(`private:${userId}`)
  rt.memoryLifecycle.cancelPending(`private:${userId}`, userId)
  rt.clearSessionHistory(sessionKey)
  await ctx.reply("当前会话上下文已重置。")
}
