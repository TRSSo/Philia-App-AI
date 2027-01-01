import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import * as Socket from "philia/connect/socket"
import { makeLogger } from "philia/logger"
import { App, createPlugin } from "philia/plugin"
import TTYImpl from "philia/protocol/tty/impl.js"
import AIProject, {
  AiSqliteDb,
  callAnthropicAdapter,
  callGeminiAdapter,
  callOpenAiChatAdapter,
  callOpenAiResponsesAdapter,
  dispatchPlannedDelivery,
  evaluateSafeMathExpression,
  executeTimeAndCalc,
  extractReadableMarkdown,
  fetchTextWithCap,
  LlmGateway,
  planOutboundDelivery,
  ReminderScheduler,
  runBuiltinWebSearch,
  SECRET_MASK,
} from "../lib/index.js"

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const TINY_PNG_BUF = Buffer.from(TINY_PNG_B64, "base64")

test("Zero-eval math & time/radix builtin handles expressions, timezone formatting, and rejects abusive depth/division", () => {
  assert.equal(evaluateSafeMathExpression("sqrt(144) + 2^8"), 268)
  assert.equal(evaluateSafeMathExpression("round(sin(pi / 2) * 100)"), 100)
  assert.equal(evaluateSafeMathExpression("max(3, 19, min(42, 27))"), 27)
  assert.throws(() => evaluateSafeMathExpression("10 / 0"), /CALC_DIV_ZERO/)
  assert.throws(() => evaluateSafeMathExpression("2 ^ 5000"), /CALC_EXPONENT_OVERFLOW/)
  assert.throws(
    () => evaluateSafeMathExpression("(".repeat(40) + "1" + ")".repeat(40)),
    /CALC_MAX_DEPTH/,
  )

  const nowRes = executeTimeAndCalc({ operation: "now", timezone: "Asia/Shanghai" })
  assert.equal(nowRes.ok, true)
  assert.equal(nowRes.timeZone, "Asia/Shanghai")

  const radixRes = executeTimeAndCalc({
    operation: "radix",
    value: "ff00",
    from_base: 16,
    to_base: 2,
  })
  assert.equal(radixRes.ok, true)
  assert.equal(radixRes.result, "1111111100000000")
})

test("Streaming web_fetch enforces 512KiB cap & redirect SSRF check, and zero-key web_search falls back cleanly", async () => {
  const webServer = http.createServer((req, res) => {
    if (req.url === "/huge") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.write(
        '<!doctype html><html><head><title>超大文档测试</title><script>alert("xss")</script></head><body><h1>核心章节</h1><pre><code>const x = 42;</code></pre><p><a href="/docs/intro">入门指南</a></p>',
      )
      const chunk = "<p>" + "测试段落内容".repeat(400) + "</p>\n"
      for (let i = 0; i < 60; i++) {
        res.write(chunk)
      }
      res.end("</body></html>")
      return
    }
    if (req.url === "/ssrf-redirect") {
      res.writeHead(302, { location: "http://127.0.0.1:9/internal-secret" })
      res.end()
      return
    }
    if (req.url?.startsWith("/ddg-challenge")) {
      res.writeHead(202, { "content-type": "text/html" })
      res.end("<html><body>CAPTCHA challenge</body></html>")
      return
    }
  })
  await new Promise(resolve => webServer.listen(0, "127.0.0.1", resolve))
  const port = webServer.address().port

  try {
    const fetched = await fetchTextWithCap(`http://127.0.0.1:${port}/huge`, {
      maxBytes: 32_768,
      allowLocalhost: true,
    })
    assert.equal(fetched.truncated, true)
    assert.equal(fetched.byteLength, 32_768)

    const extracted = extractReadableMarkdown(fetched.text, fetched.finalUrl)
    assert.equal(extracted.title, "超大文档测试")
    assert.equal(extracted.markdown.includes("alert("), false)
    assert.match(extracted.markdown, /# 核心章节/)
    assert.match(extracted.markdown, /const x = 42;/)
    assert.match(
      extracted.markdown,
      new RegExp(`\\[入门指南\\]\\(http://127\\.0\\.0\\.1:${port}/docs/intro\\)`),
    )

    await assert.rejects(
      () =>
        fetchTextWithCap(`http://127.0.0.1:${port}/ssrf-redirect`, {
          allowLocalhost: false,
        }),
      /SSRF_BLOCKED/,
    )

    const mockSearchFetch = async url => {
      const u = String(url)
      if (u.includes("duckduckgo.com")) {
        return new Response("challenge", { status: 202 })
      }
      if (u.includes("zh.wikipedia.org/w/api.php")) {
        return new Response(
          JSON.stringify([
            "纳西妲",
            ["纳西妲", "须弥"],
            ["草神角色词条", "提瓦特七国之一"],
            [
              "https://zh.wikipedia.org/wiki/%E7%BA%B3%E8%A5%BF%E5%A6%B2?utm_source=test",
              "https://zh.wikipedia.org/wiki/%E9%A1%BB%E5%BC%A5",
            ],
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      throw new Error(`unexpected url: ${u}`)
    }

    const searchOut = await runBuiltinWebSearch(
      "纳西妲",
      { provider: "auto", maxResults: 5 },
      { fetchImpl: mockSearchFetch },
    )
    assert.equal(searchOut.provider, "mediawiki")
    assert.equal(searchOut.fallbackUsed, true)
    assert.equal(searchOut.results.length, 2)
    assert.equal(searchOut.results[0].url.includes("utm_source"), false)
  } finally {
    await new Promise(resolve => webServer.close(resolve))
  }
})

test("ReminderScheduler prevents >24.8-day 32-bit timer overflow misfire, enforces quotas, and sanitizes due dispatch", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "philia-ai-rmd-"))
  const sqlite = new AiSqliteDb(dir)
  const dispatched = []
  const scheduler = new ReminderScheduler(sqlite, {
    maxActivePerUser: 2,
    dispatcher: async (rec, delayed) => {
      dispatched.push({ rec, delayed })
    },
  })

  try {
    const now = Date.now()
    // 40 days > 2_147_483_647 ms (Node setTimeout 32-bit signed int limit)
    const farReminder = scheduler.create({
      scene: "group",
      targetId: "g_100",
      creatorId: "u_1",
      message: "四十天后的版本前瞻提醒 @everyone",
      fireAt: now + 40 * 86_400_000,
      now,
    })
    await sleep(40)
    assert.equal(
      dispatched.length,
      0,
      "40-day reminder must NOT misfire immediately from 32-bit overflow",
    )
    assert.equal(scheduler.getById(farReminder.id)?.status, "pending")

    const dueReminder = scheduler.create({
      scene: "group",
      targetId: "g_100",
      creatorId: "u_1",
      message: "清体力 @全体成员 记得浓缩树脂",
      fireAt: now + 6_000,
      now,
    })

    assert.throws(
      () =>
        scheduler.create({
          scene: "group",
          targetId: "g_100",
          creatorId: "u_1",
          message: "超出配额的第三条提醒",
          fireAt: now + 10_000,
          now,
        }),
      /REMINDER_USER_QUOTA_EXCEEDED/,
    )

    const firedCount = await scheduler.tick(now + 7_000)
    assert.equal(firedCount, 1)
    assert.equal(dispatched.length, 1)
    assert.equal(dispatched[0].rec.id, dueReminder.id)
    assert.equal(dispatched[0].rec.message.includes("@全体成员"), false)
  } finally {
    scheduler.close()
    sqlite.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test("All 4 LLM adapters serialize multimodal tool-result images per wire spec and LlmGateway auto-retries text-only 400 without cooldown", async () => {
  const sampleMessages = [
    { role: "user", content: "看看我的面板" },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "call_panel",
          name: "invoke_capability",
          rawArguments: '{"capability_id":"delegate:dlg_yunzai_panel"}',
          arguments: { capability_id: "delegate:dlg_yunzai_panel" },
        },
      ],
    },
    {
      role: "tool",
      toolCallId: "call_panel",
      toolName: "invoke_capability",
      content: '{"ok":true,"capturedImageCount":1}',
      media: [{ mimeType: "image/png", base64Data: TINY_PNG_B64 }],
    },
  ]

  let capturedOaiBody
  await callOpenAiChatAdapter({
    provider: {
      id: "p_oai",
      name: "OAI",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:18080/v1",
      defaultModel: "gpt-4.1",
      enabled: true,
      allowLocalhost: true,
    },
    model: "gpt-4.1",
    allowLocalhost: true,
    request: { tier: "agent", systemPrompt: "sys", messages: sampleMessages },
    fetchImpl: async (_url, init) => {
      capturedOaiBody = JSON.parse(String(init.body))
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
        { status: 200 },
      )
    },
  })
  const oaiToolMsg = capturedOaiBody.messages.find(m => m.role === "tool")
  assert.equal(typeof oaiToolMsg.content, "string", "OpenAI tool content stays strictly string")
  const oaiTrailingUser = capturedOaiBody.messages[capturedOaiBody.messages.length - 1]
  assert.equal(oaiTrailingUser.role, "user")
  assert.equal(oaiTrailingUser.content[1].type, "image_url")

  let capturedRespBody
  await callOpenAiResponsesAdapter({
    provider: {
      id: "p_resp",
      name: "Resp",
      protocol: "openai-responses",
      baseUrl: "http://127.0.0.1:18080/v1",
      defaultModel: "gpt-4.1",
      enabled: true,
      allowLocalhost: true,
    },
    model: "gpt-4.1",
    allowLocalhost: true,
    request: { tier: "agent", systemPrompt: "sys", messages: sampleMessages },
    fetchImpl: async (_url, init) => {
      capturedRespBody = JSON.parse(String(init.body))
      return new Response(
        JSON.stringify({
          output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
        }),
        { status: 200 },
      )
    },
  })
  const respLast = capturedRespBody.input[capturedRespBody.input.length - 1]
  assert.equal(respLast.role, "user")
  assert.equal(respLast.content[1].type, "input_image")

  let capturedAnthBody
  await callAnthropicAdapter({
    provider: {
      id: "p_anth",
      name: "Anth",
      protocol: "anthropic",
      baseUrl: "http://127.0.0.1:18080",
      defaultModel: "claude-sonnet-4-5",
      enabled: true,
      allowLocalhost: true,
    },
    model: "claude-sonnet-4-5",
    allowLocalhost: true,
    request: { tier: "agent", systemPrompt: "sys", messages: sampleMessages },
    fetchImpl: async (_url, init) => {
      capturedAnthBody = JSON.parse(String(init.body))
      return new Response(
        JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] }),
        { status: 200 },
      )
    },
  })
  const anthToolBlock = capturedAnthBody.messages[capturedAnthBody.messages.length - 1].content[0]
  assert.equal(anthToolBlock.type, "tool_result")
  assert.equal(Array.isArray(anthToolBlock.content), true)
  assert.equal(anthToolBlock.content[1].type, "image")

  let capturedGemBody
  await callGeminiAdapter({
    provider: {
      id: "p_gem",
      name: "Gem",
      protocol: "gemini",
      baseUrl: "http://127.0.0.1:18080",
      defaultModel: "gemini-2.5-flash",
      enabled: true,
      allowLocalhost: true,
    },
    model: "gemini-2.5-flash",
    allowLocalhost: true,
    request: { tier: "agent", systemPrompt: "sys", messages: sampleMessages },
    fetchImpl: async (_url, init) => {
      capturedGemBody = JSON.parse(String(init.body))
      return new Response(
        JSON.stringify({
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }],
        }),
        { status: 200 },
      )
    },
  })
  const gemLastTurn = capturedGemBody.contents[capturedGemBody.contents.length - 1]
  assert.equal(gemLastTurn.role, "user")
  assert.equal("functionResponse" in gemLastTurn.parts[0], true)
  assert.equal("inlineData" in gemLastTurn.parts[1], true)

  // Verify LlmGateway 400 fallback for text-only models without cooldown penalty
  let callAttempts = 0
  const gw = new LlmGateway({
    allowLocalhostGlobal: true,
    routing: {
      defaultProviderId: "text_only_prv",
      defaultModel: "deepseek-chat",
      tiers: {},
      fallbackChain: [],
      cooldownMs: 60_000,
      maxInteractiveConcurrency: 4,
      maxBackgroundConcurrency: 2,
    },
    providers: [
      {
        id: "text_only_prv",
        name: "TextOnly",
        protocol: "openai",
        baseUrl: "http://127.0.0.1:18080/v1",
        defaultModel: "deepseek-chat",
        enabled: true,
        allowLocalhost: true,
      },
    ],
    fetchImpl: async (_url, init) => {
      callAttempts++
      const parsed = JSON.parse(String(init.body))
      const hasImagePart = parsed.messages.some(
        m => Array.isArray(m.content) && m.content.some(p => p.type === "image_url"),
      )
      if (hasImagePart) {
        return new Response(JSON.stringify({ error: "model does not support image_url" }), {
          status: 400,
        })
      }
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: "已降级纯文本解读" } }],
        }),
        { status: 200 },
      )
    },
  })

  const fallbackRes = await gw.complete({
    tier: "agent",
    systemPrompt: "sys",
    messages: sampleMessages,
  })
  assert.equal(callAttempts, 2)
  assert.equal(fallbackRes.text, "已降级纯文本解读")
  assert.equal(
    gw.getCooldown("text_only_prv"),
    undefined,
    "provider is NOT penalized with cooldown",
  )
})

test("E2E TTYImpl multimodal sandbox.capture blocks LFI path, injects raster panel into vision loop, forwards original PNG, synthesizes TTS/image-gen & presets over Manager Socket v1", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "philia-ai-mm-e2e-"))
  const ttySock = path.join(dir, "tty.sock")
  const mgrSock = path.join(dir, "ai-mgr.sock")

  let llmStep = 0
  let visionSawImage = false
  let imageGenSawNoResponseFormat = false
  let ttsCalled = false

  const mockAiServer = http.createServer((req, res) => {
    const chunks = []
    req.on("data", c => chunks.push(c))
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8") || "{}"
      if (req.url?.endsWith("/images/generations")) {
        const body = JSON.parse(bodyStr)
        imageGenSawNoResponseFormat = !("response_format" in body)
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            data: [{ b64_json: TINY_PNG_B64, revised_prompt: "星穹列车穿过星云" }],
          }),
        )
        return
      }
      if (req.url?.endsWith("/audio/speech")) {
        ttsCalled = true
        res.writeHead(200, { "content-type": "audio/mpeg" })
        res.end(Buffer.from("ID3-MOCK-MP3-VOICE-STREAM"))
        return
      }

      const body = JSON.parse(bodyStr)
      llmStep++
      res.writeHead(200, { "content-type": "application/json" })

      if (llmStep === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "call_mm_1",
                      type: "function",
                      function: {
                        name: "invoke_capability",
                        arguments: JSON.stringify({
                          capability_id: "delegate:dlg_yunzai_panel",
                          args: { command: "#面板 纳西妲" },
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        )
        return
      }

      if (llmStep === 2) {
        visionSawImage = (body.messages ?? []).some(
          m =>
            m.role === "user" &&
            Array.isArray(m.content) &&
            m.content.some(
              p => p.type === "image_url" && String(p.image_url?.url ?? "").includes(TINY_PNG_B64),
            ),
        )
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: [
                    "已读取纳西妲面板原图，词条评估如下：",
                    "",
                    "| 属性 | 当前数值 | 毕业建议 |",
                    "| --- | --- | --- |",
                    "| 元素精通 | 985 | 达标 |",
                    "| 暴击/暴伤 | 58% / 142% | 可提升暴伤头 |",
                  ].join("\n"),
                },
              },
            ],
          }),
        )
        return
      }

      if (llmStep === 3) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "call_img_1",
                      type: "function",
                      function: {
                        name: "invoke_capability",
                        arguments: JSON.stringify({
                          capability_id: "builtin.generate_image",
                          args: { prompt: "星穹列车穿过星云" },
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        )
        return
      }

      if (llmStep === 4) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "已为你生成星穹列车插画。",
                },
              },
            ],
          }),
        )
        return
      }

      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: "早安，今天深渊刷新记得打满星哦！",
              },
            },
          ],
        }),
      )
    })
  })
  await new Promise(resolve => mockAiServer.listen(0, "127.0.0.1", resolve))
  const aiPort = mockAiServer.address().port

  const impl = new TTYImpl(makeLogger("MME2ETTY", "error"), {
    name: "Philia",
    type: "Socket",
    role: "Server",
    path: `unix://${ttySock}`,
  })
  impl.path = dir

  const yunzaiMockPlugin = new createPlugin("yunzai-panel", "模拟面板渲染").command(
    /^#面板\s+(\S+)$/,
    async (ctx, match) => {
      await ctx.reply([{ type: "text", data: "正在渲染角色面板..." }])
      await sleep(25)
      await ctx.reply([
        {
          type: "image",
          name: `${match[1]}-panel.png`,
          summary: `${match[1]}角色面板`,
          data: "binary",
          binary: TINY_PNG_BUF,
        },
        // Malicious/legacy LFI path segment that MUST be blocked by Philia-App-AI
        {
          type: "image",
          name: "passwd",
          data: "path",
          path: "/etc/passwd",
        },
      ])
    },
  )
  const yunzaiApp = new App.Project(
    {
      id: "01J00000000000000000000201",
      name: "Philia-App-Yunzai",
      logger: { level: "error" },
      command: { prefix: "", split: " " },
      philia: {
        name: "Philia-App-Yunzai",
        type: "Socket",
        role: "Client",
        path: [`unix://${ttySock}`],
      },
      dataDir: path.join(dir, "yunzai-data"),
    },
    [],
  )
  yunzaiApp.plugin.loaded = true
  yunzaiApp.plugin.registry.set("yunzai-panel", {
    id: "yunzai-panel",
    key: "<mem>::yunzai-panel",
    plugin: { ...yunzaiMockPlugin.plugin, logger: makeLogger("yunzai-panel", "error") },
    enabled: true,
    policy: { enabled: true },
  })
  yunzaiApp.plugin.rebuildDispatchTables()

  const aiProject = new AIProject({
    id: "01J00000000000000000000202",
    name: "Philia-App-AI",
    logger: { level: "error" },
    command: { prefix: "/", split: " " },
    philia: {
      name: "Philia-App-AI",
      type: "Socket",
      role: "Client",
      path: [`unix://${ttySock}`],
    },
    manager: {
      logger: { level: "error", max_lines: 100 },
      philia: {
        name: "Philia",
        type: "Socket",
        role: "Server",
        path: `unix://${mgrSock}`,
      },
    },
    dataDir: path.join(dir, "ai-data"),
    ai: {
      defaultPersonaName: "星枢",
      systemPrompt: "你是星枢多模态助手。",
      groupTrigger: {
        defaultMode: "mention",
        debounceIdleMs: 0,
        debounceMaxWaitMs: 0,
        ambientMinGapSeconds: 60,
        ambientHourlyCap: 6,
        botLoopMaxExchangesPerMin: 3,
        artifactOffloadThresholdChars: 1600,
        allowLocalhostEndpoints: true,
      },
    },
  })

  const mgrClient = new Socket.Client(makeLogger("MME2EMgr", "error"), {}, { reconnect: false })

  try {
    await impl.start()
    await yunzaiApp.philia.start()
    await aiProject.manager.start()
    await sleep(50)

    await mgrClient.connect(`unix://${mgrSock}`, 0)

    await mgrClient.request("ai.upsertProvider", {
      id: "local_mm",
      name: "LocalMultimodal",
      protocol: "openai",
      baseUrl: `http://127.0.0.1:${aiPort}/v1`,
      apiKey: "sk-mm-secret",
      defaultModel: "gpt-4.1",
      allowLocalhost: true,
    })
    await mgrClient.request("ai.saveRouting", {
      routing: {
        defaultProviderId: "local_mm",
        defaultModel: "gpt-4.1",
      },
    })

    // Configure builtin search key masking + imageRoute + ttsRoute over Manager Socket v1
    const savedBuiltins = await mgrClient.request("ai.saveBuiltinConfig", {
      tools: { generateImage: true },
      webSearch: { provider: "tavily", apiKey: "tvly-secret-key-999", maxResults: 5 },
      imageRoute: {
        providerId: "local_mm",
        model: "gpt-image-1",
        size: "1024x1024",
        sendResponseFormat: false,
      },
      ttsRoute: {
        providerId: "local_mm",
        model: "kokoro-v1",
        voice: "zf_xiaoxiao",
        responseFormat: "mp3",
      },
    })
    assert.equal(savedBuiltins.config.webSearch.hasApiKey, true)
    assert.equal("apiKey" in savedBuiltins.config.webSearch, false)

    // Updating with SECRET_MASK preserves stored search API key
    await mgrClient.request("ai.saveBuiltinConfig", {
      webSearch: { provider: "tavily", apiKey: SECRET_MASK, maxResults: 6 },
    })
    assert.equal(aiProject.runtime.loadBuiltinConfigRaw().webSearch.apiKey, "tvly-secret-key-999")

    // Apply Yunzai delegate preset via Manager Socket v1
    const presetsBefore = await mgrClient.request("ai.listPresets")
    assert.equal(presetsBefore.presets.length >= 5, true)
    const applied = await mgrClient.request("ai.applyPreset", {
      id: "preset.delegate.yunzai_panel",
    })
    assert.equal(applied.ok, true)
    assert.equal(applied.targetId, "dlg_yunzai_panel")

    // Turn 1: Multimodal sandbox.capture + panel vision critique + original PNG passthrough + IM-safe card delivery
    const panelTurn = await aiProject.runtime.executeChatTurn({
      scene: "group",
      groupId: "g_genshin",
      userId: "u_traveler",
      userName: "旅行者",
      userRole: "member",
      userText: "帮我看看纳西妲的面板还有哪里需要提升",
    })
    assert.equal(
      visionSawImage,
      true,
      "captured PNG panel was re-injected into step-2 vision input",
    )
    assert.equal(
      panelTurn.delivery?.outboundImages?.length,
      1,
      "only valid PNG forwarded; LFI path rejected",
    )
    assert.equal(panelTurn.delivery?.mode, "rendered_card")
    assert.ok(panelTurn.delivery?.card?.artifactId, "SVG card archived in ArtifactStore for WebUI")

    const dispatchedPayloads = []
    await dispatchPlannedDelivery(
      {
        self: { id: "bot_1", name: "星枢" },
        reply: async payload => {
          dispatchedPayloads.push(payload)
        },
      },
      panelTurn.delivery,
    )
    assert.equal(dispatchedPayloads.length, 2)
    assert.equal(dispatchedPayloads[0].type, "image")
    assert.equal(
      dispatchedPayloads[0].binary,
      `base64://${TINY_PNG_B64}`,
      "original PNG panel delivered via universal base64:// binary",
    )
    assert.equal(
      Array.isArray(dispatchedPayloads[1]) && dispatchedPayloads[1][0].type === "text",
      true,
      "structured table card delivered as native Text+Markdown+Unicode box table, NEVER raw SVG image",
    )
    assert.match(dispatchedPayloads[1][0].data, /┌─+┬/)
    assert.match(dispatchedPayloads[1][0].markdown, /\| 元素精通 \|/)

    // Turn 2: builtin.generate_image
    const imgTurn = await aiProject.runtime.executeChatTurn({
      scene: "private",
      userId: "u_traveler",
      userName: "旅行者",
      userText: "画一张星穹列车穿过星云",
    })
    assert.equal(
      imageGenSawNoResponseFormat,
      true,
      "modern GPT-Image omits deprecated response_format by default",
    )
    assert.equal(imgTurn.delivery?.outboundImages?.length, 1)

    // Turn 3: Persona voiceEnabled = true -> native { type: "voice" } bubble
    await mgrClient.request("ai.upsertPersona", {
      id: "default",
      name: "星枢",
      prompt: "你是星枢多模态助手。",
      temperature: 0.7,
      voiceEnabled: true,
    })
    const voiceTurn = await aiProject.runtime.executeChatTurn({
      scene: "private",
      userId: "u_traveler",
      userName: "旅行者",
      userText: "早上好呀",
    })
    assert.equal(ttsCalled, true)
    assert.ok(voiceTurn.delivery?.voice)

    const voiceDispatched = []
    await dispatchPlannedDelivery(
      {
        self: { id: "bot_1", name: "星枢" },
        reply: async payload => {
          voiceDispatched.push(payload)
        },
      },
      voiceTurn.delivery,
    )
    assert.equal(voiceDispatched.length, 1)
    assert.equal(voiceDispatched[0].type, "voice")
    assert.match(voiceDispatched[0].binary, /^base64:\/\//)
  } finally {
    await mgrClient.close().catch(() => {})
    await aiProject.manager.stop().catch(() => {})
    await yunzaiApp.stop().catch(() => {})
    await impl.philia.stop().catch(() => {})
    await new Promise(resolve => mockAiServer.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})
