import { safeFetch, stripTrailingSlashes } from "../../util.js"
import { canonicalizeTools } from "../prompt-assembler.js"
import type {
  AdapterCallOptions,
  FinishReason,
  LlmResponse,
  ThinkingBlock,
  ToolCallItem,
} from "../types.js"

export function resolveGeminiThinkingBudget(
  model: string,
  effort?: "off" | "minimal" | "low" | "medium" | "high",
): number | undefined {
  if (!effort) return undefined
  if (!/gemini-(?:2\.5|3)/i.test(model)) return undefined
  switch (effort) {
    case "off":
      return /pro/i.test(model) ? undefined : 0
    case "minimal":
      return 512
    case "low":
      return 1024
    case "medium":
      return 2048
    case "high":
      return 4096
  }
}

export async function callGeminiAdapter(opts: AdapterCallOptions): Promise<LlmResponse> {
  const { provider, model, request, allowLocalhost, fetchImpl } = opts
  const cleanBase = stripTrailingSlashes(provider.baseUrl)
  const baseWithVer = /\/v1(beta)?$/i.test(cleanBase) ? cleanBase : `${cleanBase}/v1beta`
  const url = `${baseWithVer}/models/${encodeURIComponent(model)}:generateContent`
  const tools = request.tools?.length ? canonicalizeTools(request.tools) : []

  const contents: Array<Record<string, unknown>> = []
  let lastTurnWasTool = false
  for (const msg of request.messages) {
    if (msg.role === "user") {
      lastTurnWasTool = false
      const parts: Array<Record<string, unknown>> = [{ text: msg.content }]
      for (const m of msg.media ?? []) {
        parts.push({
          inlineData: {
            mimeType: m.mimeType,
            data: m.base64Data,
          },
        })
      }
      contents.push({ role: "user", parts })
    } else if (msg.role === "assistant") {
      lastTurnWasTool = false
      const parts: Array<Record<string, unknown>> = []
      if (msg.thinking?.text) {
        parts.push({
          thought: true,
          text: msg.thinking.text,
          ...(msg.thinking.signature ? { thoughtSignature: msg.thinking.signature } : {}),
        })
      }
      if (msg.content) {
        parts.push({
          text: msg.content,
          ...(!msg.toolCalls?.length && msg.thinking?.signature
            ? { thoughtSignature: msg.thinking.signature }
            : {}),
        })
      }
      for (const tc of msg.toolCalls ?? []) {
        parts.push({
          functionCall: {
            name: tc.name,
            args: tc.arguments ?? {},
          },
          ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        })
      }
      if (parts.length > 0) contents.push({ role: "model", parts })
    } else if (msg.role === "tool") {
      let responseObj: Record<string, unknown> = { output: msg.content }
      try {
        const parsed = JSON.parse(msg.content)
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          responseObj = parsed
        }
      } catch {
        responseObj = { output: msg.content }
      }
      const newParts: Array<Record<string, unknown>> = [
        {
          functionResponse: {
            name: msg.toolName || "tool",
            response: responseObj,
          },
        },
      ]
      for (const m of msg.media ?? []) {
        newParts.push({
          inlineData: {
            mimeType: m.mimeType,
            data: m.base64Data,
          },
        })
      }
      const prev = contents[contents.length - 1]
      if (lastTurnWasTool && prev && prev.role === "user" && Array.isArray(prev.parts)) {
        ;(prev.parts as Array<Record<string, unknown>>).push(...newParts)
      } else {
        contents.push({
          role: "user",
          parts: newParts,
        })
        lastTurnWasTool = true
      }
    }
  }

  const generationConfig: Record<string, unknown> = {}
  if (typeof request.temperature === "number") generationConfig.temperature = request.temperature
  const thinkingBudget = resolveGeminiThinkingBudget(model, request.reasoningEffort)
  if (typeof request.maxOutputTokens === "number") {
    generationConfig.maxOutputTokens =
      thinkingBudget && thinkingBudget > 0
        ? Math.max(request.maxOutputTokens, thinkingBudget + 1024)
        : request.maxOutputTokens
  }
  if (thinkingBudget !== undefined) {
    generationConfig.thinkingConfig = { thinkingBudget }
  }

  const body: Record<string, unknown> = {
    systemInstruction: {
      parts: [{ text: request.systemPrompt }],
    },
    contents,
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  }

  if (tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: tools.map(t => ({
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        })),
      },
    ]
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
  }
  if (provider.apiKey) {
    headers["x-goog-api-key"] = provider.apiKey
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
    throw new Error(`GEMINI_HTTP_${res.status}: ${errText.slice(0, 300)}`)
  }

  const data = (await res.json()) as Record<string, any>
  const cand = data?.candidates?.[0] ?? {}
  const parts: Array<Record<string, any>> = Array.isArray(cand?.content?.parts)
    ? cand.content.parts
    : []

  const textChunks: string[] = []
  const toolCalls: ToolCallItem[] = []
  let thinking: ThinkingBlock | undefined

  for (const part of parts) {
    if (part.thought && typeof part.text === "string") {
      thinking = {
        text: (thinking?.text ?? "") + part.text,
        signature: part.thoughtSignature ?? thinking?.signature,
      }
      continue
    }
    if (typeof part.text === "string") {
      textChunks.push(part.text)
      if (part.thoughtSignature) {
        thinking = { ...thinking, signature: part.thoughtSignature }
      }
    }
    if (part.functionCall) {
      const argsObj =
        part.functionCall.args && typeof part.functionCall.args === "object"
          ? (part.functionCall.args as Record<string, unknown>)
          : {}
      toolCalls.push({
        id: `gcall_${toolCalls.length}_${part.functionCall.name}`,
        name: String(part.functionCall.name || ""),
        rawArguments: JSON.stringify(argsObj),
        arguments: argsObj,
        ...(part.thoughtSignature ? { thoughtSignature: String(part.thoughtSignature) } : {}),
      })
    }
  }

  const rawReason = String(cand.finishReason ?? "STOP")
  let finishReason: FinishReason = "stop"
  if (rawReason === "MAX_TOKENS") {
    finishReason = "length"
  } else if (rawReason === "SAFETY" || rawReason === "PROHIBITED_CONTENT") {
    finishReason = "content_filter"
  } else if (toolCalls.length > 0) {
    finishReason = "tool_calls"
  }

  const truncatedToolCall = finishReason === "length" && toolCalls.length > 0
  const thoughtsTokens = Number(data?.usageMetadata?.thoughtsTokenCount ?? 0)

  return {
    providerId: provider.id,
    model,
    text: textChunks.join(""),
    toolCalls,
    finishReason,
    truncatedToolCall,
    thinking,
    usage: data.usageMetadata
      ? {
          inputTokens: Number(data.usageMetadata.promptTokenCount ?? 0),
          outputTokens: Number(data.usageMetadata.candidatesTokenCount ?? 0),
          cachedTokens: Number(data.usageMetadata.cachedContentTokenCount ?? 0),
          ...(thoughtsTokens > 0 ? { reasoningTokens: thoughtsTokens } : {}),
        }
      : undefined,
  }
}
