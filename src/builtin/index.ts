import type { PeerCapabilityView } from "../capability/delegate.js"
import type { ImageGenRouteConfig, TtsRouteConfig } from "./media-gen.js"
import type { BuiltinWebSearchConfig, WebSearchProviderKind } from "./web.js"

export * from "./calc.js"
export * from "./media-gen.js"
export * from "./presets.js"
export * from "./reminders.js"
export * from "./web.js"

export interface BuiltinToolsToggle {
  webSearch: boolean
  webFetch: boolean
  timeAndCalc: boolean
  scheduleReminder: boolean
  sendSticker: boolean
  generateImage: boolean
  groupRecap: boolean
}

export interface BuiltinCapabilitiesConfig {
  tools: BuiltinToolsToggle
  webSearch: BuiltinWebSearchConfig
  imageRoute?: ImageGenRouteConfig
  ttsRoute?: TtsRouteConfig
}

export const DEFAULT_BUILTIN_CONFIG: BuiltinCapabilitiesConfig = {
  tools: {
    webSearch: true,
    webFetch: true,
    timeAndCalc: true,
    scheduleReminder: true,
    sendSticker: true,
    generateImage: false,
    groupRecap: true,
  },
  webSearch: {
    provider: "auto",
    maxResults: 5,
  },
}

export function normalizeBuiltinConfig(
  raw?: Partial<BuiltinCapabilitiesConfig>,
): BuiltinCapabilitiesConfig {
  const providerRaw = String(raw?.webSearch?.provider ?? "auto")
  const validProviders = new Set(["auto", "searxng", "tavily", "brave", "jina", "exa"])
  const provider = (validProviders.has(providerRaw) ? providerRaw : "auto") as WebSearchProviderKind

  return {
    tools: {
      webSearch: raw?.tools?.webSearch ?? true,
      webFetch: raw?.tools?.webFetch ?? true,
      timeAndCalc: raw?.tools?.timeAndCalc ?? true,
      scheduleReminder: raw?.tools?.scheduleReminder ?? true,
      sendSticker: raw?.tools?.sendSticker ?? true,
      generateImage: raw?.tools?.generateImage ?? false,
      groupRecap: raw?.tools?.groupRecap ?? true,
    },
    webSearch: {
      provider,
      ...(raw?.webSearch?.endpointUrl?.trim()
        ? { endpointUrl: raw.webSearch.endpointUrl.trim() }
        : {}),
      ...(raw?.webSearch?.apiKey?.trim() ? { apiKey: raw.webSearch.apiKey.trim() } : {}),
      maxResults: Math.max(1, Math.min(10, Math.trunc(raw?.webSearch?.maxResults ?? 5))),
    },
    ...(raw?.imageRoute?.providerId && raw.imageRoute.model
      ? {
          imageRoute: {
            providerId: raw.imageRoute.providerId.trim(),
            model: raw.imageRoute.model.trim(),
            size: raw.imageRoute.size?.trim() || "1024x1024",
            sendResponseFormat: Boolean(raw.imageRoute.sendResponseFormat),
          },
        }
      : {}),
    ...(raw?.ttsRoute?.providerId && raw.ttsRoute.model
      ? {
          ttsRoute: {
            providerId: raw.ttsRoute.providerId.trim(),
            model: raw.ttsRoute.model.trim(),
            voice: raw.ttsRoute.voice?.trim() || "alloy",
            responseFormat: raw.ttsRoute.responseFormat || "mp3",
            speed: Math.max(0.5, Math.min(2.0, Number(raw.ttsRoute.speed ?? 1.0))),
          },
        }
      : {}),
  }
}

export function listEnabledBuiltinCapabilityViews(
  cfg: BuiltinCapabilitiesConfig,
): PeerCapabilityView[] {
  const out: PeerCapabilityView[] = []

  if (cfg.tools.webSearch) {
    out.push({
      id: "builtin.web_search",
      title: "联网网页搜索",
      description: "零配置或多源搜索引擎检索实时资讯、文档与权威链接（返回标题、URL 与摘要）",
      ownerApp: "Philia-App-AI",
      sideEffects: "read_only",
      requiredRole: "member",
      requiresApproval: false,
      online: true,
      inputSchema: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", description: "搜索关键词" },
          max_results: { type: "integer", minimum: 1, maximum: 10 },
        },
      },
    })
  }

  if (cfg.tools.webFetch) {
    out.push({
      id: "builtin.web_fetch",
      title: "网页正文流式读取",
      description:
        "按 512KiB 限额安全抓取指定 HTTP(S) 网页并提取干净 Markdown 正文（长文自动落盘供分页读取）",
      ownerApp: "Philia-App-AI",
      sideEffects: "read_only",
      requiredRole: "member",
      requiresApproval: false,
      online: true,
      inputSchema: {
        type: "object",
        required: ["url"],
        properties: {
          url: { type: "string", description: "http/https 目标链接" },
        },
      },
    })
  }

  if (cfg.tools.timeAndCalc) {
    out.push({
      id: "builtin.time_and_calc",
      title: "时间时区与安全算术计算",
      description:
        "获取精确当前时区时间 (now)、时间差 (date_diff)、大整数进制转换 (radix) 或数学表达式求值 (calc)",
      ownerApp: "Philia-App-AI",
      sideEffects: "read_only",
      requiredRole: "member",
      requiresApproval: false,
      online: true,
      inputSchema: {
        type: "object",
        properties: {
          operation: {
            type: "string",
            enum: ["now", "calc", "date_diff", "radix"],
          },
          timezone: {
            type: "string",
            description: "IANA 时区，默认 Asia/Shanghai",
          },
          expression: {
            type: "string",
            description: "算术表达式，如 sqrt(144) + 2^8",
          },
          from: { type: "string" },
          to: { type: "string" },
          value: { type: "string" },
          from_base: { type: "integer" },
          to_base: { type: "integer" },
        },
      },
    })
  }

  if (cfg.tools.scheduleReminder) {
    out.push({
      id: "builtin.schedule_reminder",
      title: "持久化定时提醒",
      description:
        "在当前群聊或私聊创建、查看或取消持久化定时提醒（支持 delay_seconds、fire_at_ms 与 recurrence 周期如 daily@09:00）",
      ownerApp: "Philia-App-AI",
      sideEffects: "write_local",
      requiredRole: "member",
      requiresApproval: false,
      online: true,
      inputSchema: {
        type: "object",
        required: ["action"],
        properties: {
          action: { type: "string", enum: ["create", "list", "cancel"] },
          message: { type: "string", description: "提醒文本内容" },
          delay_seconds: {
            type: "number",
            description: "相对当前时间的延迟秒数",
          },
          fire_at_ms: { type: "number", description: "UTC 毫秒时间戳" },
          recurrence: {
            type: "string",
            description: "可选周期规则：daily@HH:MM、weekly@1..7,HH:MM 或 interval:<秒数>=300>",
          },
          reminder_id: { type: "string", description: "取消提醒时的提醒单号" },
        },
      },
    })
  }

  if (cfg.tools.groupRecap) {
    out.push({
      id: "builtin.group_recap",
      title: "群聊爬楼脉络总结",
      description: "读取当前群聊最近 N 条（10..300）聊天记录并归纳核心话题、参与者观点与未决问题",
      ownerApp: "Philia-App-AI",
      sideEffects: "read_only",
      requiredRole: "member",
      requiresApproval: false,
      online: true,
      inputSchema: {
        type: "object",
        properties: {
          count: {
            type: "integer",
            minimum: 10,
            maximum: 300,
            description: "回溯消息条数，默认 80",
          },
          focus_topic: { type: "string", description: "可选关注话题关键词" },
        },
      },
    })
  }

  if (cfg.tools.sendSticker) {
    out.push({
      id: "builtin.send_sticker",
      title: "发送表情包",
      description: "从表情包保险库按情绪/标签挑选一张表情包随本轮回复一并发送（每轮限 1 张）",
      ownerApp: "Philia-App-AI",
      sideEffects: "read_only",
      requiredRole: "member",
      requiresApproval: false,
      online: true,
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "情绪或标签关键词，如 开心、点赞、疑惑",
          },
        },
      },
    })
  }

  if (cfg.tools.generateImage && cfg.imageRoute?.providerId) {
    out.push({
      id: "builtin.generate_image",
      title: "AI 图像生成",
      description: "调用已配置的生图模型根据画面描述生成图片并直接发送至当前会话",
      ownerApp: "Philia-App-AI",
      sideEffects: "external_io",
      requiredRole: "member",
      requiresApproval: false,
      online: true,
      inputSchema: {
        type: "object",
        required: ["prompt"],
        properties: {
          prompt: { type: "string", description: "详细的图像画面描述词" },
        },
      },
    })
  }

  return out
}
