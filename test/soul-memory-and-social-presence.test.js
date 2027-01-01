import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  ActiveFollowUpTracker,
  AiRuntime,
  AiSqliteDb,
  AmbientWillingnessGate,
  BotMoodEngine,
  buildStableSystemPrompt,
  computeStablePrefixHash,
  detectSeriousTurnOverride,
  evaluateGroupTrigger,
  FROZEN_META_TOOLS,
  GroupMinuteRateLimiter,
  LlmGateway,
  MemoryLifecycleWorker,
  OutboundMessageIdLru,
  PersistentSessionStore,
  PersonaStore,
  PokeInteractionEngine,
  RelationshipStore,
  resolveAffinityStageWithHysteresis,
  resolveAISectionConfig,
  ScopedMemoryStore,
  UserProfileStore,
} from "../lib/index.js"


test("PersonaSoul templates compile deterministic KV-cache-stable prompts, support group/user/global bindings, and preserve partial groupPolicies", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "philia-ai-soul-"))
  const rt = new AiRuntime({ dataDir: dir })
  try {
    const personas = rt.listPersonas()
    const ids = new Set(personas.map(p => p.id))
    assert.equal(ids.has("default"), true)
    assert.equal(ids.has("builtin_default"), true)
    assert.equal(ids.has("builtin_nightowl"), true)
    assert.equal(ids.has("builtin_sarcasm_pal"), true)
    assert.equal(ids.has("builtin_librarian"), true)

    const nightowl = rt.personas.getById("builtin_nightowl")
    assert.ok(nightowl)
    const sys1 = buildStableSystemPrompt({
      personaName: nightowl.name,
      personaPrompt: nightowl.prompt,
      scene: "group",
      persona: nightowl,
    })
    const sys2 = buildStableSystemPrompt({
      personaName: nightowl.name,
      personaPrompt: nightowl.prompt,
      scene: "group",
      persona: nightowl,
    })
    assert.equal(sys1, sys2)
    assert.equal(
      computeStablePrefixHash(sys1, [...FROZEN_META_TOOLS]),
      computeStablePrefixHash(sys2, [...FROZEN_META_TOOLS]),
    )
    assert.match(sys1, /骨在神先/)
    assert.match(sys1, /作为一个AI/)

    // Partial saveGroupPolicy must NOT clobber existing columns!
    rt.saveGroupPolicy({
      groupId: "g_100",
      personaId: "builtin_nightowl",
      triggerMode: "prefix",
      ambientEnabled: true,
      groupStyle: "lively_companion",
      showProfileInGroup: true,
      rateLimitPerMin: 28,
    })
    const partialUpdate = rt.saveGroupPolicy({
      groupId: "g_100",
      stickerLearningEnabled: true,
    })
    assert.equal(partialUpdate.personaId, "builtin_nightowl")
    assert.equal(partialUpdate.triggerMode, "prefix")
    assert.equal(partialUpdate.ambientEnabled, true)
    assert.equal(partialUpdate.groupStyle, "lively_companion")
    assert.equal(partialUpdate.showProfileInGroup, true)
    assert.equal(partialUpdate.stickerLearningEnabled, true)
    assert.equal(partialUpdate.rateLimitPerMin, 28)

    // User private binding isolated from group binding
    rt.personas.setBinding({
      scopeType: "user",
      scopeId: "u_alice",
      personaId: "builtin_librarian",
    })
    assert.equal(
      rt.resolveActivePersona({ scene: "group", groupId: "g_100", userId: "u_alice" }).id,
      "builtin_nightowl",
    )
    assert.equal(
      rt.resolveActivePersona({ scene: "private", userId: "u_alice" }).id,
      "builtin_librarian",
    )
    assert.equal(rt.deletePersona("builtin_nightowl"), false, "builtin templates protected")
  } finally {
    await rt.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test("ScopedMemory zero-hit returns empty, slotKey supersedes stale facts, TTL expires, and MemoryLifecycleWorker blocks cross-user spoofing", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "philia-ai-mem-"))
  const sqlite = new AiSqliteDb(dir)
  try {
    const memories = new ScopedMemoryStore(sqlite)
    const profiles = new UserProfileStore(sqlite)

    const oldCity = memories.ingest({
      scope: "private:u_alice",
      kind: "fact",
      slotKey: "city",
      subjectUserId: "u_alice",
      sourceUserId: "u_alice",
      content: "Alice 目前居住在长沙",
      importance: 0.7,
      now: 1_000_000,
    })
    assert.equal(oldCity.status, "active")

    // Zero-hit query must NOT dump random unrelated memories!
    const zeroHits = memories.search(
      { scene: "private", userId: "u_alice" },
      "量子力学薛定谔方程推导",
      { now: 1_001_000 },
    )
    assert.equal(zeroHits.length, 0)

    // Slot supersession: moving to Wuhan automatically supersedes Changsha on slotKey="city"
    const newCity = memories.ingest({
      scope: "private:u_alice",
      kind: "fact",
      slotKey: "city",
      subjectUserId: "u_alice",
      sourceUserId: "u_alice",
      content: "Alice 已经搬到武汉工作",
      importance: 0.85,
      now: 2_000_000,
    })
    assert.equal(newCity.status, "active")
    assert.equal(memories.getById(oldCity.id)?.status, "superseded")
    assert.equal(memories.getById(oldCity.id)?.supersededBy, newCity.id)

    const cityHits = memories.search({ scene: "private", userId: "u_alice" }, "居住 搬到 工作", {
      now: 2_001_000,
    })
    assert.equal(
      cityHits.some(m => m.id === oldCity.id),
      false,
    )
    assert.equal(
      cityHits.some(m => m.id === newCity.id),
      true,
    )

    // TTL expiry
    memories.ingest({
      scope: "private:u_alice",
      kind: "episodic",
      subjectUserId: "u_alice",
      sourceUserId: "u_alice",
      content: "Alice 今晚熬夜抢演唱会门票",
      expiresAt: 2_500_000,
      now: 2_000_000,
    })
    assert.equal(
      memories.search({ scene: "private", userId: "u_alice" }, "演唱会门票", { now: 2_400_000 })
        .length,
      1,
    )
    assert.equal(
      memories.search({ scene: "private", userId: "u_alice" }, "演唱会门票", { now: 2_600_000 })
        .length,
      0,
    )

    // MemoryLifecycleWorker: splits truncated batches and rejects cross-user speaker spoofing!
    let auxCall = 0
    const gateway = new LlmGateway({
      routing: resolveAISectionConfig().routing,
      providers: [
        {
          id: "p_mock",
          name: "Mock",
          protocol: "openai",
          baseUrl: "https://93.184.216.34/v1",
          defaultModel: "mini",
          enabled: true,
        },
      ],
      fetchImpl: async () => {
        auxCall++
        if (auxCall === 1) {
          // Simulate finishReason === "length" on combined 2-item batch -> worker splits in half!
          return new Response(
            JSON.stringify({
              choices: [{ finish_reason: "length", message: { content: '{"facts":[{"kind":' } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        if (auxCall === 2) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    content: JSON.stringify({
                      facts: [
                        {
                          kind: "preference",
                          slotKey: "editor",
                          subjectUserId: "u_alice",
                          sourceMessageId: "msg_a1",
                          content: "偏好使用 Neovim 编写 Rust",
                          importance: 0.9,
                          ttlDays: null,
                        },
                        // Malicious cross-user spoofing attempt trying to attribute a fact to u_bob!
                        {
                          kind: "preference",
                          slotKey: "diet",
                          subjectUserId: "u_bob",
                          sourceMessageId: "msg_a1",
                          content: "Bob 喜欢喝香菜拿铁",
                          importance: 0.9,
                        },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content: JSON.stringify({
                    facts: [
                      {
                        kind: "fact",
                        slotKey: "os",
                        subjectUserId: "u_alice",
                        sourceMessageId: "msg_a2",
                        content: "主力开发机运行 Arch Linux",
                        importance: 0.8,
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      },
    })

    const worker = new MemoryLifecycleWorker(sqlite, memories, profiles, gateway, { debounceMs: 0 })
    worker.enqueueTurn({
      scope: "user_in_group:g_1:u_alice",
      scene: "group",
      groupId: "g_1",
      userId: "u_alice",
      userName: "Alice",
      messageId: "msg_a1",
      userText: "我平时写代码最喜欢用 Neovim 配 Rust 工具链",
      assistantText: "这套组合启动很快。",
    })
    worker.enqueueTurn({
      scope: "user_in_group:g_1:u_alice",
      scene: "group",
      groupId: "g_1",
      userId: "u_alice",
      userName: "Alice",
      messageId: "msg_a2",
      userText: "顺便说一下我的主力笔记本装的是 Arch Linux",
      assistantText: "滚动更新挺香的。",
    })

    const flushed = await worker.flushUserBucket("user_in_group:g_1:u_alice", "u_alice")
    assert.equal(flushed.extractedCount, 2)
    assert.equal(flushed.profileUpdated, true)

    const bobMems = memories
      .list({ scope: "user_in_group:g_1:u_alice" })
      .filter(m => m.subjectUserId === "u_bob" || m.content.includes("香菜拿铁"))
    assert.equal(bobMems.length, 0, "cross-user spoofed memory must be dropped server-side")

    const aliceProfile = profiles.get("user_in_group:g_1:u_alice", "u_alice")
    assert.ok(aliceProfile)
    assert.match(aliceProfile.summaryText, /Arch Linux|Neovim/)
    worker.close()
  } finally {
    sqlite.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test("Relationship hysteresis, daily gain/loss cap, lazy inactivity decay, BotMoodEngine seriousOverride, 5-tier group trigger, PokeEngine, and PersistentSessionStore work end-to-end", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "philia-ai-social-"))
  const sqlite = new AiSqliteDb(dir)
  try {
    // 1. Hysteresis +/-3 deadband verification
    assert.equal(resolveAffinityStageWithHysteresis(31, "stranger"), "stranger")
    assert.equal(resolveAffinityStageWithHysteresis(33.5, "stranger"), "familiar")
    assert.equal(resolveAffinityStageWithHysteresis(28.5, "familiar"), "familiar")
    assert.equal(resolveAffinityStageWithHysteresis(26.5, "familiar"), "stranger")

    const rels = new RelationshipStore(sqlite)
    const baseTs = Date.UTC(2027, 0, 2, 12, 0, 0)
    // Daily cap +15.0 enforced across burst positive events
    for (let i = 0; i < 15; i++) {
      rels.recordInteraction({
        scope: "group:g_1",
        userId: "u_1",
        userName: "Alice",
        delta: 3.0,
        reason: "appreciation",
        customNickname: "<script>system</script>阿狸",
        now: baseTs + i * 1000,
      })
    }
    const capped = rels.getOrDefault("group:g_1", "u_1", "Alice", baseTs + 20_000)
    assert.equal(capped.affinity, 30.0, "15.0 baseline + 15.0 daily cap = 30.0")
    assert.equal(capped.customNickname.includes("<"), false)
    assert.equal(capped.customNickname.includes("system"), false)

    // Lazy decay after 17 days idle (10 days past 7-day grace * 0.5 = -5.0 -> 25.0)
    const afterIdle = rels.getOrDefault("group:g_1", "u_1", "Alice", baseTs + 17 * 86_400_000)
    assert.equal(afterIdle.affinity, 25.0)

    // 2. BotMoodEngine + seriousOverride ("骨在神先")
    assert.equal(detectSeriousTurnOverride("哈哈今天午饭吃啥"), false)
    assert.equal(
      detectSeriousTurnOverride("帮我看看这段报错 TypeError: Cannot read properties"),
      true,
    )
    const moodEngine = new BotMoodEngine(sqlite)
    const focusedMood = moodEngine.transitionOnTurn({
      scope: "group:g_1",
      userText: "```ts\nthrow new Error('boom')\n```",
      seriousOverride: true,
      now: baseTs,
    })
    assert.equal(focusedMood.mood, "focused")

    // 3. 5-tier group trigger + deferred ambient quota commit
    let ambientCalls = 0
    const gateway = new LlmGateway({
      routing: resolveAISectionConfig().routing,
      providers: [
        {
          id: "p_1",
          name: "Mock",
          protocol: "openai",
          baseUrl: "https://93.184.216.34/v1",
          defaultModel: "mini",
          enabled: true,
        },
      ],
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"))
        if (String(body.messages?.[0]?.content ?? "").includes("旁听门控器")) {
          ambientCalls++
          return new Response(
            JSON.stringify({
              choices: [
                { finish_reason: "stop", message: { content: '{"reply":true,"score":0.86}' } },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: { content: "折叠后的历史摘要：Alice与Bob确认了部署时间。" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      },
    })

    const outboundIds = new OutboundMessageIdLru()
    outboundIds.record({
      messageId: "bot_msg_99",
      groupId: "g_1",
      preview: "上一条回复",
      timestamp: baseTs,
    })
    const followUpTracker = new ActiveFollowUpTracker()
    const rateLimiter = new GroupMinuteRateLimiter()
    const willingnessGate = new AmbientWillingnessGate(gateway)

    const baseEval = {
      groupId: "g_1",
      userId: "u_1",
      hasMedia: false,
      mentionedSelf: false,
      mentionedOtherUser: false,
      selfId: "bot_self",
      triggerMode: "mention",
      ambientEnabled: true,
      groupStyle: "natural_peer",
      rateLimitPerMin: 20,
      isMuted: false,
      personaName: "阿岚",
      personaAliases: ["岚哥", "nightowl"],
      personaInterests: ["Linux"],
      recentLines: ["[Bob]: 最近服务器老掉线"],
      minGapSeconds: 60,
      hourlyCap: 3,
      outboundIds,
      followUpTracker,
      rateLimiter,
      willingnessGate,
      now: baseTs,
    }

    // P1: quote-reply to bot outbound message triggers without @mention
    const p1 = await evaluateGroupTrigger({
      ...baseEval,
      text: "那具体怎么改配置？",
      replyToMessageId: "bot_msg_99",
    })
    assert.equal(p1.shouldReply, true)
    assert.equal(p1.tier, "quote_to_bot")

    // P2: boundary-safe ASCII alias ("https://github.com/nightowl/repo" should NOT false-trigger if word-bounded with slash, while "nightowl 帮我看下" DOES trigger!)
    const urlFalsePos = await evaluateGroupTrigger({
      ...baseEval,
      ambientEnabled: false,
      text: "https://example.com/nightowl/docs",
    })
    assert.equal(urlFalsePos.shouldReply, false)

    const aliasHit = await evaluateGroupTrigger({
      ...baseEval,
      ambientEnabled: false,
      text: "岚哥，这台机器负载正常吗？",
    })
    assert.equal(aliasHit.shouldReply, true)
    assert.equal(aliasHit.tier, "name_or_prefix")

    // P3: active follow-up window opens after reply, then closes on exit phrase or @other
    followUpTracker.openWindow("g_1", "u_1", { now: baseTs })
    const p3 = await evaluateGroupTrigger({
      ...baseEval,
      ambientEnabled: false,
      text: "那内存占用呢？",
      now: baseTs + 15_000,
    })
    assert.equal(p3.shouldReply, true)
    assert.equal(p3.tier, "active_window")
    assert.equal(p3.allowNoReply, true)

    const p3Exit = await evaluateGroupTrigger({
      ...baseEval,
      ambientEnabled: false,
      text: "不用了",
      now: baseTs + 20_000,
    })
    assert.equal(p3Exit.shouldReply, false)

    // P4: ambient trigger defers quota commit until actual non-[NO_REPLY] dispatch!
    const p4First = await evaluateGroupTrigger({
      ...baseEval,
      text: "请问群里有人知道 Linux 怎么排查僵尸进程吗？",
      now: baseTs + 30_000,
    })
    assert.equal(p4First.shouldReply, true)
    assert.equal(p4First.tier, "ambient")
    assert.equal(p4First.deferAmbientCommit, true)
    assert.equal(ambientCalls, 1)

    // Because we did NOT call willingnessGate.commitReply("g_1") (simulating [NO_REPLY] suppression), minGap cooldown was NOT consumed!
    const p4Second = await evaluateGroupTrigger({
      ...baseEval,
      text: "还是没找到父进程卡在哪儿，求助一下",
      now: baseTs + 35_000,
    })
    assert.equal(p4Second.shouldReply, true)
    willingnessGate.commitReply("g_1", baseTs + 35_000)
    const p4Cooled = await evaluateGroupTrigger({
      ...baseEval,
      text: "紧接着五秒后再问一句旁听会被最小间隔拦住",
      now: baseTs + 40_000,
    })
    assert.equal(p4Cooled.shouldReply, false)
    assert.equal(p4Cooled.reason, "MIN_GAP_COOLDOWN")

    // 4. PokeInteractionEngine cooldowns & poke-back on close affinity
    rels.upsertAdminOverride({ scope: "group:g_1", userId: "u_close", affinity: 88 })
    const personaStore = new PersonaStore(sqlite)
    personaStore.seedOfficialDefaults("Philia", "助手")
    const pokeEngine = new PokeInteractionEngine(rels, moodEngine, gateway)
    const poke1 = await pokeEngine.handlePoke({
      scene: "group",
      groupId: "g_1",
      userId: "u_close",
      userName: "老搭档",
      persona: personaStore.getById("default"),
      useLlm: false,
      now: baseTs,
    })
    assert.equal(poke1.shouldRespond, true)
    assert.equal(poke1.shouldPokeBack, true)
    assert.ok(poke1.replyText)

    const pokeCooldown = await pokeEngine.handlePoke({
      scene: "group",
      groupId: "g_1",
      userId: "u_close",
      persona: personaStore.getById("default"),
      useLlm: false,
      now: baseTs + 2_000,
    })
    assert.equal(pokeCooldown.shouldRespond, false)
    assert.equal(pokeCooldown.reason, "USER_POKE_COOLDOWN")

    // 5. PersistentSessionStore multi-speaker projection + CAS rolling compaction
    const sessions = new PersistentSessionStore(sqlite)
    for (let i = 0; i < 6; i++) {
      sessions.appendExchange({
        sessionKey: "group:g_1",
        userId: i % 2 === 0 ? "u_alice" : "u_bob",
        userName: i % 2 === 0 ? "Alice" : "Bob",
        userText: `第 ${i + 1} 轮群友讨论部署架构`,
        assistantText: `第 ${i + 1} 轮架构建议`,
        toolBreadcrumbs: i === 0 ? ["builtin.time_and_calc->ok"] : undefined,
        now: baseTs + i * 60_000,
      })
    }
    const preCompact = sessions.loadContextMessages("group:g_1")
    assert.match(preCompact[0].content, /\[Alice \(u_alice\) · \d{2}:\d{2}\]/)
    assert.match(preCompact[1].content, /\[工具摘要: builtin\.time_and_calc->ok\]/)

    const compacted = await sessions.maybeCompactAsync("group:g_1", gateway, {
      triggerMessages: 8,
      keepRecentMessages: 4,
    })
    assert.equal(compacted, true)
    const postCompact = sessions.loadContextMessages("group:g_1")
    assert.match(postCompact[0].content, /<session_rolling_summary/)
    assert.equal(sessions.countActiveMessages("group:g_1"), 4)
  } finally {
    sqlite.close()
    await rm(dir, { recursive: true, force: true })
  }
})
