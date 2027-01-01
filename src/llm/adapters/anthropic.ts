import { safeFetch, stripTrailingSlashes } from "../../util.js"
import { canonicalizeTools } from "../prompt-assembler.js"
import type {
  AdapterCallOptions,
  FinishReason,
  LlmResponse,
  ThinkingBlock,
  ToolCallItem,
} from "../types.js"

function resolveAnthropicThinkingBudget(
  effort?: "off" | "minimal" | "low" | "medium" | "high",
): number | undefined {
  if (!effort || effort === "off") return undefined
  if (effort === "minimal" || effort === "low") return 1024
  if (effort === "medium") return 2048
  return 4096
}

export async function callAnthropicAdapter(opts: AdapterCallOptions): Promise<LlmResponse> {
  const { provider, model, request, allowLocalhost, fetchImpl } = opts
  const cleanBase = stripTrailingSlashes(provider.baseUrl)
  const baseWithVer = /\/v1$/i.test(cleanBase) ? cleanBase : `${cleanBase}/v1`
  const url = `${baseWithVer}/messages`
  const tools = request.tools?.length ? canonicalizeTools(request.tools) : []

  const messages: Array<Record<string, unknown>> = []
  for (const msg of request.messages) {
    if (msg.role === "user") {
      const blocks: Array<Record<string, unknown>> = [{ type: "text", text: msg.content }]
      for (const m of msg.media ?? []) {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: m.mimeType,
            data: m.base64Data,
          },
        })
      }
      messages.push({ role: "user", content: blocks })
    } else if (msg.role === "assistant") {
      const blocks: Array<Record<string, unknown>> = []
      if (msg.thinking?.signature && msg.thinking.text !== undefined) {
        blocks.push({
          type: "thinking",
          thinking: msg.thinking.text,
          signature: msg.thinking.signature,
        })
      }
      if (msg.thinking?.redactedData) {
        blocks.push({
          type: "redacted_thinking",
          data: msg.thinking.redactedData,
        })
      }
      if (msg.content) {
        blocks.push({ type: "text", text: msg.content })
      }
      for (const tc of msg.toolCalls ?? []) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.name,
          input: tc.arguments ?? {},
        })
      }
      if (blocks.length > 0) messages.push({ role: "assistant", content: blocks })
    } else if (msg.role === "tool") {
      const toolContent: unknown =
        msg.media && msg.media.length > 0
          ? [
              { type: "text", text: msg.content },
              ...msg.media.map(m => ({
                type: "image",
                source: {
                  type: "base64",
                  media_type: m.mimeType,
                  data: m.base64Data,
                },
              })),
            ]
          : msg.content

      const resultBlock = {
        type: "tool_result",
        tool_use_id: msg.toolCallId ?? "toolu_0",
        content: toolContent,
      }
      const prev = messages[messages.length - 1]
      if (
        prev &&
        prev.role === "user" &&
        Array.isArray(prev.content) &&
        prev.content.every((b: any) => b && typeof b === "object" && b.type === "tool_result")
      ) {
        ;(prev.content as Array<Record<string, unknown>>).push(resultBlock)
      } else {
        messages.push({
          role: "user",
          content: [resultBlock],
        })
      }
    }
  }

  const thinkingBudget = resolveAnthropicThinkingBudget(request.reasoningEffort)
  const baseMaxTokens = request.maxOutputTokens ?? 4096
  const effectiveMaxTokens = thinkingBudget
    ? Math.max(baseMaxTokens, thinkingBudget + 1024)
    : baseMaxTokens

  const body: Record<string, unknown> = {
    model,
    max_tokens: effectiveMaxTokens,
    system: [
      {
        type: "text",
        text: request.systemPrompt,
        cache_control: { type: "ephemeral" },
      },
    ],
    messages,
    ...(thinkingBudget ? { thinking: { type: "enabled", budget_tokens: thinkingBudget } } : {}),
  }

  if (typeof request.temperature === "number" && !thinkingBudget) {
    body.temperature = request.temperature
  }

  if (tools.length > 0) {
    body.tools = tools.map((t, idx) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
      ...(idx === tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
    }))
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
  }
  if (provider.apiKey) {
    headers["x-api-key"] = provider.apiKey
  }

  const res = await safeFetch(
    url,
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: request.signal,
      allowLocalhost: Boolean(allowLocalhost || provider.allowLocalhost),
    },
    fetchImpl,
  )

  if (!res.ok) {
    const errText = await res.text().catch(() => "")
    throw new Error(`ANTHROPIC_HTTP_${res.status}: ${errText.slice(0, 300)}`)
  }

  const data = (await res.json()) as Record<string, any>
  const contentBlocks: Array<Record<string, any>> = Array.isArray(data.content) ? data.content : []
  const textChunks: string[] = []
  const toolCalls: ToolCallItem[] = []
  let thinking: ThinkingBlock | undefined

  for (const b of contentBlocks) {
    if (b.type === "thinking") {
      thinking = {
        ...thinking,
        text: [thinking?.text, String(b.thinking ?? "")].filter(Boolean).join("\n"),
        signature: String(b.signature ?? thinking?.signature ?? ""),
      }
    } else if (b.type === "redacted_thinking") {
      thinking = {
        ...thinking,
        redactedData: String(b.data ?? ""),
      }
    } else if (b.type === "text" && typeof b.text === "string") {
      textChunks.push(b.text)
    } else if (b.type === "tool_use") {
      const inputObj =
        b.input && typeof b.input === "object" ? (b.input as Record<string, unknown>) : {}
      toolCalls.push({
        id: String(b.id || `toolu_${toolCalls.length}`),
        name: String(b.name || ""),
        rawArguments: JSON.stringify(inputObj),
        arguments: inputObj,
      })
    }
  }

  const stopReason = String(data.stop_reason ?? "end_turn")
  let finishReason: FinishReason = "stop"
  if (stopReason === "max_tokens") {
    finishReason = "length"
  } else if (stopReason === "refusal") {
    finishReason = "content_filter"
  } else if (toolCalls.length > 0 || stopReason === "tool_use") {
    finishReason = "tool_calls"
  }

  const truncatedToolCall = finishReason === "length" && toolCalls.length > 0

  return {
    providerId: provider.id,
    model,
    text: textChunks.join(""),
    toolCalls,
    finishReason,
    truncatedToolCall,
    thinking,
    usage: data.usage
      ? {
          inputTokens: Number(data.usage.input_tokens ?? 0),
          outputTokens: Number(data.usage.output_tokens ?? 0),
          cachedTokens: Number(data.usage.cache_read_input_tokens ?? 0),
        }
      : undefined,
  }
}
