import type { App } from "philia/plugin"
import * as Philia from "philia/project/project/philia.js"
import {
  createCommandConfigSchema,
  createLoggerConfigSchema,
  createPhiliaRpcSchema,
  defineConfigSchema,
  type PhiliaJsonSchema,
  toPlainJsonSchema,
  withPhilia,
} from "philia/project/schema"
import { Type } from "typebox"

export type ProviderProtocol =
  "openai" | "openai-responses" | "gemini" | "anthropic" | "openai-compat"

export interface ProviderConfig {
  id: string
  name: string
  protocol: ProviderProtocol
  baseUrl: string
  apiKey?: string
  defaultModel: string
  models?: string[]
  enabled: boolean
  allowLocalhost?: boolean
  timeoutMs?: number
}

export interface TierRouteTarget {
  providerId: string
  model: string
  maxOutputTokens?: number
  reasoningEffort?: "off" | "minimal" | "low" | "medium" | "high"
}

export interface RoutingConfig {
  defaultProviderId: string
  defaultModel: string
  fallbackChain: Array<{ providerId: string; model: string }>
  tiers: {
    auxiliary?: TierRouteTarget
    chat?: TierRouteTarget
    agent?: TierRouteTarget
  }
  maxInteractiveConcurrency: number
  maxBackgroundConcurrency: number
  cooldownMs: number
}

export interface GroupTriggerConfig {
  debounceIdleMs: number
  debounceMaxWaitMs: number
  ambientEnabled: boolean
  ambientMinGapSeconds: number
  ambientHourlyCap: number
  botLoopMaxExchangesPerMin: number
  allowLocalhostEndpoints: boolean
  artifactOffloadThresholdChars: number
}

export interface AISectionConfig {
  defaultPersonaName: string
  systemPrompt: string
  routing: RoutingConfig
  groupTrigger: GroupTriggerConfig
}

export interface AIConfig extends App.IConfig {
  plugin?: string
  ai?: Partial<AISectionConfig>
}

export const DEFAULT_AI_SECTION: AISectionConfig = {
  defaultPersonaName: "Philia 助手",
  systemPrompt:
    "你是一个专业、简洁、可靠的群聊与私聊智能助手。优先直接回答用户问题，按需调用可用能力工具，绝不伪造工具执行结果。",
  routing: {
    defaultProviderId: "default",
    defaultModel: "gpt-4.1-mini",
    fallbackChain: [],
    tiers: {},
    maxInteractiveConcurrency: 8,
    maxBackgroundConcurrency: 3,
    cooldownMs: 60_000,
  },
  groupTrigger: {
    debounceIdleMs: 2_000,
    debounceMaxWaitMs: 8_000,
    ambientEnabled: false,
    ambientMinGapSeconds: 90,
    ambientHourlyCap: 6,
    botLoopMaxExchangesPerMin: 3,
    allowLocalhostEndpoints: false,
    artifactOffloadThresholdChars: 800,
  },
}

export function resolveAISectionConfig(raw?: Partial<AISectionConfig>): AISectionConfig {
  return {
    defaultPersonaName:
      typeof raw?.defaultPersonaName === "string" && raw.defaultPersonaName.trim()
        ? raw.defaultPersonaName.trim()
        : DEFAULT_AI_SECTION.defaultPersonaName,
    systemPrompt:
      typeof raw?.systemPrompt === "string" && raw.systemPrompt.trim()
        ? raw.systemPrompt
        : DEFAULT_AI_SECTION.systemPrompt,
    routing: {
      defaultProviderId:
        raw?.routing?.defaultProviderId || DEFAULT_AI_SECTION.routing.defaultProviderId,
      defaultModel: raw?.routing?.defaultModel || DEFAULT_AI_SECTION.routing.defaultModel,
      fallbackChain: Array.isArray(raw?.routing?.fallbackChain) ? raw.routing.fallbackChain : [],
      tiers: raw?.routing?.tiers ?? {},
      maxInteractiveConcurrency: Math.max(
        1,
        Math.min(64, Math.trunc(raw?.routing?.maxInteractiveConcurrency ?? 8)),
      ),
      maxBackgroundConcurrency: Math.max(
        1,
        Math.min(32, Math.trunc(raw?.routing?.maxBackgroundConcurrency ?? 3)),
      ),
      cooldownMs: Math.max(1_000, Math.trunc(raw?.routing?.cooldownMs ?? 60_000)),
    },
    groupTrigger: {
      debounceIdleMs: Math.max(
        0,
        Math.min(15_000, Math.trunc(raw?.groupTrigger?.debounceIdleMs ?? 2_000)),
      ),
      debounceMaxWaitMs: Math.max(
        0,
        Math.min(30_000, Math.trunc(raw?.groupTrigger?.debounceMaxWaitMs ?? 8_000)),
      ),
      ambientEnabled: Boolean(raw?.groupTrigger?.ambientEnabled ?? false),
      ambientMinGapSeconds: Math.max(5, Math.trunc(raw?.groupTrigger?.ambientMinGapSeconds ?? 90)),
      ambientHourlyCap: Math.max(0, Math.trunc(raw?.groupTrigger?.ambientHourlyCap ?? 6)),
      botLoopMaxExchangesPerMin: Math.max(
        1,
        Math.trunc(raw?.groupTrigger?.botLoopMaxExchangesPerMin ?? 3),
      ),
      allowLocalhostEndpoints: Boolean(raw?.groupTrigger?.allowLocalhostEndpoints ?? false),
      artifactOffloadThresholdChars: Math.max(
        200,
        Math.trunc(raw?.groupTrigger?.artifactOffloadThresholdChars ?? 800),
      ),
    },
  }
}

export function normalizeRecordPatternKeys<T>(node: T): T {
  if (!node || typeof node !== "object") return node
  if (Array.isArray(node)) return node.map(normalizeRecordPatternKeys) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "patternProperties" && v && typeof v === "object" && !Array.isArray(v)) {
      const pp: Record<string, unknown> = {}
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        pp[pk === "^.*$" ? "^[\\s\\S]*$" : pk] = normalizeRecordPatternKeys(pv)
      }
      out[k] = pp
    } else {
      out[k] = normalizeRecordPatternKeys(v)
    }
  }
  return out as T
}

export function buildAppConfigSchema(name = "Philia-App-AI"): PhiliaJsonSchema {
  const schema = toPlainJsonSchema(
    defineConfigSchema(
      Type.Object({
        id: withPhilia(Type.String({ minLength: 1, format: "ulid" }), {
          title: "项目实例 ID",
          autoGenerate: "ulid",
          readonly: true,
          widget: "hidden",
          order: 1,
        }),
        name: withPhilia(Type.String({ minLength: 1, default: name }), {
          title: "应用插件名称",
          readonly: true,
          skipInWizard: true,
          order: 2,
        }),
        plugin: Type.Optional(
          withPhilia(Type.String({ default: name }), {
            title: "绑定 TypeScript 插件目录名",
            omitIfEmpty: true,
            readonly: true,
            skipInWizard: true,
            order: 3,
          }),
        ),
        command: createCommandConfigSchema(),
        philia: createPhiliaRpcSchema("Impl"),
        ai: Type.Optional(
          withPhilia(
            Type.Object({
              defaultPersonaName: withPhilia(
                Type.String({
                  minLength: 1,
                  default: DEFAULT_AI_SECTION.defaultPersonaName,
                }),
                {
                  title: "默认助手名称",
                  widget: "text",
                  group: "智能体设置",
                  order: 20,
                },
              ),
              systemPrompt: withPhilia(
                Type.String({
                  minLength: 1,
                  default: DEFAULT_AI_SECTION.systemPrompt,
                }),
                {
                  title: "默认系统提示词",
                  widget: "text",
                  group: "智能体设置",
                  order: 21,
                },
              ),
              groupTrigger: Type.Optional(
                withPhilia(
                  Type.Object({
                    debounceIdleMs: withPhilia(
                      Type.Integer({
                        minimum: 0,
                        maximum: 15000,
                        default: 2000,
                      }),
                      {
                        title: "连续输入合并等待 (ms)",
                        widget: "number",
                        order: 1,
                      },
                    ),
                    debounceMaxWaitMs: withPhilia(
                      Type.Integer({
                        minimum: 0,
                        maximum: 30000,
                        default: 8000,
                      }),
                      {
                        title: "合并最大等待上限 (ms)",
                        widget: "number",
                        order: 2,
                      },
                    ),
                    ambientEnabled: withPhilia(Type.Boolean({ default: false }), {
                      title: "启用群聊潜伏旁听门控",
                      widget: "checkbox",
                      order: 3,
                    }),
                    allowLocalhostEndpoints: withPhilia(Type.Boolean({ default: false }), {
                      title: "允许连接本机回环模型端点 (Ollama/vLLM)",
                      widget: "checkbox",
                      order: 4,
                    }),
                  }),
                  {
                    title: "群聊触发与安全策略",
                    group: "智能体设置",
                    order: 22,
                  },
                ),
              ),
            }),
            {
              title: "AI 核心默认配置",
              group: "智能体设置",
              order: 20,
            },
          ),
        ),
        logger: createLoggerConfigSchema(),
      }),
      { title: `${name} 应用插件配置` },
    ),
  )
  return normalizeRecordPatternKeys(schema)
}

export { Philia }
