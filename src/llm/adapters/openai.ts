import { safeFetch, stripTrailingSlashes } from "../../util.js"
import { canonicalizeTools } from "../prompt-assembler.js"
import type {
  AdapterCallOptions,
  FinishReason,
  LlmResponse,
  MediaAttachment,
  ThinkingBlock,
  ToolCallItem,
} from "../types.js"

function parseToolArgs(raw: string): {
  args: Record<string, unknown>
  error?: string
} {
  if (!raw?.trim()) return { args: {} }
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown> }
    }
    return { args: { value: parsed } }
  } catch (err) {
    return {
      args: {},
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

function joinEndpoint(baseUrl: string, suffix: string): string {
  const clean = stripTrailingSlashes(baseUrl)
  if (clean.endsWith(suffix)) return clean
  return `${clean}${suffix}`
}

export function isReasoningModelId(model: string): boolean {
  return /(^|\/)(o1|o3|o4|gpt-5|deepseek-r1|deepseek-reasoner|qwq)/i.test(model)
}

export async function callOpenAiChatAdapter(opts: AdapterCallOptions): Promise<LlmResponse> {
  const { provider, model, request, allowLocalhost, fetchImpl } = opts
  const url = joinEndpoint(provider.baseUrl, "/chat/completions")
  const tools = request.tools?.length ? canonicalizeTools(request.tools) : []

  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: request.systemPrompt },
  ]

  let pendingToolMedia: MediaAttachment[] = []
  const flushPendingToolMedia = () => {
    if (pendingToolMedia.length === 0) return
    const parts: Array<Record<string, unknown>> = [
      { type: "text", text: "[系统附加上一步工具捕获的图像供视觉分析]" },
    ]
    for (const m of pendingToolMedia) {
      parts.push({
        type: "image_url",
        image_url: { url: `data:${m.mimeType};base64,${m.base64Data}` },
      })
    }
    messages.push({ role: "user", content: parts })
    pendingToolMedia = []
  }

  for (const msg of request.messages) {
    if (msg.role !== "tool") {
      flushPendingToolMedia()
    }
    if (msg.role === "user") {
      if (msg.media && msg.media.length > 0) {
        const parts: Array<Record<string, unknown>> = [{ type: "text", text: msg.content }]
        for (const m of msg.media) {
          parts.push({
            type: "image_url",
            image_url: { url: `data:${m.mimeType};base64,${m.base64Data}` },
          })
        }
        messages.push({ role: "user", content: parts })
      } else {
        messages.push({ role: "user", content: msg.content })
      }
    } else if (msg.role === "assistant") {
      const entry: Record<string, unknown> = {
        role: "assistant",
        content: msg.content || null,
      }
      if (msg.thinking?.reasoningContent) {
        entry.reasoning_content = msg.thinking.reasoningContent
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        entry.tool_calls = msg.toolCalls.map(tc => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: tc.rawArguments || JSON.stringify(tc.arguments ?? {}),
          },
        }))
      }
      messages.push(entry)
    } else if (msg.role === "tool") {
      messages.push({
        role: "tool",
        tool_call_id: msg.toolCallId ?? "call_0",
        content: msg.content,
      })
      if (msg.media && msg.media.length > 0) {
        pendingToolMedia.push(...msg.media)
      }
    }
  }
  flushPendingToolMedia()

  const isReasoning = isReasoningModelId(model)
  const useCompatTokenKey = provider.protocol === "openai-compat"

  const body: Record<string, unknown> = {
    model,
    messages,
    ...(typeof request.temperature === "number" && !isReasoning
      ? { temperature: request.temperature }
      : {}),
    ...(typeof request.maxOutputTokens === "number"
      ? useCompatTokenKey
        ? { max_tokens: request.maxOutputTokens }
        : { max_completion_tokens: request.maxOutputTokens }
      : {}),
  }

  if (
    isReasoning &&
    !useCompatTokenKey &&
    request.reasoningEffort &&
    request.reasoningEffort !== "off"
  ) {
    body.reasoning_effort = request.reasoningEffort === "minimal" ? "low" : request.reasoningEffort
  }

  if (tools.length > 0) {
    body.tools = tools.map(t => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }))
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
  }
  if (provider.apiKey) {
    headers.authorization = `Bearer ${provider.apiKey}`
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
    throw new Error(`OPENAI_HTTP_${res.status}: ${errText.slice(0, 300)}`)
  }

  const data = (await res.json()) as Record<string, any>
  const choice = data?.choices?.[0] ?? {}
  const msg = choice?.message ?? {}
  const rawFinish = String(choice?.finish_reason ?? "stop")

  const toolCalls: ToolCallItem[] = []
  let hasParseError = false
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      const rawArgs = String(tc?.function?.arguments ?? "{}")
      const parsed = parseToolArgs(rawArgs)
      if (parsed.error) hasParseError = true
      toolCalls.push({
        id: String(tc?.id || `call_${toolCalls.length}`),
        name: String(tc?.function?.name || ""),
        rawArguments: rawArgs,
        arguments: parsed.args,
        ...(parsed.error ? { parseError: parsed.error } : {}),
      })
    }
  }

  let finishReason: FinishReason = "stop"
  if (rawFinish === "length" || rawFinish === "max_tokens") {
    finishReason = "length"
  } else if (rawFinish === "content_filter") {
    finishReason = "content_filter"
  } else if (toolCalls.length > 0 || rawFinish === "tool_calls") {
    finishReason = "tool_calls"
  }

  const truncatedToolCall =
    (finishReason === "length" && toolCalls.length > 0) ||
    (toolCalls.length > 0 && hasParseError && finishReason === "length") ||
    hasParseError

  const reasoningText =
    typeof msg.reasoning_content === "string" && msg.reasoning_content
      ? msg.reasoning_content
      : typeof msg.reasoning === "string" && msg.reasoning
        ? msg.reasoning
        : undefined

  const thinking: ThinkingBlock | undefined = reasoningText
    ? { reasoningContent: reasoningText }
    : undefined

  const reasoningTokens = Number(data?.usage?.completion_tokens_details?.reasoning_tokens ?? 0)
  const usage = data?.usage
    ? {
        inputTokens: Number(data.usage.prompt_tokens ?? 0),
        outputTokens: Number(data.usage.completion_tokens ?? 0),
        cachedTokens: Number(data.usage.prompt_tokens_details?.cached_tokens ?? 0),
        ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
      }
    : undefined

  return {
    providerId: provider.id,
    model,
    text: typeof msg.content === "string" ? msg.content : "",
    toolCalls,
    finishReason,
    truncatedToolCall,
    thinking,
    usage,
  }
}

export async function callOpenAiResponsesAdapter(opts: AdapterCallOptions): Promise<LlmResponse> {
  const { provider, model, request, allowLocalhost, fetchImpl } = opts
  const url = joinEndpoint(provider.baseUrl, "/responses")
  const tools = request.tools?.length ? canonicalizeTools(request.tools) : []

  const input: Array<Record<string, unknown>> = []
  let pendingToolMedia: MediaAttachment[] = []
  const flushPendingToolMedia = () => {
    if (pendingToolMedia.length === 0) return
    const content: Array<Record<string, unknown>> = [
      { type: "input_text", text: "[系统附加上一步工具捕获的图像供视觉分析]" },
    ]
    for (const m of pendingToolMedia) {
      content.push({
        type: "input_image",
        image_url: `data:${m.mimeType};base64,${m.base64Data}`,
      })
    }
    input.push({ role: "user", content })
    pendingToolMedia = []
  }

  for (const msg of request.messages) {
    if (msg.role !== "tool") {
      flushPendingToolMedia()
    }
    if (msg.role === "user") {
      const content: Array<Record<string, unknown>> = [{ type: "input_text", text: msg.content }]
      for (const m of msg.media ?? []) {
        content.push({
          type: "input_image",
          image_url: `data:${m.mimeType};base64,${m.base64Data}`,
        })
      }
      input.push({ role: "user", content })
    } else if (msg.role === "assistant") {
      if (msg.thinking?.encryptedContent) {
        input.push({
          type: "reasoning",
          id: msg.thinking.reasoningId ?? "rs_prev",
          encrypted_content: msg.thinking.encryptedContent,
          summary: msg.thinking.text ? [{ type: "summary_text", text: msg.thinking.text }] : [],
        })
      }
      if (msg.content) {
        input.push({
          role: "assistant",
          content: [{ type: "output_text", text: msg.content }],
        })
      }
      for (const tc of msg.toolCalls ?? []) {
        input.push({
          type: "function_call",
          call_id: tc.id,
          name: tc.name,
          arguments: tc.rawArguments || JSON.stringify(tc.arguments ?? {}),
        })
      }
    } else if (msg.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: msg.toolCallId ?? "call_0",
        output: msg.content,
      })
      if (msg.media && msg.media.length > 0) {
        pendingToolMedia.push(...msg.media)
      }
    }
  }
  flushPendingToolMedia()

  const isReasoning = isReasoningModelId(model)
  const body: Record<string, unknown> = {
    model,
    instructions: request.systemPrompt,
    input,
    store: false,
    ...(isReasoning ? { include: ["reasoning.encrypted_content"] } : {}),
    ...(typeof request.temperature === "number" && !isReasoning
      ? { temperature: request.temperature }
      : {}),
    ...(typeof request.maxOutputTokens === "number"
      ? { max_output_tokens: request.maxOutputTokens }
      : {}),
  }

  if (isReasoning && request.reasoningEffort && request.reasoningEffort !== "off") {
    body.reasoning = {
      effort: request.reasoningEffort === "minimal" ? "low" : request.reasoningEffort,
    }
  }

  if (tools.length > 0) {
    body.tools = tools.map(t => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    }))
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
  }
  if (provider.apiKey) {
    headers.authorization = `Bearer ${provider.apiKey}`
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
    throw new Error(`OPENAI_RESPONSES_HTTP_${res.status}: ${errText.slice(0, 300)}`)
  }

  const data = (await res.json()) as Record<string, any>
  const outputs: Array<Record<string, any>> = Array.isArray(data.output) ? data.output : []
  const textChunks: string[] = []
  const toolCalls: ToolCallItem[] = []
  let thinking: ThinkingBlock | undefined
  let hasParseError = false

  for (const item of outputs) {
    if (item.type === "reasoning") {
      thinking = {
        reasoningId: item.id,
        encryptedContent: item.encrypted_content,
        text: Array.isArray(item.summary)
          ? item.summary.map((s: any) => s?.text ?? "").join("")
          : undefined,
      }
    } else if (item.type === "message" && Array.isArray(item.content)) {
      for (const c of item.content) {
        if (c.type === "output_text" && typeof c.text === "string") {
          textChunks.push(c.text)
        }
      }
    } else if (item.type === "function_call") {
      const rawArgs = String(item.arguments ?? "{}")
      const parsed = parseToolArgs(rawArgs)
      if (parsed.error) hasParseError = true
      toolCalls.push({
        id: String(item.call_id || item.id || `call_${toolCalls.length}`),
        name: String(item.name || ""),
        rawArguments: rawArgs,
        arguments: parsed.args,
        ...(parsed.error ? { parseError: parsed.error } : {}),
      })
    }
  }

  const isIncomplete =
    data.status === "incomplete" && data.incomplete_details?.reason === "max_output_tokens"
  const finishReason: FinishReason = isIncomplete
    ? "length"
    : toolCalls.length > 0
      ? "tool_calls"
      : "stop"
  const truncatedToolCall = (finishReason === "length" && toolCalls.length > 0) || hasParseError
  const reasoningTokens = Number(data?.usage?.output_tokens_details?.reasoning_tokens ?? 0)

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
          cachedTokens: Number(data.usage.input_tokens_details?.cached_tokens ?? 0),
          ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
        }
      : undefined,
  }
}
