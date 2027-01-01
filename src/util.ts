import crypto from "node:crypto"
import dns from "node:dns/promises"
import net from "node:net"
import { ulid } from "ulid"

export const SECRET_MASK = "••••••••"

export function makeId(prefix: string): string {
  return `${prefix}_${ulid()}`
}

export function sha256Hex(input: string | Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(input).digest("hex")
}

export function stripTrailingSlashes(raw: string): string {
  let end = raw.length
  while (end > 0 && raw.charCodeAt(end - 1) === 47) {
    end--
  }
  return end === raw.length ? raw : raw.slice(0, end)
}

export function extractOutermostJsonObject(raw: string): string | undefined {
  const first = raw.indexOf("{")
  if (first < 0) return undefined
  const last = raw.lastIndexOf("}")
  return last > first ? raw.slice(first, last + 1) : undefined
}

export function maskSecret(raw?: string): {
  hasApiKey: boolean
  apiKeyPreview?: string
} {
  if (!raw?.trim()) return { hasApiKey: false }
  const s = raw.trim()
  const preview = s.length <= 8 ? SECRET_MASK : `${s.slice(0, 4)}••••${s.slice(-3)}`
  return { hasApiKey: true, apiKeyPreview: preview }
}

export function isRedactedPlaceholder(val?: string): boolean {
  if (!val) return false
  return val === SECRET_MASK || val.includes("••••")
}

export class CancelToken {
  private controller = new AbortController()
  get signal(): AbortSignal {
    return this.controller.signal
  }
  get aborted(): boolean {
    return this.controller.signal.aborted
  }
  cancel(reason?: string): void {
    if (!this.controller.signal.aborted) {
      this.controller.abort(reason ?? "cancelled")
    }
  }
}

const BLOCKED_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.internal",
  "instance-data",
])

function extractEmbeddedIpv4(lowerIp: string): string | undefined {
  if (net.isIPv4(lowerIp)) return lowerIp
  const dotted =
    /^(?:::ffff:|0:0:0:0:0:ffff:|64:ff9b::|::|0:0:0:0:0:0:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lowerIp)
  if (dotted && net.isIPv4(dotted[1])) {
    return dotted[1]
  }
  const hexMapped =
    /^(?:::ffff:(?:0:)?|0:0:0:0:0:ffff:|64:ff9b:(?:1:)?:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(
      lowerIp,
    )
  if (hexMapped) {
    const hi = Number.parseInt(hexMapped[1], 16)
    const lo = Number.parseInt(hexMapped[2], 16)
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
  }
  return undefined
}

export function isPrivateOrReservedIp(ip: string, allowLoopback = false): boolean {
  const clean =
    ip
      .replace(/^\[|\]$/g, "")
      .split("%")[0]
      ?.toLowerCase() ?? ""
  const embeddedV4 = extractEmbeddedIpv4(clean)
  if (embeddedV4) {
    const parts = embeddedV4.split(".").map(Number)
    const [a, b] = parts
    if (a === 127) return !allowLoopback
    if (a === 0) return true
    if (a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a === 198 && (b === 18 || b === 19)) return true
    if (a >= 224) return true
    return false
  }
  if (net.isIPv6(clean)) {
    if (clean === "::1" || clean === "0:0:0:0:0:0:0:1") return !allowLoopback
    if (clean === "::" || clean === "0:0:0:0:0:0:0:0") return true
    if (clean.startsWith("fc") || clean.startsWith("fd")) return true
    if (
      clean.startsWith("fe8") ||
      clean.startsWith("fe9") ||
      clean.startsWith("fea") ||
      clean.startsWith("feb")
    ) {
      return true
    }
    if (
      clean.startsWith("2001:db8:") ||
      clean.startsWith("100::") ||
      clean.startsWith("2002:") ||
      clean.startsWith("2001:0:") ||
      clean.startsWith("2001::") ||
      clean.startsWith("64:ff9b:")
    ) {
      return true
    }
    return false
  }
  return true
}

export async function validateOutboundUrl(
  rawUrl: string,
  opts: { allowLocalhost?: boolean; resolveDns?: boolean } = {},
): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error("INVALID_URL: URL 格式无效")
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`SSRF_BLOCKED_SCHEME: 仅允许 http/https 协议 (${parsed.protocol})`)
  }
  if (parsed.username || parsed.password) {
    throw new Error("SSRF_BLOCKED_CREDENTIALS: 禁止在 URL 中嵌入凭据")
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase()
  if (!host || BLOCKED_HOSTNAMES.has(host) || host.endsWith(".internal")) {
    throw new Error(`SSRF_BLOCKED_HOST: 禁止访问内部主机 ${host}`)
  }
  const allowLoopback = Boolean(opts.allowLocalhost)
  if (host === "localhost" || host.endsWith(".localhost")) {
    if (!allowLoopback) {
      throw new Error("SSRF_BLOCKED_LOOPBACK: 当前策略禁止访问 localhost")
    }
    return parsed
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host, allowLoopback)) {
      throw new Error(`SSRF_BLOCKED_IP: 禁止访问内网或保留地址 ${host}`)
    }
    return parsed
  }
  if (opts.resolveDns !== false) {
    const records = await dns.lookup(host, { all: true })
    if (!records.length) throw new Error(`DNS_LOOKUP_EMPTY: 无法解析域名 ${host}`)
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address, allowLoopback)) {
        throw new Error(`SSRF_BLOCKED_DNS_IP: 域名 ${host} 解析到受限地址 ${rec.address}`)
      }
    }
  }
  return parsed
}

export async function safeFetch(
  rawUrl: string,
  init: RequestInit & {
    allowLocalhost?: boolean
    maxRedirects?: number
    resolveDns?: boolean
  } = {},
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Response> {
  const maxRedirects = init.maxRedirects ?? 0
  const effectiveResolveDns = init.resolveDns ?? fetchImpl === globalThis.fetch
  let currentUrl = rawUrl
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await validateOutboundUrl(currentUrl, {
      allowLocalhost: init.allowLocalhost,
      resolveDns: effectiveResolveDns,
    })
    const res = await fetchImpl(currentUrl, {
      ...init,
      redirect: "manual",
    })
    if (res.status >= 300 && res.status < 400) {
      if (hop >= maxRedirects) {
        throw new Error(`SSRF_REDIRECT_BLOCKED: 重定向被拦截 (HTTP ${res.status})`)
      }
      const loc = res.headers.get("location")
      if (!loc) return res
      currentUrl = new URL(loc, currentUrl).toString()
      continue
    }
    return res
  }
  throw new Error("SSRF_REDIRECT_LIMIT: 超过最大重定向次数")
}

export function sanitizeOutboundText(text: string): string {
  return text
    .replace(/@全体成员/g, "@\u200b全体成员")
    .replace(/@everyone/gi, "@\u200beveryone")
    .replace(/@here/gi, "@\u200bhere")
    .replace(/\[CQ:at,qq=all[^\]]*\]/gi, "[@all]")
}

export function escapeXmlText(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}
