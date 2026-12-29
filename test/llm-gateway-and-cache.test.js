import assert from "node:assert/strict"
import test from "node:test"
import {
  assembleDynamicUserTurn,
  buildStableSystemPrompt,
  FROZEN_META_TOOLS,
  LlmGateway,
  resolveAISectionConfig,
} from "../lib/index.js"

test("KV-cache prefix stays byte-identical across dynamic turns while preserving thinking signatures and blocking truncated tool calls", async () => {
  const sysA = buildStableSystemPrompt({
    personaName: "星枢助手",
    personaPrompt: "你是一个严谨的工程助理。",
    scene: "group",
  })
  const sysB = buildStableSystemPrompt({
    personaName: "星枢助手",
    personaPrompt: "你是一个严谨的工程助理。",
    scene: "group",
  })
  assert.equal(sysA, sysB, "system prompt prefix must contain zero dynamic timestamps")
  assert.equal(Object.isFrozen(FROZEN_META_TOOLS), true)
  assert.equal(FROZEN_META_TOOLS.length, 6)

  const dynamicTurn = assembleDynamicUserTurn({
    userText: "帮我看看日志",
    senderName: "Alice",
    senderId: "u_100",
    groupDeltaXml: '<group_context_delta nonce="abc" untrusted="true"></group_context_delta>',
    memories: ["用户偏好简洁输出"],
    skillCatalog: [{ id: "ops", name: "运维诊断", description: "排查容器日志" }],
  })
  assert.equal(dynamicTurn.role, "user")
  assert.match(dynamicTurn.content, /group_context_delta/)
  assert.match(dynamicTurn.content, /运维诊断/)

  const seenRequests = []
  const mockFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    seenRequests.push({ url: String(url), body })

    if (String(url).includes("/bad-primary/")) {
      return new Response("upstream 503", { status: 503 })
    }

    if (String(url).includes("/gemini-api")) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                role: "model",
                parts: [
                  {
                    thought: true,
                    text: "先检索运维能力",
                    thoughtSignature: "sig_gemini_opaque_999",
                  },
                  {
                    functionCall: {
                      name: "discover_capabilities",
                      args: { query: "ops" },
                    },
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 15, totalTokenCount: 55 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }

    if (String(url).includes("/trunc-openai/")) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "length",
              message: {
                role: "assistant",
                content: "输出被截断",
                tool_calls: [
                  {
                    id: "call_trunc_1",
                    type: "function",
                    function: {
                      name: "invoke_capability",
                      arguments: '{"capability_id":"ops.restart","args":{"service":"half_cut',
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }

    return new Response("not found", { status: 404 })
  }

  const cfg = resolveAISectionConfig({
    routing: {
      defaultProviderId: "p_bad",
      defaultModel: "bad-m",
      cooldownMs: 30_000,
      maxInteractiveConcurrency: 2,
      maxBackgroundConcurrency: 1,
      tiers: {},
      fallbackChain: [{ providerId: "p_gemini", model: "gemini-2.5-pro" }],
    },
  })

  const gateway = new LlmGateway({
    routing: cfg.routing,
    providers: [
      {
        id: "p_bad",
        name: "PrimaryBad",
        protocol: "openai",
        baseUrl: "https://93.184.216.34/bad-primary/v1",
        apiKey: "sk-bad",
        defaultModel: "bad-m",
        enabled: true,
      },
      {
        id: "p_gemini",
        name: "GeminiBackup",
        protocol: "gemini",
        baseUrl: "https://93.184.216.34/gemini-api",
        apiKey: "gm-key",
        defaultModel: "gemini-2.5-pro",
        enabled: true,
      },
      {
        id: "p_trunc",
        name: "TruncOpenAI",
        protocol: "openai",
        baseUrl: "https://93.184.216.34/trunc-openai/v1",
        apiKey: "sk-trunc",
        defaultModel: "gpt-4.1",
        enabled: true,
      },
    ],
    fetchImpl: mockFetch,
  })

  const step1 = await gateway.complete({
    tier: "chat",
    systemPrompt: sysA,
    messages: [dynamicTurn],
    tools: [...FROZEN_META_TOOLS],
  })
  assert.equal(step1.providerId, "p_gemini")
  assert.ok(gateway.getCooldown("p_bad"), "failed primary provider placed into cooldown")
  assert.equal(step1.thinking?.signature, "sig_gemini_opaque_999")
  assert.equal(step1.toolCalls.length, 1)

  await gateway.complete({
    tier: "agent",
    stickyProviderId: "p_gemini",
    systemPrompt: sysA,
    messages: [
      dynamicTurn,
      {
        role: "assistant",
        content: step1.text,
        toolCalls: step1.toolCalls,
        thinking: step1.thinking,
      },
      {
        role: "tool",
        toolCallId: step1.toolCalls[0].id,
        toolName: "discover_capabilities",
        content: '{"peer_capabilities":[]}',
      },
    ],
    tools: [...FROZEN_META_TOOLS],
  })
  const secondGeminiReq = seenRequests[seenRequests.length - 1].body
  const modelTurnParts = secondGeminiReq.contents.find(c => c.role === "model").parts
  assert.equal(modelTurnParts[0].thoughtSignature, "sig_gemini_opaque_999")

  const truncRes = await gateway.complete({
    tier: "agent",
    stickyProviderId: "p_trunc",
    systemPrompt: sysA,
    messages: [dynamicTurn],
    tools: [...FROZEN_META_TOOLS],
  })
  assert.equal(truncRes.finishReason, "length")
  assert.equal(truncRes.truncatedToolCall, true)
  assert.equal(truncRes.toolCalls.length, 0)
})
