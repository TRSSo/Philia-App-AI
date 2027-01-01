import type { ProviderConfig } from "../config.js"
import { decodeWireBinary, inspectRasterImage } from "../media/sniff.js"
import { safeFetch, stripTrailingSlashes } from "../util.js"

export interface ImageGenRouteConfig {
  providerId: string
  model: string
  size?: string
  sendResponseFormat?: boolean
}

export interface TtsRouteConfig {
  providerId: string
  model: string
  voice?: string
  responseFormat?: "mp3" | "opus" | "wav"
  speed?: number
}

export async function generateImageViaProvider(
  provider: ProviderConfig,
  route: ImageGenRouteConfig,
  prompt: string,
  opts: { allowLocalhost?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<{ buffer: Buffer; mimeType: string; revisedPrompt?: string }> {
  const cleanBase = stripTrailingSlashes(provider.baseUrl)
  const url = cleanBase.endsWith("/images/generations")
    ? cleanBase
    : `${cleanBase}/images/generations`

  const body: Record<string, unknown> = {
    model: route.model || provider.defaultModel,
    prompt: prompt.trim().slice(0, 2000),
    n: 1,
    size: route.size || "1024x1024",
  }
  if (route.sendResponseFormat) {
    body.response_format = "b64_json"
  }

  const allowLocal = Boolean(opts.allowLocalhost || provider.allowLocalhost)
  const res = await safeFetch(
    url,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
      allowLocalhost: allowLocal,
    },
    opts.fetchImpl,
  )

  if (!res.ok) {
    const errText = await res.text().catch(() => "")
    throw new Error(`IMAGE_GEN_HTTP_${res.status}: ${errText.slice(0, 240)}`)
  }

  const json = (await res.json()) as {
    data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>
  }
  const first = json.data?.[0]
  if (!first) throw new Error("IMAGE_GEN_EMPTY_RESPONSE")

  let imgBuf: Buffer | undefined
  if (first.b64_json) {
    imgBuf = decodeWireBinary(`base64://${first.b64_json}`, 10 * 1024 * 1024)
  } else if (first.url) {
    const imgRes = await safeFetch(
      first.url,
      {
        method: "GET",
        allowLocalhost: allowLocal,
        maxRedirects: 2,
        signal: AbortSignal.timeout(15_000),
      },
      opts.fetchImpl,
    )
    if (!imgRes.ok) throw new Error(`IMAGE_GEN_DOWNLOAD_HTTP_${imgRes.status}`)
    const arr = await imgRes.arrayBuffer()
    if (arr.byteLength > 10 * 1024 * 1024) throw new Error("IMAGE_GEN_TOO_LARGE")
    imgBuf = Buffer.from(arr)
  }

  if (!imgBuf) throw new Error("IMAGE_GEN_NO_BINARY")
  const info = inspectRasterImage(imgBuf)
  if (!info) {
    throw new Error("IMAGE_GEN_INVALID_RASTER: 返回图像不是合法的 PNG/JPEG/GIF/WebP 光栅格式")
  }

  return {
    buffer: imgBuf,
    mimeType: info.mimeType,
    revisedPrompt: first.revised_prompt,
  }
}

export function isEligibleForTtsVoice(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 200) return false
  if (trimmed.includes("```") || /https?:\/\//i.test(trimmed)) return false
  if (
    trimmed.split("\n").some(line => {
      const s = line.trim()
      return s.length >= 3 && s.startsWith("|") && s.endsWith("|")
    })
  ) {
    return false
  }
  return true
}

export async function synthesizeTtsSpeechViaProvider(
  provider: ProviderConfig,
  route: TtsRouteConfig,
  text: string,
  opts: { allowLocalhost?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<{ buffer: Buffer; ext: string }> {
  const cleanBase = stripTrailingSlashes(provider.baseUrl)
  const url = cleanBase.endsWith("/audio/speech") ? cleanBase : `${cleanBase}/audio/speech`
  const format = route.responseFormat || "mp3"
  const allowLocal = Boolean(opts.allowLocalhost || provider.allowLocalhost)

  const res = await safeFetch(
    url,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: route.model || provider.defaultModel,
        input: text.trim().slice(0, 200),
        voice: route.voice || "alloy",
        response_format: format,
        speed: Math.max(0.5, Math.min(2.0, route.speed ?? 1.0)),
      }),
      signal: AbortSignal.timeout(8_000),
      allowLocalhost: allowLocal,
    },
    opts.fetchImpl,
  )

  if (!res.ok) {
    const errText = await res.text().catch(() => "")
    throw new Error(`TTS_HTTP_${res.status}: ${errText.slice(0, 200)}`)
  }

  const arr = await res.arrayBuffer()
  if (arr.byteLength === 0 || arr.byteLength > 6 * 1024 * 1024) {
    throw new Error("TTS_INVALID_AUDIO_SIZE")
  }
  return {
    buffer: Buffer.from(arr),
    ext: format,
  }
}
