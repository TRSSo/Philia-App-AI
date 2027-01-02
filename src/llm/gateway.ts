import type { ProviderConfig, RoutingConfig } from "../config.js"
import { safeFetch, stripTrailingSlashes } from "../util.js"
import { callAnthropicAdapter } from "./adapters/anthropic.js"
import { callGeminiAdapter } from "./adapters/gemini.js"
import { callOpenAiChatAdapter, callOpenAiResponsesAdapter } from "./adapters/openai.js"
import { extractInlineThinking } from "./thinking.js"
import type { AdapterCallOptions, LlmLane, LlmRequest, LlmResponse } from "./types.js"

function hasToolMedia(req: LlmRequest): boolean {
  return req.messages.some(m => m.role === "tool" && (m.media?.length ?? 0) > 0)
}

function stripToolMedia(req: LlmRequest): LlmRequest {
  return {
    ...req,
    messages: req.messages.map(m =>
      m.role === "tool" && m.media?.length ? { ...m, media: undefined } : m,
    ),
  }
}

export function shouldCooldownProviderOnError(errMessage: string): boolean {
  // Client parameter errors (HTTP 400 / 404 / 422) should NOT cool down the whole provider for 60s
  if (/_HTTP_(400|404|409|413|422)\b/.test(errMessage)) {
    return false
  }
  return true
}

class AsyncSemaphore {
  private active = 0
  private queue: Array<() => void> = []

  constructor(private limit: number) {}

  setLimit(next: number): void {
    this.limit = Math.max(1, next)
  }

  get activeCount(): number {
    return this.active
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>(resolve => this.queue.push(resolve))
    }
    this.active++
    try {
      return await fn()
    } finally {
      this.active--
      const next = this.queue.shift()
      if (next) next()
    }
  }
}

export interface CooldownState {
  untilMs: number
  reason: string
}

export class LlmGateway {
  private providers = new Map<string, ProviderConfig>()
  private cooldowns = new Map<string, CooldownState>()
  private interactiveSem: AsyncSemaphore
  private backgroundSem: AsyncSemaphore
  private routing: RoutingConfig
  private allowLocalhostGlobal: boolean
  fetchImpl: typeof fetch

  constructor(opts: {
    routing: RoutingConfig
    providers?: ProviderConfig[]
    allowLocalhostGlobal?: boolean
    fetchImpl?: typeof fetch
  }) {
    this.routing = opts.routing
    this.allowLocalhostGlobal = Boolean(opts.allowLocalhostGlobal)
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch
    this.interactiveSem = new AsyncSemaphore(opts.routing.maxInteractiveConcurrency)
    this.backgroundSem = new AsyncSemaphore(opts.routing.maxBackgroundConcurrency)
    for (const p of opts.providers ?? []) {
      this.providers.set(p.id, p)
    }
  }

  setProviders(list: ProviderConfig[]): void {
    this.providers.clear()
    for (const p of list) {
      this.providers.set(p.id, p)
    }
  }

  setRouting(routing: RoutingConfig): void {
    this.routing = routing
    this.interactiveSem.setLimit(routing.maxInteractiveConcurrency)
    this.backgroundSem.setLimit(routing.maxBackgroundConcurrency)
  }

  setAllowLocalhost(allow: boolean): void {
    this.allowLocalhostGlobal = allow
  }

  getCooldown(providerId: string, now = Date.now()): CooldownState | undefined {
    const entry = this.cooldowns.get(providerId)
    if (!entry) return undefined
    if (now >= entry.untilMs) {
      this.cooldowns.delete(providerId)
      return undefined
    }
    return entry
  }

  clearCooldown(providerId: string): void {
    this.cooldowns.delete(providerId)
  }

  getActiveCounts(): {
    interactive: number
    background: number
    cooldownCount: number
  } {
    const now = Date.now()
    let cooldownCount = 0
    for (const [id] of this.cooldowns) {
      if (this.getCooldown(id, now)) cooldownCount++
    }
    return {
      interactive: this.interactiveSem.activeCount,
      background: this.backgroundSem.activeCount,
      cooldownCount,
    }
  }

  resolvePrimaryTargetForTier(
    tier: LlmRequest["tier"],
  ): { providerId: string; model: string } | undefined {
    const cands = this.resolveCandidates({
      tier,
      systemPrompt: "",
      messages: [],
    })
    if (cands.length === 0) return undefined
    const now = Date.now()
    const ready = cands.find(c => !this.getCooldown(c.provider.id, now)) ?? cands[0]
    return { providerId: ready.provider.id, model: ready.model }
  }

  private resolveCandidates(req: LlmRequest): Array<{ provider: ProviderConfig; model: string }> {
    const out: Array<{ provider: ProviderConfig; model: string }> = []
    const pushCandidate = (providerId?: string, model?: string) => {
      if (!providerId) return
      const p = this.providers.get(providerId)
      if (!p?.enabled) return
      const resolvedModel = model || p.defaultModel
      if (!resolvedModel) return
      if (!out.some(c => c.provider.id === p.id && c.model === resolvedModel)) {
        out.push({ provider: p, model: resolvedModel })
      }
    }

    if (req.stickyProviderId) {
      const sticky = this.providers.get(req.stickyProviderId)
      if (sticky?.enabled) {
        const tierCfg = this.routing.tiers[req.tier]
        const stickyModel =
          req.stickyModel ||
          (tierCfg?.providerId === sticky.id ? tierCfg.model : sticky.defaultModel)
        return [{ provider: sticky, model: stickyModel || this.routing.defaultModel }]
      }
    }

    const tierTarget = this.routing.tiers[req.tier]
    if (tierTarget) {
      pushCandidate(tierTarget.providerId, tierTarget.model)
    }
    pushCandidate(this.routing.defaultProviderId, this.routing.defaultModel)
    for (const fb of this.routing.fallbackChain) {
      pushCandidate(fb.providerId, fb.model)
    }
    for (const p of this.providers.values()) {
      if (p.enabled) pushCandidate(p.id, p.defaultModel)
    }
    return out
  }

  private async dispatchAdapter(opts: AdapterCallOptions): Promise<LlmResponse> {
    switch (opts.provider.protocol) {
      case "openai-responses":
        return callOpenAiResponsesAdapter(opts)
      case "gemini":
        return callGeminiAdapter(opts)
      case "anthropic":
        return callAnthropicAdapter(opts)
      default:
        return callOpenAiChatAdapter(opts)
    }
  }

  private normalizeCompletion(res: LlmResponse): LlmResponse {
    const inline = extractInlineThinking(res.text)
    const mergedThinking =
      res.thinking || inline.extractedThinking
        ? {
            ...res.thinking,
            text:
              [res.thinking?.text, inline.extractedThinking].filter(Boolean).join("\n\n") ||
              undefined,
          }
        : undefined

    const cleanText = inline.cleanText
    const thinkingExhausted = Boolean(
      res.finishReason === "length" &&
        !cleanText &&
        res.toolCalls.length === 0 &&
        (inline.hadUnclosedThink ||
          Boolean(mergedThinking?.text || mergedThinking?.reasoningContent) ||
          (res.usage?.reasoningTokens ?? 0) > 0),
    )

    if (res.truncatedToolCall || (res.finishReason === "length" && res.toolCalls.length > 0)) {
      return {
        ...res,
        text: cleanText,
        ...(mergedThinking ? { thinking: mergedThinking } : {}),
        toolCalls: [],
        finishReason: "length",
        truncatedToolCall: true,
        thinkingExhausted,
      }
    }

    return {
      ...res,
      text: cleanText,
      ...(mergedThinking ? { thinking: mergedThinking } : {}),
      thinkingExhausted,
    }
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const lane: LlmLane = req.lane ?? (req.tier === "auxiliary" ? "background" : "interactive")
    const sem = lane === "background" ? this.backgroundSem : this.interactiveSem

    return sem.run(async () => {
      const candidates = this.resolveCandidates(req)
      if (candidates.length === 0) {
        throw new Error("NO_ENABLED_PROVIDER: 未配置可用的模型提供商")
      }

      const tierCfg = this.routing.tiers[req.tier]
      const effectiveReq: LlmRequest = {
        ...req,
        maxOutputTokens:
          req.maxOutputTokens ??
          tierCfg?.maxOutputTokens ??
          (req.tier === "auxiliary" ? 512 : 4096),
        reasoningEffort:
          req.reasoningEffort ??
          tierCfg?.reasoningEffort ??
          (req.tier === "auxiliary" ? "off" : undefined),
      }

      const now = Date.now()
      const ready = candidates.filter(c => !this.getCooldown(c.provider.id, now))
      const ordered = ready.length > 0 ? ready : [candidates[0]]

      const errors: string[] = []
      for (const cand of ordered) {
        const allowLocal = this.allowLocalhostGlobal || Boolean(cand.provider.allowLocalhost)
        try {
          const res = await this.dispatchAdapter({
            provider: cand.provider,
            model: cand.model,
            request: effectiveReq,
            allowLocalhost: allowLocal,
            fetchImpl: this.fetchImpl,
          })
          return this.normalizeCompletion(res)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (!req.signal?.aborted && hasToolMedia(effectiveReq) && /_HTTP_400\b/.test(msg)) {
            try {
              const strippedRes = await this.dispatchAdapter({
                provider: cand.provider,
                model: cand.model,
                request: stripToolMedia(effectiveReq),
                allowLocalhost: allowLocal,
                fetchImpl: this.fetchImpl,
              })
              return this.normalizeCompletion(strippedRes)
            } catch {}
          }
          errors.push(`${cand.provider.id}(${cand.model}): ${msg}`)
          if (!req.signal?.aborted && shouldCooldownProviderOnError(msg)) {
            this.cooldowns.set(cand.provider.id, {
              untilMs: Date.now() + this.routing.cooldownMs,
              reason: msg.slice(0, 180),
            })
          }
          if (req.stickyProviderId || req.signal?.aborted) break
        }
      }
      throw new Error(`LLM_GATEWAY_FAILED: ${errors.join(" | ")}`)
    })
  }

  async probeProvider(
    provider: ProviderConfig,
    opts: { allowLocalhost?: boolean } = {},
  ): Promise<{
    ok: boolean
    latencyMs: number
    models: string[]
    error?: string
  }> {
    const start = Date.now()
    const allowLocal = Boolean(
      this.allowLocalhostGlobal || opts.allowLocalhost || provider.allowLocalhost,
    )
    try {
      if (provider.protocol === "gemini") {
        const cleanBase = stripTrailingSlashes(provider.baseUrl)
        const baseWithVer = /\/v1(beta)?$/i.test(cleanBase) ? cleanBase : `${cleanBase}/v1beta`
        const res = await safeFetch(
          `${baseWithVer}/models`,
          {
            method: "GET",
            headers: provider.apiKey ? { "x-goog-api-key": provider.apiKey } : {},
            allowLocalhost: allowLocal,
          },
          this.fetchImpl,
        )
        if (!res.ok) {
          return {
            ok: false,
            latencyMs: Date.now() - start,
            models: [],
            error: `HTTP ${res.status}`,
          }
        }
        const json = (await res.json().catch(() => ({}))) as Record<string, any>
        const models = Array.isArray(json.models)
          ? json.models
              .map((m: any) => String(m?.name ?? "").replace(/^models\//, ""))
              .filter(Boolean)
          : []
        return {
          ok: true,
          latencyMs: Date.now() - start,
          models: models.length ? models : [provider.defaultModel],
        }
      }

      if (provider.protocol === "anthropic") {
        const cleanBase = stripTrailingSlashes(provider.baseUrl)
        const baseWithVer = /\/v1$/i.test(cleanBase) ? cleanBase : `${cleanBase}/v1`
        const res = await safeFetch(
          `${baseWithVer}/models`,
          {
            method: "GET",
            headers: {
              "anthropic-version": "2023-06-01",
              ...(provider.apiKey ? { "x-api-key": provider.apiKey } : {}),
            },
            allowLocalhost: allowLocal,
          },
          this.fetchImpl,
        )
        if (!res.ok) {
          return {
            ok: false,
            latencyMs: Date.now() - start,
            models: [],
            error: `HTTP ${res.status}`,
          }
        }
        const json = (await res.json().catch(() => ({}))) as Record<string, any>
        const models = Array.isArray(json.data)
          ? json.data.map((m: any) => String(m?.id ?? "")).filter(Boolean)
          : []
        return {
          ok: true,
          latencyMs: Date.now() - start,
          models: models.length ? models : [provider.defaultModel],
        }
      }

      const cleanBase = stripTrailingSlashes(provider.baseUrl)
      const res = await safeFetch(
        `${cleanBase}/models`,
        {
          method: "GET",
          headers: provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {},
          allowLocalhost: allowLocal,
        },
        this.fetchImpl,
      )
      if (!res.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          models: [],
          error: `HTTP ${res.status}`,
        }
      }
      const json = (await res.json().catch(() => ({}))) as Record<string, any>
      const models = Array.isArray(json.data)
        ? json.data.map((m: any) => String(m?.id ?? "")).filter(Boolean)
        : []
      return {
        ok: true,
        latencyMs: Date.now() - start,
        models: models.length ? models : [provider.defaultModel],
      }
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        models: [],
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }
}
